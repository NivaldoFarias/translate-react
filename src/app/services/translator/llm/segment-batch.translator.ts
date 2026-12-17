import type { TranslationFile } from "../translation-file";
import type {
	SegmentBatchRequestItem,
	SegmentBatchTranslationEnvelope,
} from "../translator-segment-batch.schema";

import type { TranslationLlmUsageSnapshot } from "./translation-llm.usage";

import { isLlmCreditExhaustedError } from "@/app/utils/llm-rate-limit.util";
import {
	ApplicationError,
	ErrorCode,
	getLlmOutputFailure,
	LLM_OUTPUT_FAILURES,
} from "@/shared/errors/";

import { splitSegmentBatchInHalf } from "../markdown/segments";
import { SEGMENT_BATCH_MAX_PARTIAL_FOLLOW_UP_ROUNDS } from "../translator.constants";

import {
	findSegmentIdsCutAtStraightQuote,
	protectStraightQuotesInSegment,
	restoreStraightQuotes,
} from "./segment-batch-quote-cut.util";

/** Parsed model response for one segment batch request */
export interface SegmentBatchTransportResponse {
	/** Response rows addressed by the ids that were sent */
	envelope: SegmentBatchTranslationEnvelope;

	/** Token and cost usage reported for the call, if any */
	usage: TranslationLlmUsageSnapshot | null;

	/** Completion id, finish reason and token counts for failure logs */
	completionContext: Readonly<Record<string, unknown>>;
}

/**
 * Sends one segment batch request to the model and parses its structured response.
 *
 * `TranslationLlmClient` is the production adapter. It retries transport errors and throws
 * an {@link ApplicationError} carrying an `llmOutputFailure` kind when the response is unusable.
 */
export interface SegmentBatchTransport {
	/**
	 * Sends `items` as one structured request.
	 *
	 * @param file Logical document being translated, for prompts and logs
	 * @param items Segment ids and source strings exactly as they should be sent
	 *
	 * @returns Parsed response rows, usage, and completion fields for failure logs
	 */
	callLanguageModelSegmentBatch(
		file: TranslationFile,
		items: readonly SegmentBatchRequestItem[],
	): Promise<SegmentBatchTransportResponse>;
}

/** Receives the usage of every model call, including calls whose output was discarded */
export type SegmentBatchUsageRecorder = (usage: TranslationLlmUsageSnapshot | null) => void;

/** Diff between requested segment ids and ids returned by the model */
interface SegmentBatchIdMismatchDiagnostics {
	/** Number of segment ids sent in the request */
	readonly requestedCount: number;

	/** Number of response rows returned by the model */
	readonly receivedItemCount: number;

	/** Number of distinct segment ids in the response */
	readonly uniqueReceivedCount: number;

	/** Requested ids missing from the response */
	readonly missingIds: string[];

	/** Response ids not present in the request */
	readonly extraIds: string[];

	/** Response ids that appeared more than once */
	readonly duplicateResponseIds: string[];
}

/**
 * Rewrites batch items to short opaque ids (`s0`, `s1`, ...) so the model never echoes long
 * mdast paths, which it used to rewrite or truncate.
 *
 * @param items Real segment batch items in document order
 *
 * @returns Items to send and a lookup from opaque id back to the real segment id
 */
function toOpaqueSegmentIds(items: readonly SegmentBatchRequestItem[]) {
	const realSegmentIdByOpaqueId = new Map<string, string>();

	const opaqueItems = items.map((item, index) => {
		const opaqueId = `s${index}`;
		realSegmentIdByOpaqueId.set(opaqueId, item.segmentId);

		return { ...item, segmentId: opaqueId };
	});

	return { opaqueItems, realSegmentIdByOpaqueId };
}

/**
 * Compares requested segment ids to the ids the model returned.
 *
 * @param requestedItems Segment batch items sent to the model
 * @param responseItems Response rows addressed by real segment ids
 *
 * @returns Missing, extra, and duplicate id diagnostics
 */
