import { beforeEach, describe, expect, test } from "bun:test";
import { StatusCodes } from "http-status-codes";

import type {
	SegmentBatchTransport,
	SegmentBatchTransportResponse,
} from "@/app/services/translator/llm/segment-batch.translator";
import type { TranslationLlmUsageSnapshot } from "@/app/services/translator/llm/translation-llm.usage";
import type { SegmentBatchRequestItem } from "@/app/services/translator/translator-segment-batch.schema";

import { SegmentBatchTranslator } from "@/app/services/translator/llm/segment-batch.translator";
import { SEGMENT_BATCH_MAX_PARTIAL_FOLLOW_UP_ROUNDS } from "@/app/services/translator/translator.constants";
import {
	ApplicationError,
	ErrorCode,
	getLlmOutputFailure,
	LLM_OUTPUT_FAILURES,
} from "@/shared/errors/";

import { createOpenAIApiErrorFixture, createTranslationFileFixture } from "@tests/fixtures";

/** Decides the model's response rows for one request, given the items that were sent */
type FakeModelReply = (
	items: readonly SegmentBatchRequestItem[],
) => { segmentId: string; translated: string }[];

const USAGE_PER_CALL: TranslationLlmUsageSnapshot = {
	promptTokens: 10,
	completionTokens: 5,
	totalTokens: 15,
	costUsd: 0.001,
};

/**
 * In-memory transport: records each request and answers with the next scripted reply,
 * falling back to the last one.
 */
function createFakeTransport(...replies: (FakeModelReply | Error)[]) {
	const requests: (readonly SegmentBatchRequestItem[])[] = [];

	const transport: SegmentBatchTransport = {
		callLanguageModelSegmentBatch: (_file, items) => {
			const reply = replies[Math.min(requests.length, replies.length - 1)];
			requests.push(items);

			if (reply === undefined) throw new Error("No scripted reply");
			if (reply instanceof Error) return Promise.reject(reply);

			const response: SegmentBatchTransportResponse = {
				envelope: { items: reply(items) },
				usage: USAGE_PER_CALL,
				completionContext: {},
			};

			return Promise.resolve(response);
		},
	};

	return { transport, requests };
}

/** Echoes every sent item with a `[pt]` suffix */
const translateAll: FakeModelReply = (items) =>
	items.map((item) => ({ segmentId: item.segmentId, translated: `${item.source} [pt]` }));

function createTruncatedFailure() {
	return new ApplicationError(
		"Language model response ended at max completion tokens (truncated output)",
		ErrorCode.TranslationFailed,
		"TranslationLlmClient.callLanguageModelSegmentBatch",
		{ llmOutputFailure: LLM_OUTPUT_FAILURES.truncated },
	);
}

const ALPHA = { segmentId: "root/paragraph[0]#0", source: "Alpha." };
const BETA = { segmentId: "root/paragraph[1]#0", source: "Beta." };

