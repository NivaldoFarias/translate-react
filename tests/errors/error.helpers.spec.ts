import { describe, expect, mock, test } from "bun:test";
import { StatusCodes } from "http-status-codes";
import { AbortError } from "p-retry";

import {
	ApplicationError,
	ErrorCode,
	flattenOpenAiStyleErrorPayload,
	getLlmOutputFailure,
	handleTopLevelError,
	isCompletionLengthTruncationError,
	LLM_OUTPUT_FAILURES,
	toLlmApiErrorLogFields,
	toSafeErrorLogFields,
} from "@/shared/errors/";

import { createOctokitRequestErrorFixture, createOpenAIApiErrorFixture } from "@tests/fixtures";

describe("handleTopLevelError", () => {
	test("logs ApplicationError with displayMessage", () => {
		const fatalMock = mock((): void => undefined);
		const logger = { fatal: fatalMock, child: () => ({ fatal: fatalMock }) };

		const error = new ApplicationError(
			"Workflow failed",
			ErrorCode.TranslationFailed,
			"Test.operation",
			{ key: "value" },
		);

		handleTopLevelError(error, logger as never);

		expect(fatalMock).toHaveBeenCalledTimes(1);
		expect(fatalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				errorCode: ErrorCode.TranslationFailed,
				operation: "Test.operation",
				message: "Workflow failed",
				metadata: { key: "value" },
			}),
			expect.stringContaining("Workflow failed"),
		);
	});

	test("logs RequestError with GitHub context", () => {
		const fatalMock = mock((): void => undefined);
		const logger = { fatal: fatalMock, child: () => ({ fatal: fatalMock }) };

		const error = createOctokitRequestErrorFixture({
			message: "Not Found",
			status: StatusCodes.NOT_FOUND,
			options: {
				request: { url: "https://api.github.com/repos/x/y" },
				response: { headers: { "x-github-request-id": "req-123" } },
			},
		});

		handleTopLevelError(error, logger as never);

		expect(fatalMock).toHaveBeenCalledTimes(1);
		expect(fatalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				errorType: ErrorCode.OctokitRequestError,
				statusCode: StatusCodes.NOT_FOUND,
				message: "Not Found",
			}),
			expect.stringContaining("Not Found"),
		);
	});

	test("logs APIError with LLM context and provider metadata", () => {
		const fatalMock = mock(
			(_context: Record<string, unknown>, _message: string): void => undefined,
		);
		const logger = { fatal: fatalMock, child: () => ({ fatal: fatalMock }) };

		const error = createOpenAIApiErrorFixture({
			message: "400 Provider returned error",
			error: {
				type: "invalid_request_error",
				metadata: {
					provider_name: "OpenAI",
					raw: "Model does not support temperature",
				},
			},
			status: StatusCodes.BAD_REQUEST,
			headers: new Headers({ "x-request-id": "req-llm-456" }),
		});

		handleTopLevelError(error, logger as never);

		expect(fatalMock).toHaveBeenCalledTimes(1);
		expect(fatalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				errorType: ErrorCode.OpenAIApiError,
				statusCode: StatusCodes.BAD_REQUEST,
				providerMessage: "Model does not support temperature",
				providerMetadata: {
					provider_name: "OpenAI",
					raw: "Model does not support temperature",
				},
			}),
			expect.stringContaining("LLM API error"),
		);
	});

	test("logs generic Error with stack", () => {
		const fatalMock = mock(() => {
			/* empty */
		});
		const logger = { fatal: fatalMock, child: () => ({ fatal: fatalMock }) };

		const error = new Error("Unexpected failure");

		handleTopLevelError(error, logger as never);

		expect(fatalMock).toHaveBeenCalledTimes(1);
		expect(fatalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				errorType: ErrorCode.UnknownError,
				message: "Unexpected failure",
			}),
			expect.stringContaining("Unexpected failure"),
		);
	});

	test("logs non-Error with String(error)", () => {
		const fatalMock = mock(() => {
			/* empty */
		});
		const logger = { fatal: fatalMock, child: () => ({ fatal: fatalMock }) };

		handleTopLevelError("plain string error", logger as never);

		expect(fatalMock).toHaveBeenCalledTimes(1);
		expect(fatalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				errorType: ErrorCode.UnknownError,
				error: "plain string error",
			}),
			expect.stringContaining("plain string error"),
		);
	});
});

function createLlmOutputFailureError(llmOutputFailure: unknown) {
	return new ApplicationError(
		"Segment batch failed",
		ErrorCode.TranslationFailed,
		"SegmentBatchTranslator.translate",
		{ llmOutputFailure },
	);
}

