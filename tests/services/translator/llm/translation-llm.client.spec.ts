import { beforeEach, describe, expect, test } from "bun:test";

import type { TranslationLlmClientDependencies } from "@/app/services/translator/llm/translation-llm.client.types";

import { localeService } from "@/app/composition";
import { SEGMENT_BATCH_ID_MISMATCH_RECOVERY_OPTIONS } from "@/app/services/translator/llm/segment-batch-id-match.util";
import { TranslationLlmClient } from "@/app/services/translator/llm/translation-llm.client";
import { TranslationPromptBuilder } from "@/app/services/translator/llm/translation-prompt.builder";
import { ApplicationError, ErrorCode, isCompletionLengthTruncationError } from "@/shared/errors/";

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

function createTestLlmClient(overrides?: { retries?: number }) {
	const languageDetector = createMockLanguageDetectorService();
	const promptBuilder = new TranslationPromptBuilder(
		languageDetector as unknown as ConstructorParameters<typeof TranslationPromptBuilder>[0],
		localeService,
	);

	return new TranslationLlmClient({
		openai: createMockOpenAI(mockChatCompletionsCreate),
		model: "test-model",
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
			).rejects.toThrow("truncated frontmatter batch JSON");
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
		test("returns parsed envelope for valid structured JSON", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture(
					createSegmentBatchLlmJsonContent([{ segmentId: "s0", translated: "Olá mundo" }]),
				),
			);

			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const { envelope } = await llmClient.callLanguageModelSegmentBatch(file, [
				{ segmentId: "root/paragraph#0", source: "Hello world" },
			]);

			expect(envelope.items[0]?.translated).toBe("Olá mundo");
			expect(envelope.items[0]?.segmentId).toBe("root/paragraph#0");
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
				llmClient.callLanguageModelSegmentBatch(file, [
					{ segmentId: "root/paragraph#0", source: "Hello world" },
				]),
			).rejects.toThrow("Language model returned error finish reason");
		});

		test("follows up with missing segment ids only after a partial batch response", async () => {
			mockChatCompletionsCreate
				.mockResolvedValueOnce(
					createChatCompletionFixture(
						createSegmentBatchLlmJsonContent([{ segmentId: "s0", translated: "Olá" }]),
					),
				)
				.mockResolvedValueOnce(
					createChatCompletionFixture(
						createSegmentBatchLlmJsonContent([{ segmentId: "s0", translated: "Mundo" }]),
					),
				);

			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const { envelope } = await llmClient.callLanguageModelSegmentBatch(file, [
				{ segmentId: "root/paragraph#0", source: "Hello" },
				{ segmentId: "root/paragraph#1", source: "world" },
			]);

			expect(envelope.items).toEqual([
				{ segmentId: "root/paragraph#0", translated: "Olá" },
				{ segmentId: "root/paragraph#1", translated: "Mundo" },
			]);
			expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(2);
		});

		test("requests a segment again when its translation looks cut at a straight double quote", async () => {
			mockChatCompletionsCreate
				.mockResolvedValueOnce(
					createChatCompletionFixture(
						createSegmentBatchLlmJsonContent([
							{ segmentId: "s0", translated: "Olá mundo" },
							{
								segmentId: "s1",
								translated: "Tente buscar um vídeo, selecioná-lo e clicar em ",
							},
						]),
					),
				)
				.mockResolvedValueOnce(
					createChatCompletionFixture(
						createSegmentBatchLlmJsonContent([
							{
								segmentId: "s0",
								translated: "Tente buscar um vídeo, selecioná-lo e clicar em «voltar»:",
							},
						]),
					),
				);

			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const { envelope } = await llmClient.callLanguageModelSegmentBatch(file, [
				{ segmentId: "root/paragraph#0", source: "Hello world" },
				{
					segmentId: "root/paragraph#1",
					source: 'Try searching for a video, selecting it, and clicking "back":',
				},
			]);

			expect(envelope.items).toEqual([
				{ segmentId: "root/paragraph#0", translated: "Olá mundo" },
				{
					segmentId: "root/paragraph#1",
					translated: "Tente buscar um vídeo, selecioná-lo e clicar em «voltar»:",
				},
			]);
			expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(2);
		});

		test("sends straight quotes as curly ones and restores them in the translation", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture(
					createSegmentBatchLlmJsonContent([
						{ segmentId: "s0", translated: "Clique em “voltar”." },
					]),
				),
			);

			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const { envelope } = await llmClient.callLanguageModelSegmentBatch(file, [
				{ segmentId: "root/paragraph#0", source: 'Click "back".' },
			]);

			const sentPayload = JSON.stringify(mockChatCompletionsCreate.mock.calls[0]);

			expect(sentPayload).toContain("Click “back”.");
			expect(envelope.items).toEqual([
				{ segmentId: "root/paragraph#0", translated: 'Clique em "voltar".' },
			]);
		});

		test("keeps a quote-cut translation after one retry instead of failing the batch", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture(
					createSegmentBatchLlmJsonContent([{ segmentId: "s0", translated: "Clique em " }]),
				),
			);

			const file = createTranslationFileFixture({ content: "# Hi\n\nHello world" });

			const { envelope } = await llmClient.callLanguageModelSegmentBatch(file, [
				{ segmentId: "root/paragraph#0", source: 'Click "Reset" on the sandbox.' },
			]);

			expect(envelope.items).toEqual([{ segmentId: "root/paragraph#0", translated: "Clique em " }]);
			expect(mockChatCompletionsCreate).toHaveBeenCalledTimes(2);
		});

		test("throws ApplicationError with id mismatch diagnostics when response segment ids do not match request", async () => {
			mockChatCompletionsCreate.mockResolvedValue(
				createChatCompletionFixture(
					createSegmentBatchLlmJsonContent([{ segmentId: "s9", translated: "Olá" }]),
				),
			);

			const file = createTranslationFileFixture({ content: "# Hi\n\nHello" });

			try {
				await llmClient.callLanguageModelSegmentBatch(file, [
					{ segmentId: "root/paragraph#0", source: "Hello" },
				]);
				throw new Error("expected rejection");
			} catch (error) {
				expect(error).toBeInstanceOf(ApplicationError);
				if (!(error instanceof ApplicationError)) {
					return;
				}

				expect(error.message).toBe("Segment batch response ids do not match requested segments");
				expect(error.metadata).toMatchObject({
					segmentBatchIdMismatch: {
						missingIds: ["root/paragraph#0"],
						extraIds: ["s9"],
					},
					recoveryOptions: [...SEGMENT_BATCH_ID_MISMATCH_RECOVERY_OPTIONS],
				});
			}
		});
	});
});
