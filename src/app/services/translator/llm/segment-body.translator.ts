import type { ChunksManager } from "../chunking";
import type { LlmUsageMeter } from "../llm-usage-meter";
import type { InlineGroupSegment } from "../markdown/segments/inline-groups.util";
import type {
	BodySegmentExtractionResult,
	SegmentTranslationMap,
	TranslatableSegment,
} from "../markdown/segments/types";
import type { SegmentBatchRequestItem } from "../translator-segment-batch.schema";

import type { SegmentBatchTranslator } from "./segment-batch.translator";

import {
	computeTranslatableCharRatio,
	extractTranslatableBodySegments,
	filterTranslatableSegments,
	groupInlineSegments,
	isInlineGroupSegment,
	isSegmentTranslationEligible,
	packSegmentsIntoBatches,
	reinsertSegments,
	restoreInlineGroup,
} from "../markdown/segments";
import { sanitizeSegmentTranslation } from "../postprocess/translation-output-cleanup";
import { TranslationFile } from "../translation-file";
import { SEGMENT_BATCH_MAX_ITEMS_PER_BATCH } from "../translator.constants";

/** Outcome of translating a markdown body through segment batches. */
export type SegmentBodyTranslationResult =
	| {
			/** `segment` when prose was translated, `segment-noop` when the body had none */
			path: "segment" | "segment-noop";

			/** Translated markdown body, with every frozen region kept as in the source */
			text: string;
	  }
	| {
			/** Segment extraction is unsafe for this body; the caller should use full-body translation */
			path: "ineligible";

			/** Parser warnings that made extraction unsafe */
			parseWarnings: readonly string[];
	  };

/** Dependencies of {@link SegmentBodyTranslator}. */
export interface SegmentBodyTranslatorDependencies {
	/** Sends segment batches to the model and recovers unusable replies */
	batchTranslator: SegmentBatchTranslator;

	/** Shared owner of token budgets and token estimates */
	chunks: ChunksManager;
}

/**
 * Translates a markdown body through segment batches: extracts prose segments, packs them into
 * token-budgeted batches, translates them, cleans each translation, restores inline groups and
 * reinserts everything by source offset.
 *
 * Choosing the full-body fallback is the caller's job: on an `ineligible` result, or when
 * {@link translate} throws a failure that allows it.
 */
export class SegmentBodyTranslator {
	private readonly batchTranslator: SegmentBatchTranslator;
	private readonly chunks: ChunksManager;

	/**
	 * @param dependencies Batch translator and shared chunk limits
	 */
	constructor(dependencies: SegmentBodyTranslatorDependencies) {
		this.batchTranslator = dependencies.batchTranslator;
		this.chunks = dependencies.chunks;
	}

	/**
	 * Translates the body in `file.content` through segment batches.
	 *
	 * @param file Work file whose `content` is the unmasked markdown body (frontmatter already split off)
	 * @param usageMeter Accumulator for LLM usage across the active file
	 *
	 * @returns The translated body and its path, or `ineligible` with the parser warnings
	 *
	 * @throws {ApplicationError} When a segment batch fails after recovery; see `getSegmentFailureRecovery`
	 * @throws {APIError} When the transport gives up on a batch
	 *
	 * @example
	 * ```typescript
	 * const result = await segmentBodyTranslator.translate(workFile, usageMeter);
	 * if (result.path === "ineligible") return legacy.translateMarkdownBodyLegacy(workFile, usageMeter);
	 * ```
	 */
	public async translate(
		file: TranslationFile,
		usageMeter: LlmUsageMeter,
	): Promise<SegmentBodyTranslationResult> {
		const extraction = extractTranslatableBodySegments(file.content);

		if (!isSegmentTranslationEligible(extraction.parseWarnings)) {
			return { path: "ineligible", parseWarnings: extraction.parseWarnings };
		}

		const translatableSegments = filterTranslatableSegments(extraction.segments, true);

		if (translatableSegments.length === 0) {
			return { path: "segment-noop", text: file.content };
		}

		const translatableCharCount = translatableSegments.reduce(
			(total, segment) => total + segment.sourceText.length,
			0,
		);
		file.logger.debug(
			{
				path: file.path,
				segmentCount: translatableSegments.length,
				translatableCharCount,
				translatableCharRatio: computeTranslatableCharRatio(
					translatableCharCount,
					file.content.length,
				),
			},
			"Segment translation metrics",
		);

		const text = await this.translateBodyViaSegments(
			file,
			translatableSegments,
			extraction,
			usageMeter,
		);

		return { path: "segment", text };
	}

