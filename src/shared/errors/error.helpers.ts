import { RequestError } from "@octokit/request-error";
import { APIError } from "openai/error";
import { AbortError } from "p-retry";

import type { Logger } from "pino";

import { ApplicationError, ErrorCode } from "./error";

/**
 * Handles top-level errors with structured logging.
 *
 * Provides clean, informative error logging at the application entry point.
 * Handles different error types appropriately:
 * - {@link ApplicationError}: Logs with code, operation, and metadata
 * - Library errors ({@link RequestError}, {@link APIError}): Logs with status codes and context
 * - Generic errors ({@link Error}): Logs with message and stack trace
 *
 * @param error The error to handle
 * @param logger Logger instance to use for fatal output
 *
 * @example
 * ```typescript
 * try {
 *   await runWorkflow();
 * } catch (error) {
 *   handleTopLevelError(error, logger);
 *   process.exit(1);
 * }
 * ```
 */
export function handleTopLevelError(error: unknown, logger: Logger): void {
	if (error instanceof ApplicationError) {
		const logContext: Record<string, unknown> = {
			errorCode: error.code,
			operation: error.operation,
			message: error.message,
		};

		if (error.statusCode) {
			logContext["statusCode"] = error.statusCode;
		}

		if (error.metadata) {
			logContext["metadata"] = error.metadata;
		}

		logger.fatal(logContext, `Workflow failed: ${error.displayMessage}`);
		return;
	}

	if (error instanceof RequestError || isUncastRequestError(error)) {
		logger.fatal(
			{
				errorType: ErrorCode.OctokitRequestError,
				statusCode: error.status,
				message: error.message,
				requestId: error.response?.headers["x-github-request-id"],
				url: error.request.url,
			},
			`GitHub API error: ${error.message}`,
		);
		return;
	}

	if (isLlmApiError(error)) {
		logger.fatal(
			{
				errorType: ErrorCode.OpenAIApiError,
				message: error.message,
				...toLlmApiErrorLogFields(error),
			},
			`LLM API error: ${error.message}`,
		);
		return;
	}

	if (error instanceof Error) {
		logger.fatal(
			{
				errorType: ErrorCode.UnknownError,
				message: error.message,
				stack: error.stack,
			},
			`Unexpected error: ${error.message}`,
		);
		return;
	}

	logger.fatal(
		{
			errorType: ErrorCode.UnknownError,
			error: String(error),
		},
		`Unknown error: ${String(error)}`,
	);
}

/** Ways an LLM response can be unusable even though the request itself succeeded */
export const LLM_OUTPUT_FAILURES = {
	/** The model stopped at the completion token limit */
	truncated: "truncated",

	/** Segment batch response ids did not match the requested segments */
	idMismatch: "id-mismatch",

	/** Segment batch response was not valid JSON or failed schema validation */
	structuredOutput: "structured-output",
} as const;

/** One of the {@link LLM_OUTPUT_FAILURES} kinds */
export type LlmOutputFailure = (typeof LLM_OUTPUT_FAILURES)[keyof typeof LLM_OUTPUT_FAILURES];

/** Metadata key on {@link ApplicationError} that carries an {@link LlmOutputFailure} */
const LLM_OUTPUT_FAILURE_METADATA_KEY = "llmOutputFailure";

/**
 * Returns whether a value is one of the {@link LLM_OUTPUT_FAILURES}.
 *
 * @param value Value read from error metadata
 *
 * @returns `true` when `value` is a known failure kind
 */
function isLlmOutputFailure(value: unknown): value is LlmOutputFailure {
	return Object.values<unknown>(LLM_OUTPUT_FAILURES).includes(value);
}

/**
 * Reads the LLM output failure kind from an error, including when wrapped in {@link AbortError}.
 *
 * Translation code sets it as `metadata.llmOutputFailure` on the {@link ApplicationError} it
 * throws, so callers branch on a typed value instead of the error message.
 *
 * @param error Caught rejection from an LLM completion call
 *
 * @returns The failure kind, or `undefined` when the error is not an LLM output failure
 *
 * @example
 * ```typescript
 * const error = new ApplicationError("Segment batch response was not valid JSON", ErrorCode.TranslationFailed, "op", {
 *   llmOutputFailure: LLM_OUTPUT_FAILURES.structuredOutput,
 * });
 * getLlmOutputFailure(new AbortError(error)); // "structured-output"
 * ```
 */
