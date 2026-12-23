import { StatusCodes } from "http-status-codes";
import { APIError } from "openai/error";
import { zodResponseFormat } from "openai/helpers/zod";
import pRetry, { AbortError } from "p-retry";

import type OpenAI from "openai";
import type { ChatCompletion } from "openai/resources";
import type { Logger } from "pino";

import type { TranslationFile } from "@/app/services/translator/translation-file";
import type { FrontmatterBatchFieldKey } from "@/app/services/translator/translator-frontmatter-batch.schema";
import type { SegmentBatchRequestItem } from "@/app/services/translator/translator-segment-batch.schema";

import type { TranslationLlmClientDependencies } from "./translation-llm.client.types";
import type {
	ChunkTranslationProgress,
	TranslationSystemPromptKind,
} from "./translation-system-prompt.types";

import {
	frontmatterBatchRequestEnvelopeSchema,
	frontmatterBatchTranslationEnvelopeSchema,
} from "@/app/services/translator/translator-frontmatter-batch.schema";
import {
	segmentBatchRequestEnvelopeSchema,
	segmentBatchTranslationEnvelopeSchema,
} from "@/app/services/translator/translator-segment-batch.schema";
import {
	baseLogger,
	buildOpenRouterRunUserId,
	getRateLimitResetWaitMs,
	isLlmCreditExhaustedError,
	isOpenRouterDailyFreeModelQuotaError,
} from "@/app/utils/";
import {
	ApplicationError,
	ErrorCode,
	getLlmOutputFailure,
	LLM_OUTPUT_FAILURES,
} from "@/shared/errors/";

import {
	CONNECTIVITY_TEST_MAX_TOKENS,
	CONNECTIVITY_TEST_MESSAGE,
	LLM_TEMPERATURE,
} from "../translator.constants";

import { extractTranslationLlmUsageFromCompletion } from "./translation-llm.usage";

const FRONTMATTER_BATCH_RESPONSE_FORMAT = zodResponseFormat(
	frontmatterBatchTranslationEnvelopeSchema,
	"frontmatter_batch_translations",
);

const SEGMENT_BATCH_RESPONSE_FORMAT = zodResponseFormat(
	segmentBatchTranslationEnvelopeSchema,
	"segment_batch_translations",
);

/** OpenRouter may return `error`, which the OpenAI SDK `finish_reason` union omits. */
type ProviderFinishReason =
	NonNullable<ChatCompletion["choices"][number]["finish_reason"]> | "error";

/**
 * Rejects provider completions that ended with `finish_reason: "error"`.
 *
 * @param finishReason Provider finish reason from the completion choice
 * @param operation Caller operation name for error attribution
 * @param metadata Additional context merged into the thrown error
 */
function rejectProviderFinishReasonErrors(
	finishReason: ProviderFinishReason | null | undefined,
	operation: string,
	metadata: Record<string, unknown>,
): void {
	if (finishReason !== "error") return;

	throw new ApplicationError(
		"Language model returned error finish reason",
		ErrorCode.TranslationFailed,
		operation,
		{
			...metadata,
			finishReason,
		},
	);
}

/**
 * Returns whether two model ids name the same model, ignoring a variant suffix such as `:free`.
 *
 * @param left Model id, for example from a completion's `model` field
 * @param right Configured model id
 *
 * @returns `true` when both ids match without their variant suffix
 *
 * @example
 * ```typescript
 * isSameModel("z-ai/glm-5.3", "z-ai/glm-5.3:free"); // true
 * ```
 */
function isSameModel(left: string, right: string) {
	const withoutVariant = (model: string) => model.replace(/:[^/]+$/, "");

	return withoutVariant(left) === withoutVariant(right);
}

/**
 * OpenAI transport for markdown, frontmatter and segment batch translation completions.
 *
 * Owns rate-limited chat completion calls, retries, and shared API error handling.
 */