	/**
	 * Translates body prose segments in token-budgeted batches and reinserts by source offsets.
	 *
	 * All batches are dispatched together: the LLM client queue enforces `MAX_LLM_CONCURRENCY` and
	 * `LLM_MAX_REQUESTS_PER_MINUTE`. Every batch settles before the first rejection (in batch
	 * order) is rethrown, so no rejection goes unhandled and usage from finished calls is recorded.
	 *
	 * @param file Work file whose `content` is the markdown body
	 * @param translatableSegments Translate- and policy-kind segments to send to the LLM
	 * @param extraction Full body extraction including policy segments for reinsert ordering
	 * @param usageMeter Accumulator for LLM usage across the active file
	 *
	 * @returns Translated markdown body before frontmatter merge
	 */
	private async translateBodyViaSegments(
		file: TranslationFile,
		translatableSegments: readonly TranslatableSegment[],
		extraction: BodySegmentExtractionResult,
		usageMeter: LlmUsageMeter,
	) {
		const tokenBudget = this.chunks.getMarkdownChunkSplitterTokenBudget();
		const responseTokenBudget = this.chunks.getSegmentBatchResponseTokenBudget();
		const groupedSegments = groupInlineSegments(file.content, translatableSegments);
		const batches = packSegmentsIntoBatches(
			groupedSegments,
			(text) => this.chunks.estimateTokenCount(text),
			tokenBudget,
			SEGMENT_BATCH_MAX_ITEMS_PER_BATCH,
			responseTokenBudget,
		);

		const translations: Record<string, string> = {};

		const groups = groupedSegments.filter(isInlineGroupSegment);
		const segmentById = new Map(
			[...translatableSegments, ...groups].map((segment) => [segment.id, segment]),
		);

		const settledBatches = await Promise.allSettled(
			batches.map((batch) => this.translateSegmentBatchItems(file, batch, segmentById, usageMeter)),
		);

		for (const settled of settledBatches) {
			if (settled.status === "rejected") throw settled.reason;

			Object.assign(translations, settled.value);
		}

		return reinsertSegments(file.content, translations, [...extraction.segments, ...groups]);
	}

	/**
	 * Translates one segment batch, then cleans each translation and restores inline groups.
	 *
	 * Inline groups whose tagged translation cannot be restored are translated again as their
	 * separate pieces.
	 *
	 * @param file Work file for logging and prompt context
	 * @param batchItems Segment batch request items
	 * @param segmentById Lookup map for segment metadata used during snippet sanitization
	 * @param usageMeter Accumulator for LLM usage across the active file
	 *
	 * @returns Map of segment id to cleaned translated text
	 */
	private async translateSegmentBatchItems(
		file: TranslationFile,
		batchItems: readonly SegmentBatchRequestItem[],
		segmentById: ReadonlyMap<string, TranslatableSegment>,
		usageMeter: LlmUsageMeter,
	): Promise<SegmentTranslationMap> {
		const translatedById = await this.batchTranslator.translate(file, batchItems, (usage) => {
			usageMeter.record(usage);
		});

		const translations: Record<string, string> = {};
		const rejectedGroups: InlineGroupSegment[] = [];

		for (const [segmentId, translated] of translatedById) {
			const batchItem = batchItems.find((candidate) => candidate.segmentId === segmentId);
			const segment = segmentById.get(segmentId);
			const snippetFile = new TranslationFile(
				translated,
				`${file.filename}#${segmentId}`,
				file.path,
				file.sha,
				file.logger,
				file.documentSourceLanguage,
			);
			const sanitized = sanitizeSegmentTranslation(
				translated,
				segment?.sourceText ?? batchItem?.source ?? translated,
				segment?.path ?? "",
				snippetFile,
			);

			if (!segment || !isInlineGroupSegment(segment)) {
				translations[segmentId] = sanitized;
				continue;
			}

			const restored = restoreInlineGroup(sanitized, segment);

			if (restored === null) {
				file.logger.debug(
					{ segmentId: segment.id, source: segment.sourceText, translated: sanitized },
					"Inline group translation rejected",
				);
				rejectedGroups.push(segment);
			} else {
				translations[segmentId] = restored;
			}
		}

		const splitTranslations = await this.translateRejectedInlineGroups(
			file,
			rejectedGroups,
			segmentById,
			usageMeter,
		);

		return { ...translations, ...splitTranslations };
	}

	/**
	 * Translates the split pieces of inline groups whose tagged translation was rejected.
	 *
	 * @param file Work file for logging and prompt context
	 * @param groups Rejected groups from one batch
	 * @param segmentById Lookup map for segment metadata used during snippet sanitization
	 * @param usageMeter Accumulator for LLM usage across the active file
	 *
	 * @returns Map of piece segment id to cleaned translated text
	 */
	private async translateRejectedInlineGroups(
		file: TranslationFile,
		groups: readonly InlineGroupSegment[],
		segmentById: ReadonlyMap<string, TranslatableSegment>,
		usageMeter: LlmUsageMeter,
	) {
		const translations: Record<string, string> = {};

		if (groups.length === 0) return translations;

		file.logger.info(
			{ path: file.path, groupIds: groups.map((group) => group.id) },
			"Inline group translations rejected; translating split segments",
		);

		const batches = packSegmentsIntoBatches(
			groups.flatMap((group) => group.pieces),
			(text) => this.chunks.estimateTokenCount(text),
			this.chunks.getMarkdownChunkSplitterTokenBudget(),
			SEGMENT_BATCH_MAX_ITEMS_PER_BATCH,
			this.chunks.getSegmentBatchResponseTokenBudget(),
		);

		for (const batch of batches) {
			Object.assign(
				translations,
				await this.translateSegmentBatchItems(file, batch, segmentById, usageMeter),
			);
		}

		return translations;
	}
}
