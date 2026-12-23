import { beforeEach, describe, expect, test } from "bun:test";

import type { TranslationLlmClientDependencies } from "@/app/services/translator/llm/translation-llm.client.types";

import { localeService } from "@/app/composition";
import { TranslationLlmClient } from "@/app/services/translator/llm/translation-llm.client";
import { TranslationPromptBuilder } from "@/app/services/translator/llm/translation-prompt.builder";
import { baseLogger } from "@/app/utils/";
import {
	ApplicationError,
	ErrorCode,
	getLlmOutputFailure,
	isCompletionLengthTruncationError,
	LLM_OUTPUT_FAILURES,
} from "@/shared/errors/";

import {
	createChatCompletionFixture,
	createFrontmatterBatchLlmJsonContent,
	createSegmentBatchLlmJsonContent,
	createTranslationFileFixture,
} from "@tests/fixtures";
import {
	createChatCompletionsMock,
	createMockLanguageDetectorService,
	createMockOpenAI,
	createMockQueue,
} from "@tests/mocks";

const mockChatCompletionsCreate = createChatCompletionsMock();

function createTestLlmClient(overrides?: { retries?: number; fallbackModels?: string[] }) {
	const languageDetector = createMockLanguageDetectorService();
	const promptBuilder = new TranslationPromptBuilder(
		languageDetector as unknown as ConstructorParameters<typeof TranslationPromptBuilder>[0],
		localeService,
	);

	return new TranslationLlmClient({
		openai: createMockOpenAI(mockChatCompletionsCreate),
		model: "test-model",
		fallbackModels: overrides?.fallbackModels,
		queue: createMockQueue(),
		retryConfig: {
			retries: overrides?.retries ?? 0,
			factor: 1,
			minTimeout: 1,
			maxTimeout: 10,
			randomize: false,
		},
		promptBuilder,
		estimateInputTokens: (content: string) => Math.ceil(content.length / 4),
		getCompletionTokenCap: () => 4_096,
		resolveDocumentSourceLanguage: () => Promise.resolve("en"),
		getTranslationGuidelines: () => null,
	} as unknown as TranslationLlmClientDependencies);
}

