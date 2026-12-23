import { describe, expect, test } from "bun:test";
import { StatusCodes } from "http-status-codes";
import { AbortError } from "p-retry";

import {
	classifySegmentFailure,
	getSegmentFailureRecovery,
	SEGMENT_FAILURE_CLASSES,
} from "@/app/services/translator/translator-error.helpers";
import { ApplicationError, ErrorCode, LLM_OUTPUT_FAILURES } from "@/shared/errors/";

import { createOpenAIApiErrorFixture } from "@tests/fixtures";

const invalidApiKey = createOpenAIApiErrorFixture({
	status: StatusCodes.UNAUTHORIZED,
	message: "Invalid API key",
});

const failureCases = [
	["an invalid API key", invalidApiKey, SEGMENT_FAILURE_CLASSES.runFatal],
	[
		"a spent API key limit",
		createOpenAIApiErrorFixture({
			status: StatusCodes.FORBIDDEN,
			error: { message: "Key limit exceeded (total limit)" },
		}),
		SEGMENT_FAILURE_CLASSES.runFatal,
	],
	[
		"invalid structured output",
		new ApplicationError(
			"Segment batch response was not valid JSON",
			ErrorCode.TranslationFailed,
			"TranslationLlmClient.callLanguageModelSegmentBatch",
			{ llmOutputFailure: LLM_OUTPUT_FAILURES.structuredOutput },
		),
		SEGMENT_FAILURE_CLASSES.modelOutput,
	],
	[
		"a truncated reply",
		new ApplicationError(
			"Language model response ended at max completion tokens (truncated output)",
			ErrorCode.TranslationFailed,
			"TranslationLlmClient.callLanguageModel",
			{ llmOutputFailure: LLM_OUTPUT_FAILURES.truncated },
		),
		SEGMENT_FAILURE_CLASSES.modelOutput,
	],
	[
		"a rejected request",
		createOpenAIApiErrorFixture({ status: StatusCodes.BAD_REQUEST, message: "Bad request" }),
		SEGMENT_FAILURE_CLASSES.invalidRequest,
	],
	[
		"an exhausted rate limit",
		createOpenAIApiErrorFixture({
			status: StatusCodes.TOO_MANY_REQUESTS,
			message: "Rate limit exceeded",
		}),
		SEGMENT_FAILURE_CLASSES.transport,
	],
	[
		"an exhausted server error",
		createOpenAIApiErrorFixture({
			status: StatusCodes.BAD_GATEWAY,
			message: "Provider returned error",
		}),
		SEGMENT_FAILURE_CLASSES.transport,
	],
	[
		"empty content after every retry",
		new ApplicationError(
			"No content returned from language model",
			ErrorCode.NoContent,
			"TranslationLlmClient.callLanguageModelSegmentBatch",
		),
		SEGMENT_FAILURE_CLASSES.other,
	],
	[
		"a run-fatal error wrapped by p-retry",
		new AbortError(invalidApiKey),
		SEGMENT_FAILURE_CLASSES.runFatal,
	],
] as const;

describe("classifySegmentFailure", () => {
	test.each(failureCases)("classifies %s", (_label, error, expectedClass) => {
		expect(classifySegmentFailure(error)).toBe(expectedClass);
	});
});

const NO_RECOVERY = { split: false, perItem: false, legacyFallback: false };

describe("getSegmentFailureRecovery", () => {
	test.each([
		["a run-fatal error", invalidApiKey, NO_RECOVERY],
		[
			"unusable model output",
			new ApplicationError(
				"Segment batch response was not valid JSON",
				ErrorCode.TranslationFailed,
				"op",
				{
					llmOutputFailure: LLM_OUTPUT_FAILURES.structuredOutput,
				},
			),
			{ split: true, perItem: true, legacyFallback: true },
		],
		[
			"a rejected request",
			createOpenAIApiErrorFixture({ status: StatusCodes.BAD_REQUEST, message: "Bad request" }),
			NO_RECOVERY,
		],
		[
			"an exhausted server error",
			createOpenAIApiErrorFixture({
				status: StatusCodes.BAD_GATEWAY,
				message: "Provider returned error",
			}),
			{ split: false, perItem: false, legacyFallback: true },
		],
		[
			"empty content after every retry",
			new ApplicationError("No content returned from language model", ErrorCode.NoContent, "op"),
			NO_RECOVERY,
		],
	] as const)("allows %s only the agreed recovery", (_label, error, expectedRecovery) => {
		expect(getSegmentFailureRecovery(error)).toEqual(expectedRecovery);
	});
});