export class TranslationLlmClient {
	private readonly openai: OpenAI;
	private readonly model: string;
	private readonly fallbackModels: readonly string[];
	private readonly logger = baseLogger.child({ component: TranslationLlmClient.name });
	private readonly queue: TranslationLlmClientDependencies["queue"];
	private readonly retryConfig: TranslationLlmClientDependencies["retryConfig"];
	private readonly promptBuilder: TranslationLlmClientDependencies["promptBuilder"];
	private readonly estimateInputTokens: TranslationLlmClientDependencies["estimateInputTokens"];
	private readonly getCompletionTokenCap: TranslationLlmClientDependencies["getCompletionTokenCap"];
	private readonly resolveDocumentSourceLanguage: TranslationLlmClientDependencies["resolveDocumentSourceLanguage"];
	private readonly getTranslationGuidelines: TranslationLlmClientDependencies["getTranslationGuidelines"];

	/**
	 * @param dependencies OpenAI client, queue, retry policy, and prompt helpers
	 */
	constructor(dependencies: TranslationLlmClientDependencies) {
		this.openai = dependencies.openai;
		this.model = dependencies.model;
		this.fallbackModels = dependencies.fallbackModels ?? [];
		this.queue = dependencies.queue;
		this.retryConfig = dependencies.retryConfig;
		this.promptBuilder = dependencies.promptBuilder;
		this.estimateInputTokens = dependencies.estimateInputTokens;
		this.getCompletionTokenCap = dependencies.getCompletionTokenCap;
		this.resolveDocumentSourceLanguage = dependencies.resolveDocumentSourceLanguage;
		this.getTranslationGuidelines = dependencies.getTranslationGuidelines;
	}

	/**
	 * Checks if an LLM API response is valid for connectivity tests.
	 *
	 * @param response LLM API response to check
	 *
	 * @returns `true` when the response has an id, usage, and a message
	 *
	 * @example
	 * ```typescript
	 * const ok = client.isLLMResponseValid(completion);
	 * if (!ok) throw new Error("Invalid LLM API response");
	 * ```
	 */
	public isLLMResponseValid(response: OpenAI.Chat.Completions.ChatCompletion) {
		return Boolean(
			response.id &&
			typeof response.usage?.total_tokens === "number" &&
			response.choices.at(0)?.message,
		);
	}

	/**
	 * Sends a minimal completion to check that the LLM API answers and accepts the credentials.
	 *
	 * Uses the same queue and retry policy as translation calls, so a transient rate limit or a reply
	 * with no choices (such as an OpenRouter 504 timeout) at startup does not fail the run.
	 *
	 * @param logger Logger for retry messages
	 *
	 * @returns Completion with at least one choice, for the caller to validate
	 *
	 * @throws {ApplicationError} With {@link ErrorCode.NoContent} when every attempt returns no choices
	 */
	public pingLanguageModel(logger: Logger) {
		return this.executeQueuedLlmCall({
			logger,
			contentLength: CONNECTIVITY_TEST_MESSAGE.length,
			attemptLabel: "LLM connectivity test",
			runAttempt: () =>
				this.createChatCompletion({
					model: this.model,
					messages: [{ role: "user", content: CONNECTIVITY_TEST_MESSAGE }],
					max_completion_tokens: CONNECTIVITY_TEST_MAX_TOKENS,
					temperature: LLM_TEMPERATURE,
				}),
		});
	}

	/**
	 * Adds OpenRouter's `models` list (`[model, ...fallbackModels]`) when fallbacks are configured.
	 *
	 * OpenRouter tries the listed models in order and moves on when one returns an error.
	 *
	 * @param params Chat completion parameters for the primary model
	 *
	 * @returns `params` unchanged without fallbacks, otherwise a copy with `models` set
	 *
	 * @see {@link https://openrouter.ai/docs/guides/routing/model-fallbacks|OpenRouter model fallbacks}
	 */
	private withFallbackModels(
		params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
	): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
		if (this.fallbackModels.length === 0) return params;

		const withModels: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & {
			models: string[];
		} = { ...params, models: [params.model, ...this.fallbackModels] };