describe("getLlmOutputFailure", () => {
	test.each(Object.values(LLM_OUTPUT_FAILURES))("returns '%s' from error metadata", (failure) => {
		expect(getLlmOutputFailure(createLlmOutputFailureError(failure))).toBe(failure);
	});

	test("unwraps AbortError", () => {
		const inner = createLlmOutputFailureError(LLM_OUTPUT_FAILURES.structuredOutput);

		expect(getLlmOutputFailure(new AbortError(inner))).toBe(LLM_OUTPUT_FAILURES.structuredOutput);
	});

	test("ignores the message of an ApplicationError without a failure kind", () => {
		const error = new ApplicationError(
			"Segment batch response ids do not match requested segments",
			ErrorCode.TranslationFailed,
			"SegmentBatchTranslator.translate",
		);

		expect(getLlmOutputFailure(error)).toBeUndefined();
	});

	test("returns undefined for an unknown failure kind", () => {
		expect(getLlmOutputFailure(createLlmOutputFailureError("timeout"))).toBeUndefined();
	});

	test.each([new Error("network"), new SyntaxError("bad json"), null])(
		"returns undefined for %p",
		(error) => {
			expect(getLlmOutputFailure(error)).toBeUndefined();
		},
	);
});

describe("isCompletionLengthTruncationError", () => {
	test("returns true for a truncated failure wrapped in AbortError", () => {
		const inner = createLlmOutputFailureError(LLM_OUTPUT_FAILURES.truncated);

		expect(isCompletionLengthTruncationError(new AbortError(inner))).toBe(true);
	});

	test("returns false for an id mismatch failure", () => {
		const error = createLlmOutputFailureError(LLM_OUTPUT_FAILURES.idMismatch);

		expect(isCompletionLengthTruncationError(error)).toBe(false);
	});
});

describe("toSafeErrorLogFields", () => {
	test("returns code and message for ApplicationError", () => {
		const fields = toSafeErrorLogFields(
			new ApplicationError("Workflow failed", ErrorCode.TranslationFailed, "Test.operation"),
		);

		expect(fields).toEqual({
			message: "Workflow failed",
			name: "ApplicationError",
			code: ErrorCode.TranslationFailed,
		});
	});

	test("returns provider metadata for APIError", () => {
		const fields = toSafeErrorLogFields(
			createOpenAIApiErrorFixture({
				message: "400 Provider returned error",
				status: StatusCodes.BAD_REQUEST,
				error: {
					metadata: {
						provider_name: "OpenAI",
						raw: "invalid model",
					},
				},
			}),
		);

		expect(fields).toMatchObject({
			status: StatusCodes.BAD_REQUEST,
			providerMetadata: {
				provider_name: "OpenAI",
				raw: "invalid model",
			},
		});
	});

	test("returns status and message for Octokit RequestError without request payload", () => {
		const fields = toSafeErrorLogFields(
			createOctokitRequestErrorFixture({
				status: StatusCodes.FORBIDDEN,
				message: "Forbidden",
			}),
		);

		expect(fields).toEqual({
			message: "Forbidden",
			name: "HttpError",
			status: StatusCodes.FORBIDDEN,
		});
		expect(fields).not.toHaveProperty("request");
	});
});

describe("flattenOpenAiStyleErrorPayload", () => {
	test("extracts nested provider metadata raw text", () => {
		const text = flattenOpenAiStyleErrorPayload({
			metadata: {
				provider_name: "OpenAI",
				raw: "Model not found",
			},
		});

		expect(text).toContain("Model not found");
	});

	test("extracts nested error message from JSON provider metadata raw", () => {
		const text = flattenOpenAiStyleErrorPayload({
			metadata: {
				provider_name: "Azure",
				raw: JSON.stringify({
					error: {
						message:
							"Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 5 instead.",
						type: "invalid_request_error",
						param: "max_output_tokens",
						code: "integer_below_min_value",
					},
				}),
			},
		});

		expect(text).toBe(
			"Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 5 instead.",
		);
	});
});

describe("toLlmApiErrorLogFields", () => {
	test("returns empty object for non-API errors", () => {
		expect(toLlmApiErrorLogFields(new Error("network"))).toEqual({});
	});

	test("parses JSON provider metadata raw into structured objects", () => {
		const fields = toLlmApiErrorLogFields(
			createOpenAIApiErrorFixture({
				message: "400 Provider returned error",
				status: StatusCodes.BAD_REQUEST,
				error: {
					metadata: {
						provider_name: "Azure",
						raw: JSON.stringify({
							error: {
								message: "Invalid max_output_tokens",
								code: "integer_below_min_value",
							},
						}),
						previous_errors: [
							{
								code: 400,
								message: "Provider returned error",
								provider_name: "OpenAI",
								raw: JSON.stringify({
									error: { message: "Same upstream rejection" },
								}),
							},
						],
					},
				},
			}),
		);

		expect(fields.providerMessage).toBe("Invalid max_output_tokens");
		expect(fields.providerMetadata).toEqual({
			provider_name: "Azure",
			raw: {
				error: {
					message: "Invalid max_output_tokens",
					code: "integer_below_min_value",
				},
			},
			previous_errors: [
				{
					code: 400,
					message: "Provider returned error",
					provider_name: "OpenAI",
					raw: {
						error: { message: "Same upstream rejection" },
					},
				},
			],
		});
	});
});