export function getLlmOutputFailure(error: unknown): LlmOutputFailure | undefined {
	if (error instanceof AbortError) {
		return getLlmOutputFailure(error.originalError);
	}

	if (!(error instanceof ApplicationError)) return undefined;

	const metadata: unknown = error.metadata;
	if (!isRecord(metadata)) return undefined;

	const failure = metadata[LLM_OUTPUT_FAILURE_METADATA_KEY];

	return isLlmOutputFailure(failure) ? failure : undefined;
}

/**
 * Returns whether `error` is a max-completion-token truncation from the translator.
 *
 * @param error Caught rejection from an LLM completion call (e.g. `TranslationLlmClient.callLanguageModel`)
 *
 * @returns `true` when the model stopped at the completion token limit
 */
export function isCompletionLengthTruncationError(error: unknown) {
	return getLlmOutputFailure(error) === LLM_OUTPUT_FAILURES.truncated;
}

/**
 * Returns whether a value is a non-null object record.
 *
 * @param value Value to narrow
 *
 * @returns `true` when `value` is a plain object record
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** {@link APIError} narrowed to concrete, non-generic member types for safe field access */
type LlmApiError = APIError<
	number | undefined,
	Headers | undefined,
	Record<string, unknown> | undefined
>;

/**
 * Narrows an unknown value to an {@link LlmApiError}, covering both real `instanceof` matches
 * and uncast errors that cross a package boundary (see {@link isUncastAPIError}).
 *
 * @param error The value to check
 *
 * @returns `true` when `error` is an OpenAI-compatible API error
 */
function isLlmApiError(error: unknown): error is LlmApiError {
	return error instanceof APIError || isUncastAPIError(error);
}

/**
 * Parses a string when it looks like JSON; otherwise returns the original value.
 *
 * @param value Candidate JSON string or any other value
 *
 * @returns Parsed JSON value, or the original input when parsing does not apply
 */
function tryParseJsonString(value: unknown): unknown {
	if (typeof value !== "string") {
		return value;
	}

	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return value;
	}

	const firstChar = trimmed.at(0);
	if (firstChar !== "{" && firstChar !== "[") {
		return value;
	}

	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

/**
 * Normalizes OpenRouter provider metadata for structured logging by parsing embedded JSON `raw` payloads.
 *
 * @param metadata OpenRouter `metadata` object from an API error
 *
 * @returns Metadata with parsed `raw` and `previous_errors[].raw` values when JSON
 */
function normalizeProviderMetadataForLogging(
	metadata: Record<string, unknown>,
): Record<string, unknown> {
	const normalized: Record<string, unknown> = { ...metadata };

	if (typeof normalized["raw"] === "string") {
		normalized["raw"] = tryParseJsonString(normalized["raw"]);
	}

	if (Array.isArray(normalized["previous_errors"])) {
		normalized["previous_errors"] = normalized["previous_errors"].map((entry) => {
			if (!isRecord(entry)) {
				return entry;
			}

			const item: Record<string, unknown> = { ...entry };
			if (typeof item["raw"] === "string") {
				item["raw"] = tryParseJsonString(item["raw"]);
			}

			return item;
		});
	}

	return normalized;
}

/**
 * Flattens nested OpenAI-style error payloads into searchable text for logging and quota heuristics.
 *
 * @param value The nested `error` field from an OpenAI-compatible API error, when present
 *
 * @returns Concatenated string fragments, or an empty string when nothing useful is present
 */
export function flattenOpenAiStyleErrorPayload(value: unknown): string {
	if (value === null || value === undefined) return "";

	if (typeof value === "string") return value;

	if (typeof value === "number" || typeof value === "boolean") return String(value);

	if (typeof value === "object") {
		const record = value as { message?: unknown; error?: unknown; metadata?: unknown };

		if (typeof record.message === "string" && record.message.trim().length > 0) {
			return record.message;
		}

		if (record.metadata !== undefined) {
			if (isRecord(record.metadata)) {
				const raw = record.metadata["raw"];
				if (typeof raw === "string" && raw.trim().length > 0) {
					const parsed = tryParseJsonString(raw);
					const fromRaw = flattenOpenAiStyleErrorPayload(parsed);
					if (fromRaw.length > 0) {
						return fromRaw;
					}

					return raw;
				}
			}

			const metadataText = flattenOpenAiStyleErrorPayload(record.metadata);
			if (metadataText.length > 0) return metadataText;
		}

		if (record.error !== undefined) {
			const nested = flattenOpenAiStyleErrorPayload(record.error);
			if (nested.length > 0) return nested;
		}

		try {
			return JSON.stringify(value);
		} catch {
			return "";
		}
	}

	return "";
}

