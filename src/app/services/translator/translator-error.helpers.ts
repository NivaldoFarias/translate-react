import { StatusCodes } from "http-status-codes";
import { APIError } from "openai/error";
import { AbortError } from "p-retry";

import { isRunFatalLlmError } from "@/app/utils/llm-rate-limit.util";
import { ApplicationError, getLlmOutputFailure } from "@/shared/errors/";

/** Kinds of failure a segment translation can end with, after the client's own retries. */
export const SEGMENT_FAILURE_CLASSES = {
	/** An LLM account error every later file would hit too (see {@link isRunFatalLlmError}) */
	runFatal: "runFatal",

	/** The model replied, but the output was unusable (truncated, invalid JSON, wrong ids) */
	modelOutput: "modelOutput",

	/** The provider rejected the request itself (HTTP 400) */
	invalidRequest: "invalidRequest",

	/** A transport failure that outlasted the retries (5xx, 429, timeouts, network) */
	transport: "transport",

	/** Any other domain failure, such as empty content after every retry */
	other: "other",
} as const;

/** One of {@link SEGMENT_FAILURE_CLASSES}. */
export type SegmentFailureClass =
	(typeof SEGMENT_FAILURE_CLASSES)[keyof typeof SEGMENT_FAILURE_CLASSES];

/** What a segment translation failure allows the translator to try next. */
export interface SegmentFailureRecovery {
	/** Split the batch in half and translate each half */
	split: boolean;

	/** Translate each item of the batch on its own */
	perItem: boolean;

	/** Fall back to full-body translation for the whole page */
	legacyFallback: boolean;
}

/**
 * Recovery allowed for each failure class. Anything not allowed fails the page, and a run-fatal
 * error also stops the run.
 */
const SEGMENT_FAILURE_RECOVERY = {
	runFatal: { split: false, perItem: false, legacyFallback: false },
	modelOutput: { split: true, perItem: true, legacyFallback: true },
	invalidRequest: { split: false, perItem: false, legacyFallback: false },
	transport: { split: false, perItem: false, legacyFallback: true },
	other: { split: false, perItem: false, legacyFallback: false },
} as const satisfies Record<SegmentFailureClass, SegmentFailureRecovery>;

/**
 * Classifies a segment translation failure, unwrapping `p-retry`'s {@link AbortError}.
 *
 * @param error Caught rejection from segment batch translation
 *
 * @returns The failure class that decides recovery in {@link getSegmentFailureRecovery}
 *
 * @example
 * ```typescript
 * classifySegmentFailure(new APIError(400, undefined, "Bad Request", undefined)); // "invalidRequest"
 * ```
 */
export function classifySegmentFailure(error: unknown): SegmentFailureClass {
	if (error instanceof AbortError) return classifySegmentFailure(error.originalError);

	if (isRunFatalLlmError(error)) return SEGMENT_FAILURE_CLASSES.runFatal;

	if (getLlmOutputFailure(error) !== undefined) return SEGMENT_FAILURE_CLASSES.modelOutput;

	if (error instanceof APIError && error.status === StatusCodes.BAD_REQUEST) {
		return SEGMENT_FAILURE_CLASSES.invalidRequest;
	}

	if (error instanceof ApplicationError) return SEGMENT_FAILURE_CLASSES.other;

	return SEGMENT_FAILURE_CLASSES.transport;
}

/**
 * Returns what a segment translation failure allows: splitting the batch, retrying items one at a
 * time, or falling back to full-body translation.
 *
 * Only model-output failures split or retry per item: a rejected request or an exhausted transport
 * error would fail the same way for every item. Transport failures may still recover through the
 * full-body path.
 *
 * @param error Caught rejection from segment batch translation
 *
 * @returns The recovery steps allowed for the error's {@link SegmentFailureClass}
 *
 * @example
 * ```typescript
 * if (!getSegmentFailureRecovery(error).legacyFallback) throw error;
 * ```
 */
export function getSegmentFailureRecovery(error: unknown): SegmentFailureRecovery {
	return SEGMENT_FAILURE_RECOVERY[classifySegmentFailure(error)];
}