function analyzeIdMismatch(
	requestedItems: readonly SegmentBatchRequestItem[],
	responseItems: readonly { segmentId: string }[],
): SegmentBatchIdMismatchDiagnostics {
	const requestedIds = requestedItems.map((item) => item.segmentId);
	const requestedSet = new Set(requestedIds);
	const receivedIds = responseItems.map((item) => item.segmentId);
	const receivedSet = new Set(receivedIds);
	const duplicateResponseIds = [
		...new Set(receivedIds.filter((segmentId, index) => receivedIds.indexOf(segmentId) !== index)),
	];

	return {
		requestedCount: requestedIds.length,
		receivedItemCount: receivedIds.length,
		uniqueReceivedCount: receivedSet.size,
		missingIds: requestedIds.filter((segmentId) => !receivedSet.has(segmentId)),
		extraIds: [...receivedSet].filter((segmentId) => !requestedSet.has(segmentId)),
		duplicateResponseIds,
	};
}

/**
 * Translates segment batches and recovers from unusable model output.
 *
 * Recovery runs in this order, cheapest first:
 * 1. Missing ids are requested again, up to {@link SEGMENT_BATCH_MAX_PARTIAL_FOLLOW_UP_ROUNDS} rounds.
 * 2. Translations cut at a straight double quote are requested again once each.
 * 3. A batch that fails with an `llmOutputFailure` is split in half, recursively.
 * 4. A batch that still fails is retried one segment at a time, unless LLM credit is exhausted.
 *
 * Straight double quotes are sent as curly quotes and restored in the result, so the model
 * cannot close its JSON string early on a quote copied from the source.
 */
export class SegmentBatchTranslator {
	private readonly transport: SegmentBatchTransport;

	/**
	 * @param transport Sends one batch request and parses the response
	 */
	constructor(transport: SegmentBatchTransport) {
		this.transport = transport;
	}

	/**
	 * Translates every segment in `items`.
	 *
	 * @param file Logical document being translated, for prompts and logs
	 * @param items Segment ids and source strings, in document order
	 * @param recordUsage Called with the usage of each model call as it completes
	 *
	 * @returns Translated text keyed by segment id, one entry per item
	 *
	 * @throws {ApplicationError} When a single segment still fails after per-segment retry
	 * @throws {APIError} When the transport gives up, e.g. auth failures or exhausted credit
	 *
	 * @example
	 * ```typescript
	 * const translations = await segmentBatchTranslator.translate(
	 *   file,
	 *   [{ segmentId: "root/paragraph[0]#0", source: "Hello world" }],
	 *   (usage) => totals.add(usage),
	 * );
	 * translations.get("root/paragraph[0]#0"); // "Olá mundo"
	 * ```
	 */
	public async translate(
		file: TranslationFile,
		items: readonly SegmentBatchRequestItem[],
		recordUsage: SegmentBatchUsageRecorder,
	) {
		try {
			return await this.translateSplittingOnFailure(file, items, recordUsage);
		} catch (error) {
			if (isLlmCreditExhaustedError(error)) throw error;

			file.logger.warn(
				{
					path: file.path,
					segmentCount: items.length,
					error: error instanceof Error ? error.message : String(error),
				},
				"Segment batch failed after split retries; retrying items individually",
			);

			const translations = new Map<string, string>();

			for (const item of items) {
				const itemTranslations = await this.translateSplittingOnFailure(file, [item], recordUsage);

				for (const [segmentId, translated] of itemTranslations) {
					translations.set(segmentId, translated);
				}
			}

			return translations;
		}
	}