/** Log-safe fields extracted from an {@link LlmApiError}, as returned by {@link toLlmApiErrorLogFields} */
export interface LlmApiErrorLogFields {
	/** HTTP status from the provider response */
	statusCode?: number;

	/** Provider error type string when present */
	llmErrorType?: string;

	/** Provider request id for support correlation */
	requestId?: string | null;

	/** Flattened provider error message when present */
	providerMessage?: string;

	/** OpenRouter `metadata` payload when present */
	providerMetadata?: Record<string, unknown>;
}

/**
 * Returns log-safe LLM API error fields, including OpenRouter provider metadata when present.
 *
 * @param error Caught rejection from the OpenAI-compatible client
 *
 * @returns Structured fields for error/fatal logs, or an empty object for non-LLM errors
 */
export function toLlmApiErrorLogFields(error: unknown): LlmApiErrorLogFields {
	if (!isLlmApiError(error)) {
		return {};
	}

	const providerMessage = flattenOpenAiStyleErrorPayload(error.error);
	const providerMetadata =
		isRecord(error.error) && isRecord(error.error["metadata"]) ?
			normalizeProviderMetadataForLogging(error.error["metadata"])
		:	undefined;

	return {
		statusCode: error.status,
		llmErrorType: error.type,
		requestId: error.requestID,
		...(providerMessage.length > 0 ? { providerMessage } : {}),
		...(providerMetadata ? { providerMetadata } : {}),
	};
}

/**
 * Returns log-safe fields from an error without request headers or other sensitive payloads.
 *
 * @param error Caught rejection or thrown value
 *
 * @returns Message, name, and optional HTTP status or error code
 */
export function toSafeErrorLogFields(error: unknown) {
	if (error instanceof ApplicationError) {
		return {
			message: error.message,
			name: error.name,
			code: error.code,
			...(error.statusCode !== undefined ? { status: error.statusCode } : {}),
		};
	}

	if (error instanceof RequestError || isUncastRequestError(error)) {
		return {
			message: error.message,
			name: error.name,
			status: error.status,
		};
	}

	if (isLlmApiError(error)) {
		return {
			message: error.message,
			name: error.name,
			status: error.status,
			...toLlmApiErrorLogFields(error),
		};
	}

	if (error instanceof Error) {
		return {
			message: error.message,
			name: error.name,
		};
	}

	return {
		message: String(error),
		name: "UnknownError",
	};
}

/**
 * Returns whether an error is a workflow circuit-breaker termination.
 *
 * @param error Caught rejection from batch file processing
 *
 * @returns `true` when consecutive failure threshold halted the workflow
 */
export function isCircuitBreakerError(error: unknown) {
	if (!(error instanceof ApplicationError)) return false;
	if (!isRecord(error.metadata)) return false;

	return error.metadata["circuitBreaker"] === true;
}

/**
 * Exhaustively checks whether the provided error is an uncast {@link RequestError}
 *
 * @param error The error to check
 *
 * @returns `true` if the error matches {@link RequestError}'s shape, `false` otherwise
 */
export function isUncastRequestError(error: unknown): error is RequestError {
	return (
		typeof error === "object" &&
		error != null &&
		"name" in error &&
		error.name === "HttpError" &&
		"status" in error &&
		typeof error.status === "number" &&
		"request" in error &&
		typeof error.request === "object" &&
		error.request != null &&
		"method" in error.request &&
		"url" in error.request &&
		"headers" in error.request
	);
}

/**
 * Exhaustively checks whether the provided error is an uncast {@link APIError}
 *
 * @param error The error to check
 *
 * @returns `true` if the error matches {@link APIError}'s shape, `false` otherwise
 */
export function isUncastAPIError(error: unknown): error is APIError {
	return (
		typeof error === "object" &&
		error != null &&
		"name" in error &&
		error.name === "APIError" &&
		"status" in error &&
		typeof error.status === "number" &&
		"error" in error &&
		"type" in error &&
		"code" in error &&
		"param" in error &&
		"headers" in error &&
		"requestID" in error
	);
}