		return withModels;
	}

	/**
	 * Logs a warning when a fallback model, not `model`, served the completion.
	 *
	 * @param completion Chat completion whose `model` names the model that answered
	 */
	private warnWhenServedByFallback(completion: OpenAI.Chat.Completions.ChatCompletion) {
		if (this.fallbackModels.length === 0) return;

		const servedModel: unknown = completion.model;
		const servedByPrimary = typeof servedModel !== "string" || isSameModel(servedModel, this.model);

		if (servedByPrimary) return;

		this.logger.warn(
			{ requestedModel: this.model, servedModel, completionId: completion.id },
			"Completion served by a fallback model",
		);
	}

	/**
	 * Sends one chat completion and checks that the response carries at least one choice.
	 *
	 * OpenRouter can answer with HTTP 200 and an `error` object instead of `choices` (for example
	 * after an upstream timeout). Without this check, reading `completion.choices[0]` throws a
	 * `TypeError`, which `p-retry` never retries.
	 *
	 * @param params Chat completion parameters
	 *
	 * @returns The completion, with a non-empty `choices` array
	 *
	 * @throws {ApplicationError} With {@link ErrorCode.NoContent} when the response has no choices,
	 * so the caller's retry policy applies
	 */
	private async createChatCompletion(
		params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
	): Promise<OpenAI.Chat.Completions.ChatCompletion> {
		const completion = await this.openai.chat.completions.create(this.withFallbackModels(params));
		this.warnWhenServedByFallback(completion);
		const choices: unknown = completion.choices;

		if (!Array.isArray(choices) || choices.length === 0) {
			const providerError: unknown = (completion as unknown as Record<string, unknown>)["error"];

			throw new ApplicationError(
				"Language model response has no choices",
				ErrorCode.NoContent,
				`${TranslationLlmClient.name}.createChatCompletion`,
				{ model: this.model, completionId: completion.id, providerError },
			);
		}

		return completion;
	}

	/**
	 * Sends one chat completion and checks the reply in a fixed order: truncation, then a provider
	 * `finish_reason: "error"`, then empty content.
	 *
	 * Truncation is checked first so an empty reply cut off at the token limit still counts as
	 * truncated: callers split or re-chunk it instead of retrying the same budget.
	 *
	 * @param params Chat completion parameters
	 * @param check Failure attribution and logging
	 * @param check.operation Operation name recorded on thrown errors
	 * @param check.logger Logger for the truncation warning
	 * @param check.metadata Fields merged into failure metadata
	 *
	 * @returns The completion, its non-empty text content, usage and log context
	 *
	 * @throws {ApplicationError} With `llmOutputFailure: "truncated"` when the reply hit the token limit
	 * @throws {ApplicationError} With {@link ErrorCode.TranslationFailed} on a provider error finish reason
	 * @throws {ApplicationError} With {@link ErrorCode.NoContent} when the reply has no content
	 */
	private async requestCompletion(
		params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		check: { operation: string; logger: Logger; metadata: Record<string, unknown> },
	) {
		const completion = await this.createChatCompletion(params);
		const completionContext = this.buildCompletionLogContext(completion);
		const metadata = { model: this.model, ...check.metadata, ...completionContext };

		if (completionContext.finishReason === "length") {
			const truncationMetadata = { ...metadata, llmOutputFailure: LLM_OUTPUT_FAILURES.truncated };

			check.logger.warn(truncationMetadata, "LLM response truncated at max completion tokens");

			throw new ApplicationError(
				"Language model response ended at max completion tokens (truncated output)",
				ErrorCode.TranslationFailed,
				check.operation,
				truncationMetadata,
			);
		}

		rejectProviderFinishReasonErrors(completionContext.finishReason, check.operation, metadata);

		const content = completion.choices[0]?.message.content;

		if (!content) {
			throw new ApplicationError(
				"No content returned from language model",
				ErrorCode.NoContent,
				check.operation,
				metadata,
			);
		}

		return {
			completion,
			content,
			usage: extractTranslationLlmUsageFromCompletion(completion.usage),
			completionContext,
		};
	}

	/**
	 * Prepares parameters for LLM chat completion API call.
	 *
	 * @param file Translation file instance
	 * @param userMessageContent User message sent to the model
	 * @param chunkProgress Optional slice position when translating a chunked body
	 * @param systemPromptKind Which system prompt to build
	 * @param responseFormat Optional structured output format
	 *
	 * @returns Chat completion parameters object
	 */
	public getLLMCompletionParams(
		file: TranslationFile,
		userMessageContent: string,
		chunkProgress?: ChunkTranslationProgress,
		systemPromptKind: TranslationSystemPromptKind = "markdownDocument",
		responseFormat?: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming["response_format"],
	): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
			model: this.model,
			temperature: LLM_TEMPERATURE,
			max_completion_tokens: this.getCompletionTokenCap(),
			messages: [
				{
					role: "system",
					content: this.promptBuilder.buildSystemPrompt(
						{
							file,
							userMessageContent,
							chunkProgress,
							translationGuidelines: this.getTranslationGuidelines(),
						},
						systemPromptKind,
					),
				},
				{ role: "user", content: userMessageContent },
			],
		};

		if (responseFormat) {
			params.response_format = responseFormat;
		}

		// eslint-disable-next-line @typescript-eslint/no-deprecated -- OpenRouter run attribution
		params.user = buildOpenRouterRunUserId();

		return params;
	}

	/**
	 * Sends content to the language model for translation.
	 *
	 * @param file Translation file instance
	 * @param content Content to translate (defaults to `file.content`)
	 * @param chunkProgress When set, notes this body is slice `index` of `total`
	 * @param systemPromptKind Which system prompt to use
	 * @param responseFormat Optional structured output format
	 *
	 * @returns Resolves to the translated content
	 *
	 * @throws {ApplicationError} When the model returns empty or truncated content
	 */
	public async callLanguageModel(
		file: TranslationFile,
		content?: string,
		chunkProgress?: ChunkTranslationProgress,
		systemPromptKind: TranslationSystemPromptKind = "markdownDocument",
		responseFormat?: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming["response_format"],
	) {
		file.documentSourceLanguage ??= await this.resolveDocumentSourceLanguage(file.content);

		const contentToTranslate = content ?? file.content;
		const operation = `${TranslationLlmClient.name}.${this.callLanguageModel.name}`;

		return this.executeQueuedLlmCall({
			logger: file.logger,
			contentLength: contentToTranslate.length,
			attemptLabel: "LLM call",
			runAttempt: async () => {
				const attemptStartTime = Date.now();
				const estimatedInputTokens = this.estimateInputTokens(contentToTranslate);

				file.logger.debug(
					{
						contentLength: contentToTranslate.length,
						estimatedInputTokens,
						model: this.model,
						systemPromptKind,
					},
					"Calling LLM API",
				);

				const {
					content: translatedContent,
					usage,
					completionContext,
				} = await this.requestCompletion(
					this.getLLMCompletionParams(
						file,
						contentToTranslate,
						chunkProgress,
						systemPromptKind,
						responseFormat,
					),
					{
						operation,
						logger: file.logger,
						metadata: { contentLength: contentToTranslate.length },
					},
				);

				file.logger.debug(
					{
						completionId: completionContext.completionId,
						model: this.model,
						durationMs: Date.now() - attemptStartTime,
						finishReason: completionContext.finishReason,
						inputTokens: usage?.promptTokens,
						outputTokens: usage?.completionTokens,
						totalTokens: usage?.totalTokens,
						costUsd: usage?.costUsd,
						translatedLength: translatedContent.length,
					},
					"LLM API call successful",
				);

				return { content: translatedContent, usage };
			},
		});
	}

	/**
	 * Translates YAML frontmatter string fields in one structured LLM completion.
	 *
	 * @param file Logical document being translated
	 * @param batchItems Field keys and source strings to translate
	 *
	 * @returns Parsed envelope matching {@link frontmatterBatchTranslationEnvelopeSchema}
	 *
	 * @throws {ApplicationError} When the model returns empty, truncated, or invalid JSON
	 */
	public async callLanguageModelFrontmatterBatch(
		file: TranslationFile,
		batchItems: readonly { fieldKey: FrontmatterBatchFieldKey; source: string }[],
	) {
		file.documentSourceLanguage ??= await this.resolveDocumentSourceLanguage(file.content);

		const requestPayload = frontmatterBatchRequestEnvelopeSchema.parse({ items: batchItems });
		const userMessage = JSON.stringify(requestPayload);
		const contentLengthForLog = userMessage.length;
		const operation = `${TranslationLlmClient.name}.${this.callLanguageModelFrontmatterBatch.name}`;

		return this.executeQueuedLlmCall({
			logger: file.logger,
			contentLength: contentLengthForLog,
			attemptLabel: "LLM frontmatter batch",
			runAttempt: async () => {
				const attemptStartTime = Date.now();
				const estimatedInputTokens = this.estimateInputTokens(userMessage);

				file.logger.debug(
					{
						contentLength: contentLengthForLog,
						estimatedInputTokens,
						model: this.model,
						systemPromptKind: "frontmatterBatch",
					},
					"Calling LLM API for batched frontmatter metadata",
				);

				const {
					content: rawJson,
					usage,
					completionContext,
				} = await this.requestCompletion(
					this.getLLMCompletionParams(
						file,
						userMessage,
						undefined,
						"frontmatterBatch",
						FRONTMATTER_BATCH_RESPONSE_FORMAT,
					),
					{ operation, logger: file.logger, metadata: { contentLength: contentLengthForLog } },
				);

				let parsedEnvelope: ReturnType<typeof frontmatterBatchTranslationEnvelopeSchema.safeParse>;

				try {
					parsedEnvelope = frontmatterBatchTranslationEnvelopeSchema.safeParse(JSON.parse(rawJson));
				} catch (error) {
					if (error instanceof SyntaxError) {
						throw new ApplicationError(
							"Frontmatter batch response was not valid JSON",
							ErrorCode.TranslationFailed,
							operation,
							{ model: this.model, parseError: error.message },
						);
					}

					throw error;
				}

				if (!parsedEnvelope.success) {
					throw new ApplicationError(
						"Frontmatter batch response failed schema validation",
						ErrorCode.TranslationFailed,
						operation,
						{
							model: this.model,
							issues: parsedEnvelope.error.issues,
						},
					);
				}

				const requestedKeys = new Set(batchItems.map((item) => item.fieldKey));
				const responseKeys = new Set(parsedEnvelope.data.items.map((item) => item.fieldKey));

				if (
					requestedKeys.size !== responseKeys.size ||
					[...requestedKeys].some((k) => !responseKeys.has(k))
				) {
					throw new ApplicationError(
						"Frontmatter batch response keys do not match requested fields",
						ErrorCode.TranslationFailed,
						operation,
						{
							requested: [...requestedKeys],
							received: [...responseKeys],
						},
					);
				}

				file.logger.debug(
					{
						completionId: completionContext.completionId,
						model: this.model,
						durationMs: Date.now() - attemptStartTime,
						finishReason: completionContext.finishReason,
						inputTokens: usage?.promptTokens,
						outputTokens: usage?.completionTokens,
						totalTokens: usage?.totalTokens,
						costUsd: usage?.costUsd,
						fieldCount: parsedEnvelope.data.items.length,
					},
					"LLM frontmatter batch call successful",
				);

				return { envelope: parsedEnvelope.data, usage };
			},
		});
	}

	/**
	 * Sends one segment batch request to the model and parses its structured response.
	 *
	 * Retries transport errors. Unusable output (truncation, invalid JSON, schema failure) is not
	 * retried: it throws at once with an `llmOutputFailure` kind so `SegmentBatchTranslator`
	 * can split the batch instead. Ids are not checked here; the caller reconciles them.
	 *
	 * @param file Logical document being translated
	 * @param batchItems Segment ids and source strings exactly as they should be sent
	 *
	 * @returns Parsed envelope, usage snapshot, and completion fields for failure logs
	 *
	 * @throws {ApplicationError} When the model returns empty, truncated, or invalid JSON
	 *
	 * @example
	 * ```typescript
	 * const { envelope, usage } = await client.callLanguageModelSegmentBatch(file, [
	 *   { segmentId: "s0", source: "Hello world" },
	 * ]);
	 * ```
	 */
	public async callLanguageModelSegmentBatch(
		file: TranslationFile,
		batchItems: readonly SegmentBatchRequestItem[],
	) {
		file.documentSourceLanguage ??= await this.resolveDocumentSourceLanguage(file.content);

		const userMessage = JSON.stringify(
			segmentBatchRequestEnvelopeSchema.parse({ items: batchItems }),
		);

		return this.executeQueuedLlmCall({
			logger: file.logger,
			contentLength: userMessage.length,
			attemptLabel: "LLM segment batch",
			runAttempt: () => this.performSingleSegmentBatchLlmCall(file, batchItems, userMessage),
		});
	}

	/**
	 * Performs one segment-batch LLM completion and parses structured JSON output.
	 *
	 * @param file Logical document being translated
	 * @param batchItems Segment batch items for this provider call
	 * @param userMessage Serialized request envelope
	 *
	 * @returns Parsed response envelope, usage snapshot, and completion log context
	 */
	private async performSingleSegmentBatchLlmCall(
		file: TranslationFile,
		batchItems: readonly SegmentBatchRequestItem[],
		userMessage: string,
	) {
		const attemptStartTime = Date.now();
		const operation = `${TranslationLlmClient.name}.${this.callLanguageModelSegmentBatch.name}`;

		file.logger.debug(
			{
				contentLength: userMessage.length,
				estimatedInputTokens: this.estimateInputTokens(userMessage),
				model: this.model,
				systemPromptKind: "segmentBatch",
				segmentCount: batchItems.length,
			},
			"Calling LLM API for batched prose segments",
		);

		const {
			content: rawJson,
			usage,
			completionContext,
		} = await this.requestCompletion(
			this.getLLMCompletionParams(
				file,
				userMessage,
				undefined,
				"segmentBatch",
				SEGMENT_BATCH_RESPONSE_FORMAT,
			),
			{
				operation,
				logger: file.logger,
				metadata: { contentLength: userMessage.length, segmentCount: batchItems.length },
			},
		);

		let parsedEnvelope: ReturnType<typeof segmentBatchTranslationEnvelopeSchema.safeParse>;

		try {
			parsedEnvelope = segmentBatchTranslationEnvelopeSchema.safeParse(JSON.parse(rawJson));
		} catch (error) {
			if (error instanceof SyntaxError) {
				const invalidJsonMetadata = {
					model: this.model,
					segmentCount: batchItems.length,
					parseError: error.message,
					rawJsonLength: rawJson.length,
					llmOutputFailure: LLM_OUTPUT_FAILURES.structuredOutput,
					...completionContext,
				};

				file.logger.warn(invalidJsonMetadata, "Segment batch response was not valid JSON");

				throw new ApplicationError(
					"Segment batch response was not valid JSON",
					ErrorCode.TranslationFailed,
					operation,
					invalidJsonMetadata,
				);
			}

			throw error;
		}

		if (!parsedEnvelope.success) {
			const schemaFailureMetadata = {
				model: this.model,
				segmentCount: batchItems.length,
				issues: parsedEnvelope.error.issues,
				llmOutputFailure: LLM_OUTPUT_FAILURES.structuredOutput,
				...completionContext,
			};

			file.logger.warn(schemaFailureMetadata, "Segment batch response failed schema validation");

			throw new ApplicationError(
				"Segment batch response failed schema validation",
				ErrorCode.TranslationFailed,
				operation,
				schemaFailureMetadata,
			);
		}

		file.logger.debug(
			{
				completionId: completionContext.completionId,
				model: this.model,
				durationMs: Date.now() - attemptStartTime,
				finishReason: completionContext.finishReason,
				inputTokens: usage?.promptTokens,
				outputTokens: usage?.completionTokens,
				totalTokens: usage?.totalTokens,
				costUsd: usage?.costUsd,
				segmentCount: batchItems.length,
			},
			"LLM segment batch sub-call successful",
		);

		return {
			envelope: parsedEnvelope.data,
			usage,
			completionContext,
		};
	}

	/**
	 * Aborts `p-retry` when the model output is unusable.
	 *
	 * Truncation and malformed or schema-invalid JSON are not fixed by repeating the same
	 * payload: segment batches split instead, and full-body chunks re-chunk with a smaller budget.
	 *
	 * @param error Caught rejection from a segment batch attempt
	 *
	 * @throws {AbortError} When {@link getLlmOutputFailure} finds a failure kind
	 */
	private abortRetryOnLlmOutputFailure(error: unknown): void {
		if (getLlmOutputFailure(error) === undefined) {
			return;
		}

		throw new AbortError(error as Error);
	}

	/**
	 * Runs one queued LLM operation with `p-retry`, rate-limit-aware backoff, and shared API error handling.
	 *
	 * @param params Queued LLM call options
	 * @param params.logger Logger for retry and non-retryable API error messages
	 * @param params.contentLength Content length included in retry logs
	 * @param params.attemptLabel Short label for retry log messages
	 * @param params.runAttempt Per-attempt logic (API call, validation, success logging)
	 *
	 * @returns Resolves to the value returned by `runAttempt`
	 */
	private executeQueuedLlmCall<T>(params: {
		logger: Logger;
		contentLength: number;
		attemptLabel: string;
		runAttempt: () => Promise<T>;
	}) {
		const { logger, contentLength, attemptLabel, runAttempt } = params;

		return this.queue.add(async () => {
			const callStartTime = Date.now();

			return pRetry(
				async () => {
					try {
						return await runAttempt();
					} catch (error) {
						this.rethrowNonRetryableApiError(error, logger);
						this.abortRetryOnLlmOutputFailure(error);
						throw error;
					}
				},
				{
					...this.retryConfig,
					onFailedAttempt: this.createRateLimitAwareRetryHandler(
						logger,
						callStartTime,
						contentLength,
						attemptLabel,
					),
				},
			);
		});
	}

	/**
	 * Maps auth, bad-request, exhausted-credit, and OpenRouter quota errors to non-retrying `AbortError`.
	 *
	 * @param error Caught error from an LLM attempt
	 * @param logger Logger for quota messages
	 */
	private rethrowNonRetryableApiError(error: unknown, logger: Logger) {
		if (error instanceof APIError) {
			if (error.status === StatusCodes.UNAUTHORIZED || error.status === StatusCodes.BAD_REQUEST) {
				throw new AbortError(error);
			}

			if (isLlmCreditExhaustedError(error)) {
				logger.error(
					{ model: this.model, status: error.status, message: error.message },
					"LLM credit or API key limit exhausted; add credits or raise the key limit",
				);
				throw new AbortError(error);
			}

			if (isOpenRouterDailyFreeModelQuotaError(error)) {
				logger.error(
					{
						model: this.model,
						message: error.message,
					},
					"OpenRouter free-models-per-day limit reached; add credits, drop :free, or wait for the daily reset",
				);
				throw new AbortError(error);
			}
		}
	}

	/**
	 * Extracts token and finish-reason fields from a completion for success and failure logs.
	 *
	 * @param completion Chat completion returned by the provider
	 *
	 * @returns Structured fields for warn/debug logging
	 */
	private buildCompletionLogContext(completion: OpenAI.Chat.Completions.ChatCompletion) {
		return {
			completionId: completion.id,
			finishReason: (completion.choices[0]?.finish_reason ?? null) as ProviderFinishReason | null,
			promptTokens: completion.usage?.prompt_tokens,
			completionTokens: completion.usage?.completion_tokens,
			totalTokens: completion.usage?.total_tokens,
		};
	}

	/**
	 * Unwraps an {@link ApplicationError} from a `p-retry` rejection when present.
	 *
	 * @param error Rejection passed to `onFailedAttempt`
	 *
	 * @returns Application error to merge into retry logs, or `undefined`
	 */
	private extractApplicationErrorFromRetryFailure(error: unknown) {
		if (error instanceof ApplicationError) {
			return error;
		}

		if (error instanceof AbortError && error.originalError instanceof ApplicationError) {
			return error.originalError;
		}

		return undefined;
	}

	/**
	 * Builds `p-retry` `onFailedAttempt` that waits for rate-limit reset windows when present.
	 *
	 * @param logger Logger for retry messages
	 * @param callStartTime Timestamp when the queued call started
	 * @param contentLength Content length included in retry logs
	 * @param attemptLabel Short label for log messages
	 *
	 * @returns `p-retry` `onFailedAttempt` callback that honors rate-limit reset headers
	 */
	private createRateLimitAwareRetryHandler(
		logger: Logger,
		callStartTime: number,
		contentLength: number,
		attemptLabel: string,
	) {
		return async ({
			attemptNumber: attempt,
			error,
			retriesLeft,
		}: {
			attemptNumber: number;
			error: Error;
			retriesLeft: number;
		}) => {
			const applicationError = this.extractApplicationErrorFromRetryFailure(error);

			logger.warn(
				{
					attempt,
					retriesLeft,
					error: error instanceof Error ? error.message : String(error),
					totalElapsedMs: Date.now() - callStartTime,
					contentLength,
					...(applicationError?.metadata ? { failureMetadata: applicationError.metadata } : {}),
				},
				`${attemptLabel} attempt ${attempt} failed, ${retriesLeft} retries remaining`,
			);

			const resetWaitMs = getRateLimitResetWaitMs(error);
			if (resetWaitMs > 0) {
				logger.info({ resetWaitMs }, "Waiting for LLM rate limit window before retry");
				await new Promise<void>((resolve) => setTimeout(resolve, resetWaitMs));
			}
		};
	}
}