	/**
	 * Translates a batch, splitting it in half when the model output is unusable.
	 *
	 * @param file Logical document being translated
	 * @param items Segment batch items
	 * @param recordUsage Receives the usage of each model call
	 *
	 * @returns Translated text keyed by segment id
	 */
	private async translateSplittingOnFailure(
		file: TranslationFile,
		items: readonly SegmentBatchRequestItem[],
		recordUsage: SegmentBatchUsageRecorder,
	): Promise<Map<string, string>> {
		try {
			return await this.translateCompletingAllIds(file, items, recordUsage);
		} catch (error) {
			const failure = getLlmOutputFailure(error);

			if (items.length <= 1 || failure === undefined) throw error;

			const [firstHalf, secondHalf] = splitSegmentBatchInHalf(items);

			file.logger.info(
				{ segmentCount: items.length, firstHalfCount: firstHalf.length, reason: failure },
				"Segment batch failed; splitting batch and retrying halves",
			);

			const firstTranslations = await this.translateSplittingOnFailure(
				file,
				firstHalf,
				recordUsage,
			);
			const secondTranslations = await this.translateSplittingOnFailure(
				file,
				secondHalf,
				recordUsage,
			);

			return new Map([...firstTranslations, ...secondTranslations]);
		}
	}

	/**
	 * Translates a batch, requesting dropped and quote-cut segments again until every id is present.
	 *
	 * @param file Logical document being translated
	 * @param batchItems Segment batch items for this logical call
	 * @param recordUsage Receives the usage of each model call
	 *
	 * @returns Translated text keyed by segment id, in `batchItems` order
	 *
	 * @throws {ApplicationError} With `llmOutputFailure: "id-mismatch"` when the model rewrites or
	 * duplicates ids, or ids are still missing after {@link SEGMENT_BATCH_MAX_PARTIAL_FOLLOW_UP_ROUNDS}
	 */
	private async translateCompletingAllIds(
		file: TranslationFile,
		batchItems: readonly SegmentBatchRequestItem[],
		recordUsage: SegmentBatchUsageRecorder,
	) {
		const translations = new Map<string, string>();
		const quoteCutRetriedIds = new Set<string>();
		const batchStartTime = Date.now();
		let pendingItems = batchItems;
		let partialFollowUpRound = 0;

		while (pendingItems.length > 0) {
			const { opaqueItems, realSegmentIdByOpaqueId } = toOpaqueSegmentIds(
				pendingItems.map(protectStraightQuotesInSegment),
			);
			const { envelope, usage, completionContext } =
				await this.transport.callLanguageModelSegmentBatch(file, opaqueItems);
			recordUsage(usage);

			const responseItems = envelope.items.map((item) => ({
				segmentId: realSegmentIdByOpaqueId.get(item.segmentId) ?? item.segmentId,
				translated: item.translated,
			}));

			for (const item of responseItems) {
				const pendingItem = pendingItems.find((pending) => pending.segmentId === item.segmentId);

				if (pendingItem) {
					translations.set(
						item.segmentId,
						restoreStraightQuotes(pendingItem.source, item.translated),
					);
				}
			}

			const quoteCutIds = this.dropSegmentsCutAtStraightQuote(
				file,
				pendingItems,
				translations,
				quoteCutRetriedIds,
			);
			const stillMissing = batchItems.filter((item) => !translations.has(item.segmentId));

			if (stillMissing.length === 0) {
				file.logger.debug(
					{
						durationMs: Date.now() - batchStartTime,
						segmentCount: batchItems.length,
						partialFollowUpRounds: partialFollowUpRound,
					},
					"LLM segment batch call successful",
				);

				return new Map(
					batchItems.map((item) => [item.segmentId, translations.get(item.segmentId) ?? ""]),
				);
			}

			const idMismatch = analyzeIdMismatch(pendingItems, responseItems);
			const hasRewrittenIds =
				idMismatch.extraIds.length > 0 || idMismatch.duplicateResponseIds.length > 0;
			const onlyDroppedIds = idMismatch.missingIds.length > 0 && !hasRewrittenIds;
			const onlyQuoteCutRetries = quoteCutIds.length > 0 && !hasRewrittenIds;

			if (!onlyDroppedIds && !onlyQuoteCutRetries) {
				throw this.createIdMismatchError(file, batchItems.length, idMismatch, completionContext);
			}

			if (partialFollowUpRound >= SEGMENT_BATCH_MAX_PARTIAL_FOLLOW_UP_ROUNDS) {
				const receivedItems = batchItems.filter((item) => translations.has(item.segmentId));

				throw this.createIdMismatchError(
					file,
					batchItems.length,
					analyzeIdMismatch(batchItems, receivedItems),
					completionContext,
				);
			}

			file.logger.info(
				{
					originalSegmentCount: batchItems.length,
					pendingSegmentCount: stillMissing.length,
					partialFollowUpRound: partialFollowUpRound + 1,
					missingIds: stillMissing.map((item) => item.segmentId),
				},
				"Retrying segment batch with missing ids only",
			);

			pendingItems = stillMissing;
			partialFollowUpRound += 1;
		}

		return translations;
	}