describe("TranslationLlmClient", () => {
	let llmClient: TranslationLlmClient;

	beforeEach(() => {
		mockChatCompletionsCreate.mockClear();
		llmClient = createTestLlmClient();
	});

	describe("fallback models", () => {
		test("sends OpenRouter's models list with the primary model first", async () => {
			const client = createTestLlmClient({ fallbackModels: ["z-ai/glm-5.3:free", "acme/paid"] });
			mockChatCompletionsCreate.mockResolvedValue(createChatCompletionFixture("ok"));

			await client.pingLanguageModel(baseLogger);

			expect(mockChatCompletionsCreate.mock.calls[0]?.[0]).toMatchObject({
				model: "test-model",
				models: ["test-model", "z-ai/glm-5.3:free", "acme/paid"],
			});
		});

		test("sends no models list when no fallback is configured", async () => {
			mockChatCompletionsCreate.mockResolvedValue(createChatCompletionFixture("ok"));
			await llmClient.pingLanguageModel(baseLogger);

			expect(mockChatCompletionsCreate.mock.calls[0]?.[0]).not.toHaveProperty("models");
		});
	});

	describe("isLLMResponseValid", () => {
		test("returns false when completion has no id or usage", () => {
			const invalid = createChatCompletionFixture({
				id: undefined,
				usage: undefined,
				choices: [],
			});

			expect(llmClient.isLLMResponseValid(invalid)).toBe(false);
		});
	});

	describe("getLLMCompletionParams", () => {
		test("caps output with max_completion_tokens", () => {
			const file = createTranslationFileFixture({ content: "Hello world" });

			const params = llmClient.getLLMCompletionParams(file, "Hello world");

			expect(params.max_completion_tokens).toBe(4_096);
		});

		test("sets OpenRouter run attribution on the deprecated user field", () => {
			const file = createTranslationFileFixture({ content: "Hello world" });

			const params = llmClient.getLLMCompletionParams(file, "Hello world");

			// eslint-disable-next-line @typescript-eslint/no-deprecated -- OpenRouter run attribution
			expect(typeof params.user).toBe("string");
			// eslint-disable-next-line @typescript-eslint/no-deprecated -- OpenRouter run attribution
			expect(params.user?.length).toBeGreaterThan(0);
		});
	});

	describe("callLanguageModel", () => {
		test("surfaces finish_reason length as completion truncation error", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [
						{
							message: { content: "partial", refusal: null, role: "assistant" },
							finish_reason: "length",
							index: 0,
							logprobs: null,
						},
					],
				}),
			);

			const file = createTranslationFileFixture({ content: "Hello world" });

			try {
				await llmClient.callLanguageModel(file);
				throw new Error("expected rejection");
			} catch (error) {
				expect(isCompletionLengthTruncationError(error)).toBe(true);
			}
		});

		test("retries once then returns translated content", async () => {
			let attempt = 0;
			mockChatCompletionsCreate.mockImplementation(() => {
				attempt += 1;
				if (attempt === 1) {
					return Promise.reject(new Error("transient failure"));
				}
				return Promise.resolve(createChatCompletionFixture("Olá mundo"));
			});

			const file = createTranslationFileFixture({ content: "Hello world" });
			const clientWithRetry = createTestLlmClient({ retries: 1 });

			const translated = await clientWithRetry.callLanguageModel(file);

			expect(translated.content).toBe("Olá mundo");
			expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(2);
		});

		test("throws NoContent ApplicationError when the response has no choices", () => {
			mockChatCompletionsCreate.mockResolvedValue({
				...createChatCompletionFixture("unused"),
				choices: undefined,
				error: { code: 502, message: "Upstream timed out" },
			} as unknown as ReturnType<typeof createChatCompletionFixture>);

			const file = createTranslationFileFixture({ content: "Hello world" });

			expect(llmClient.callLanguageModel(file)).rejects.toMatchObject({
				code: ErrorCode.NoContent,
				metadata: { providerError: { code: 502, message: "Upstream timed out" } },
			});
		});

		test("retries a response with no choices then returns translated content", async () => {
			let attempt = 0;
			mockChatCompletionsCreate.mockImplementation(() => {
				attempt += 1;
				if (attempt === 1) {
					return Promise.resolve({
						...createChatCompletionFixture("unused"),
						choices: undefined,
					} as unknown as ReturnType<typeof createChatCompletionFixture>);
				}
				return Promise.resolve(createChatCompletionFixture("Olá mundo"));
			});

			const file = createTranslationFileFixture({ content: "Hello world" });
			const clientWithRetry = createTestLlmClient({ retries: 1 });

			const translated = await clientWithRetry.callLanguageModel(file);

			expect(translated.content).toBe("Olá mundo");
			expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(2);
		});

		test("throws ApplicationError when model returns empty content", () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [{ message: { content: null } }],
				}),
			);

			const file = createTranslationFileFixture({ content: "Hello world" });

			expect(llmClient.callLanguageModel(file)).rejects.toThrow(ApplicationError);
		});

		test("throws ApplicationError when finish_reason is error", () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [
						{
							message: { content: "partial", refusal: null, role: "assistant" },
							finish_reason: "error",
							index: 0,
							logprobs: null,
						},
					],
				}),
			);

			const file = createTranslationFileFixture({ content: "Hello world" });

			expect(llmClient.callLanguageModel(file)).rejects.toThrow(
				"Language model returned error finish reason",
			);
		});
	});

	describe("callLanguageModelFrontmatterBatch", () => {
		test("throws ApplicationError when finish_reason is length", () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [
						{
							message: {
								content: createFrontmatterBatchLlmJsonContent("Bem-vindo"),
								refusal: null,
								role: "assistant",
							},
							finish_reason: "length",
							index: 0,
							logprobs: null,
						},
					],
				}),
			);

			const file = createTranslationFileFixture({
				content: "---\ndescription: Welcome\n---\n\n# Hi",
			});

			expect(
				llmClient.callLanguageModelFrontmatterBatch(file, [
					{ fieldKey: "description", source: "Welcome" },
				]),
			).rejects.toMatchObject({
				metadata: { llmOutputFailure: LLM_OUTPUT_FAILURES.truncated },
			});
		});

		test("throws ApplicationError when finish_reason is error", () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [
						{
							message: {
								content: createFrontmatterBatchLlmJsonContent("Bem-vindo"),
								refusal: null,
								role: "assistant",
							},
							finish_reason: "error",
							index: 0,
							logprobs: null,
						},
					],
				}),
			);

			const file = createTranslationFileFixture({
				content: "---\ndescription: Welcome\n---\n\n# Hi",
			});

			expect(
				llmClient.callLanguageModelFrontmatterBatch(file, [
					{ fieldKey: "description", source: "Welcome" },
				]),
			).rejects.toThrow("Language model returned error finish reason");
		});

		test("returns parsed envelope for valid structured JSON", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture(createFrontmatterBatchLlmJsonContent("Bem-vindo")),
			);

			const file = createTranslationFileFixture({
				content: "---\ndescription: Welcome\n---\n\n# Hi",
			});

			const { envelope } = await llmClient.callLanguageModelFrontmatterBatch(file, [
				{ fieldKey: "description", source: "Welcome" },
			]);

			expect(envelope.items[0]?.translated).toBe("Bem-vindo");
		});

		test("maps invalid JSON to ApplicationError with TranslationFailed code", async () => {
			mockChatCompletionsCreate.mockResolvedValue(createChatCompletionFixture("not-json"));

			const file = createTranslationFileFixture({
				content: "---\ndescription: Welcome\n---\n\n# Hi",
			});

			try {
				await llmClient.callLanguageModelFrontmatterBatch(file, [
					{ fieldKey: "description", source: "Welcome" },
				]);
				throw new Error("expected rejection");
			} catch (error) {
				expect(error).toBeInstanceOf(ApplicationError);
				if (error instanceof ApplicationError) {
					expect(error.code).toBe(ErrorCode.TranslationFailed);
				}
			}
		});
	});

	describe("callLanguageModelSegmentBatch", () => {
		test("returns the parsed envelope addressed by the ids that were sent", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture(
					createSegmentBatchLlmJsonContent([{ segmentId: "s0", translated: "Olá mundo" }]),
				),
			);
			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const { envelope } = await llmClient.callLanguageModelSegmentBatch(file, [
				{ segmentId: "s0", source: "Hello world" },
			]);

			expect(envelope.items).toEqual([{ segmentId: "s0", translated: "Olá mundo" }]);
		});

		test("throws ApplicationError when finish_reason is error", () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [
						{
							message: {
								content: createSegmentBatchLlmJsonContent([
									{ segmentId: "s0", translated: "Olá mundo" },
								]),
								refusal: null,
								role: "assistant",
							},
							finish_reason: "error",
							index: 0,
							logprobs: null,
						},
					],
				}),
			);
			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			expect(
				llmClient.callLanguageModelSegmentBatch(file, [{ segmentId: "s0", source: "Hello world" }]),
			).rejects.toThrow("Language model returned error finish reason");
		});

		test("throws a truncated failure without retrying the same payload", async () => {
			const retryingClient = createTestLlmClient({ retries: 2 });
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture({
					choices: [
						{
							message: { content: '{"items": [', refusal: null, role: "assistant" },
							finish_reason: "length",
							index: 0,
							logprobs: null,
						},
					],
				}),
			);
			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const error = await retryingClient
				.callLanguageModelSegmentBatch(file, [{ segmentId: "s0", source: "Hello world" }])
				.catch((rejection: unknown) => rejection);

			expect(getLlmOutputFailure(error)).toBe(LLM_OUTPUT_FAILURES.truncated);
			expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(1);
		});

		test("throws a structured-output failure when the response is not valid JSON", async () => {
			mockChatCompletionsCreate.mockResolvedValue(createChatCompletionFixture("not json"));
			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const error = await llmClient
				.callLanguageModelSegmentBatch(file, [{ segmentId: "s0", source: "Hello world" }])
				.catch((rejection: unknown) => rejection);

			expect(getLlmOutputFailure(error)).toBe(LLM_OUTPUT_FAILURES.structuredOutput);
		});
	});

	describe("truncated replies", () => {
		type ClientCall = (client: TranslationLlmClient) => Promise<unknown>;

		const file = createTranslationFileFixture({
			content: "---\ndescription: Welcome\n---\n\n# Hi\n\nHello world",
		});

		test.each<[string, ClientCall]>([
			["markdown", (client: TranslationLlmClient) => client.callLanguageModel(file, "# Hi")],
			[
				"frontmatter batch",
				(client: TranslationLlmClient) =>
					client.callLanguageModelFrontmatterBatch(file, [
						{ fieldKey: "description", source: "Welcome" },
					]),
			],
			[
				"segment batch",
				(client: TranslationLlmClient) =>
					client.callLanguageModelSegmentBatch(file, [{ segmentId: "s0", source: "Hello world" }]),
			],
		])(
			"%s call classifies an empty reply cut at the token limit as truncated, without retrying",
			async (_path, call) => {
				const retryingClient = createTestLlmClient({ retries: 2 });
				mockChatCompletionsCreate.mockResolvedValue(
					createChatCompletionFixture({
						choices: [
							{
								message: { content: "", refusal: null, role: "assistant" },
								finish_reason: "length",
								index: 0,
								logprobs: null,
							},
						],
					}),
				);

				const error = await call(retryingClient).catch((rejection: unknown) => rejection);

				expect(getLlmOutputFailure(error)).toBe(LLM_OUTPUT_FAILURES.truncated);
				expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(1);
			},
		);
	});
});
