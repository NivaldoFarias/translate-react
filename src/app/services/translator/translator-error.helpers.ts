import { StatusCodes } from "http-status-codes";
import { APIError } from "openai/error";
import { AbortError } from "p-retry";

import { isRunFatalLlmError } from "@/app/utils/llm-rate-limit.util";
import { ApplicationError, getLlmOutputFailure } from "@/shared/errors/";

/**
 * Returns whether a segment translation failure should fall back to legacy full-body translation.
 *
 * Run-fatal LLM errors ({@link isRunFatalLlmError}), 400 responses and {@link ApplicationError}
 * failures without an `llmOutputFailure` kind propagate instead of retrying via the legacy path.
 *
 * @param error Caught rejection from segment batch translation
 *
 * @returns `true` when legacy full-body or chunked translation may recover
 */
export function isSegmentTranslationLegacyFallbackEligible(error: unknown) {
	if (error instanceof AbortError) {
		return isSegmentTranslationLegacyFallbackEligible(error.originalError);
	}

	if (isRunFatalLlmError(error)) return false;

	if (error instanceof APIError && error.status === StatusCodes.BAD_REQUEST) return false;

	if (error instanceof ApplicationError) {
		return getLlmOutputFailure(error) !== undefined;
	}

	return true;
}