	/**
	 * Removes translations that look cut at a straight double quote so the next round requests
	 * them again.
	 *
	 * Each segment is requested again at most once. When the retry still looks cut, the
	 * translation is kept and a warning is logged, so one stubborn segment cannot fail the batch.
	 *
	 * @param file Logical document being translated
	 * @param pendingItems Segment batch items sent in the current round
	 * @param translations Translated text keyed by real segment id; cut entries are deleted
	 * @param quoteCutRetriedIds Segment ids already requested again for this reason; updated in place
	 *
	 * @returns Segment ids removed for a retry in this round
	 */
	private dropSegmentsCutAtStraightQuote(
		file: TranslationFile,
		pendingItems: readonly SegmentBatchRequestItem[],
		translations: Map<string, string>,
		quoteCutRetriedIds: Set<string>,
	) {
		const suspectedIds = findSegmentIdsCutAtStraightQuote(pendingItems, translations);
		const retryIds = suspectedIds.filter((segmentId) => !quoteCutRetriedIds.has(segmentId));
		const keptIds = suspectedIds.filter((segmentId) => quoteCutRetriedIds.has(segmentId));

		for (const segmentId of retryIds) {
			translations.delete(segmentId);
			quoteCutRetriedIds.add(segmentId);
		}

		if (retryIds.length > 0) {
			file.logger.warn(
				{ segmentIds: retryIds },
				"Segment translations look cut at a straight double quote; requesting them again",
			);
		}

		if (keptIds.length > 0) {
			file.logger.warn(
				{ segmentIds: keptIds },
				"Segment translations still look cut at a straight double quote after a retry; keeping them",
			);
		}

		return retryIds;
	}

	/**
	 * Logs and builds the error for a segment batch whose response ids cannot be reconciled.
	 *
	 * @param file Logical document being translated
	 * @param segmentCount Segment count of the batch that failed
	 * @param idMismatch Request vs response id diff
	 * @param completionContext Token and finish-reason fields from the last call
	 *
	 * @returns Error carrying `llmOutputFailure: "id-mismatch"`, so the caller splits the batch
	 */
	private createIdMismatchError(
		file: TranslationFile,
		segmentCount: number,
		idMismatch: SegmentBatchIdMismatchDiagnostics,
		completionContext: Readonly<Record<string, unknown>>,
	) {
		const metadata = {
			segmentCount,
			segmentBatchIdMismatch: idMismatch,
			llmOutputFailure: LLM_OUTPUT_FAILURES.idMismatch,
			...completionContext,
		};

		file.logger.warn(metadata, "Segment batch response ids do not match requested segments");

		return new ApplicationError(
			"Segment batch response ids do not match requested segments",
			ErrorCode.TranslationFailed,
			`${SegmentBatchTranslator.name}.${this.translate.name}`,
			metadata,
		);
	}
}