describe("SegmentBatchTranslator", () => {
	let recordedUsage: (TranslationLlmUsageSnapshot | null)[];
	const recordUsage = (usage: TranslationLlmUsageSnapshot | null) => {
		recordedUsage.push(usage);
	};

	beforeEach(() => {
		recordedUsage = [];
	});

	describe("translate", () => {
		test("returns translations keyed by real segment ids", async () => {
			const { transport } = createFakeTransport(translateAll);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(file, [ALPHA, BETA], recordUsage);

			expect([...translations]).toEqual([
				[ALPHA.segmentId, "Alpha. [pt]"],
				[BETA.segmentId, "Beta. [pt]"],
			]);
		});

		test("sends short opaque ids instead of mdast paths", async () => {
			const { transport, requests } = createFakeTransport(translateAll);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			await translator.translate(file, [ALPHA, BETA], recordUsage);

			expect(requests[0]?.map((item) => item.segmentId)).toEqual(["s0", "s1"]);
		});

		test("requests only the missing ids after a partial response", async () => {
			const { transport, requests } = createFakeTransport(
				(items) => translateAll(items).slice(0, 1),
				translateAll,
			);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(file, [ALPHA, BETA], recordUsage);

			expect(requests[1]).toEqual([{ segmentId: "s0", source: "Beta." }]);
			expect(translations.get(BETA.segmentId)).toBe("Beta. [pt]");
		});

		test("sends straight quotes as curly ones and restores them in the translation", async () => {
			const { transport, requests } = createFakeTransport(() => [
				{ segmentId: "s0", translated: "Clique em “voltar”." },
			]);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(
				file,
				[{ segmentId: ALPHA.segmentId, source: 'Click "back".' }],
				recordUsage,
			);

			expect(requests[0]?.[0]?.source).toBe("Click “back”.");
			expect(translations.get(ALPHA.segmentId)).toBe('Clique em "voltar".');
		});

		test("requests a segment again when its translation looks cut at a straight double quote", async () => {
			const { transport, requests } = createFakeTransport(
				() => [{ segmentId: "s0", translated: "Tente clicar em " }],
				() => [{ segmentId: "s0", translated: "Tente clicar em «voltar»:" }],
			);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(
				file,
				[{ segmentId: ALPHA.segmentId, source: 'Try clicking "back":' }],
				recordUsage,
			);

			expect(requests).toHaveLength(2);
			expect(translations.get(ALPHA.segmentId)).toBe("Tente clicar em «voltar»:");
		});

		test("keeps a quote-cut translation after one retry instead of failing", async () => {
			const { transport, requests } = createFakeTransport(() => [
				{ segmentId: "s0", translated: "Clique em " },
			]);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(
				file,
				[{ segmentId: ALPHA.segmentId, source: 'Click "Reset" on the sandbox.' }],
				recordUsage,
			);

			expect(requests).toHaveLength(2);
			expect(translations.get(ALPHA.segmentId)).toBe("Clique em ");
		});

		test("splits the batch in half when the model output is unusable", async () => {
			const { transport, requests } = createFakeTransport(createTruncatedFailure(), translateAll);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(file, [ALPHA, BETA], recordUsage);

			expect(requests.map((items) => items.length)).toEqual([2, 1, 1]);
			expect(translations.size).toBe(2);
		});

		test("splits the batch when the model rewrites segment ids", async () => {
			const { transport, requests } = createFakeTransport(
				() => [{ segmentId: "s9", translated: "Olá" }],
				translateAll,
			);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const translations = await translator.translate(file, [ALPHA, BETA], recordUsage);

			expect(requests.map((items) => items.length)).toEqual([2, 1, 1]);
			expect(translations.get(BETA.segmentId)).toBe("Beta. [pt]");
		});

		test("rethrows a transport failure without retrying items one at a time", async () => {
			const transportError = new Error("socket hang up");
			const { transport, requests } = createFakeTransport(transportError, translateAll);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const outcome = await translator
				.translate(file, [ALPHA, BETA], recordUsage)
				.catch((error: unknown) => error);

			expect(outcome).toBe(transportError);
			expect(requests).toHaveLength(1);
		});

		test.each([
			["the key limit is spent", StatusCodes.FORBIDDEN, "Key limit exceeded (total limit)"],
			[
				"the daily free-model quota is spent",
				StatusCodes.TOO_MANY_REQUESTS,
				"Rate limit exceeded: free-models-per-day.",
			],
			["the API key is rejected", StatusCodes.UNAUTHORIZED, "No auth credentials found"],
			["the provider rejects the request", StatusCodes.BAD_REQUEST, "Bad request"],
		])("skips the per-item retry when %s", async (_name, status, message) => {
			const unrecoverableError = createOpenAIApiErrorFixture({ status, error: { message } });
			const { transport, requests } = createFakeTransport(unrecoverableError);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const outcome = await translator
				.translate(file, [ALPHA, BETA], recordUsage)
				.catch((error: unknown) => error);

			expect(outcome).toBe(unrecoverableError);
			expect(requests).toHaveLength(1);
		});

		test("throws an id-mismatch failure when a segment is still missing after every follow-up round", async () => {
			const { transport, requests } = createFakeTransport(() => []);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			const error = await translator
				.translate(file, [ALPHA], recordUsage)
				.catch((rejection: unknown) => rejection);

			expect(getLlmOutputFailure(error)).toBe(LLM_OUTPUT_FAILURES.idMismatch);
			expect(requests).toHaveLength(2 * (1 + SEGMENT_BATCH_MAX_PARTIAL_FOLLOW_UP_ROUNDS));
		});

		test("records usage for calls whose output was discarded", async () => {
			const { transport } = createFakeTransport(
				() => [{ segmentId: "s9", translated: "Olá" }],
				translateAll,
			);
			const translator = new SegmentBatchTranslator(transport);
			const file = createTranslationFileFixture();

			await translator.translate(file, [ALPHA, BETA], recordUsage);

			expect(recordedUsage).toEqual([USAGE_PER_CALL, USAGE_PER_CALL, USAGE_PER_CALL]);
		});
	});
});
