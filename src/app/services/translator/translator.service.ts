import OpenAI from "openai";
import { isMap, parseDocument } from "yaml";

import type PQueue from "p-queue";
import type { Options as RetryOptions } from "p-retry";

import type { LanguageDetectorService } from "@/app/services/language-detector/";
import type { LocaleService } from "@/app/services/locale/";
import type {
	OpenRouterModelLimits,
	OpenRouterModelLimitsService,
} from "@/app/services/openrouter/";

import type { BodyTranslationResult, TranslationPath } from "./body-translation.types";
import type { TranslationLlmUsageTotals } from "./llm/translation-llm.usage";
import type { FrontmatterBatchFieldKey } from "./translator-frontmatter-batch.schema";
import type { ReviewerValidationNotice } from "./validation/validation.types";

import { resolveMdnLocaleSlug } from "@/app/constants/mdn-locale.constants";
import { resolveLocaleMechanicalRepairs } from "@/app/locales/repairs/registry";
import {
	baseLogger,
	env,
	maskLargeVerbatimFencedCodeBlocks,
	restoreMaskedVerbatimFences,
} from "@/app/utils/";
import { ApplicationError, ErrorCode } from "@/shared/errors/";

import { ChunksManager } from "./chunking";
import { SYSTEM_PROMPT_TOKEN_RESERVE } from "./chunking/chunking.constants";
import { LegacyBodyTranslationService } from "./legacy";
import { LlmUsageMeter } from "./llm-usage-meter";
import { SegmentBatchTranslator } from "./llm/segment-batch.translator";
import { SegmentBodyTranslator } from "./llm/segment-body.translator";
import { TranslationLlmClient } from "./llm/translation-llm.client";
import { TranslationPromptBuilder } from "./llm/translation-prompt.builder";
import { stripSpuriousOuterMarkdownFencesWhenSourceHadNoFences } from "./markdown/artifacts";
import {
	buildFrontmatterBlock,
	extractFrontmatterParts,
	mergePreservedYamlFrontmatter,
	splitLeadingYamlFrontmatter,
} from "./markdown/frontmatter";
import { extractTranslatableBodySegments, reinsertSegments } from "./markdown/segments";
import {
	applyMechanicalTranslationRepairs,
	cleanupFullBodyTranslation,
	cleanupTranslatedContent,
} from "./postprocess/translation-output-cleanup";
import { TranslationFile } from "./translation-file";
import { getSegmentFailureRecovery } from "./translator-error.helpers";
import { PostTranslationValidationService } from "./validation/post-translation-validation.service";
import { TranslationLanguageCheck } from "./validation/translation-language-check";
import { partitionPostTranslationValidationIssues } from "./validation/validation-outcome.util";

export * from "./translation-file";
export * from "./llm/translation-system-prompt.types";
export * from "./validation/validation.types";
export * from "./llm/translation-llm.usage";
export * from "./body-translation.types";

/** Result from translating a file */
export interface TranslationResult {
	/** The translated content */
	content: string;

	/** Advisory post-translation guard hints for maintainers (empty if clean) */
	reviewerNotices: readonly ReviewerValidationNotice[];

	/** Aggregated LLM token and cost usage for this file */
	llmUsage: TranslationLlmUsageTotals;

	/** Body translation strategy used for this file */
	translationPath: TranslationPath;
}

/** Dependency injection interface for {@link TranslatorService} */
export interface TranslatorServiceDependencies {
	/** OpenAI client instance for LLM API calls */
	openai: OpenAI;

	/** LLM model identifier for chat completions */
	model: string;

	/** Fallback model ids sent as OpenRouter's `models` list after `model` */
	fallbackModels?: readonly string[];

	/** Rate limiting queue for LLM API calls */
	queue: PQueue;

	/** Locale strings and PR templates for the target language */
	localeService: LocaleService;

	/** CLD-backed language detector */
	languageDetectorService: LanguageDetectorService;

	/** Retry configuration for LLM API calls */
	retryConfig: RetryOptions;

	/** OpenRouter model catalog limits (hosted API only) */
	openRouterModelLimitsService: OpenRouterModelLimitsService;

	/** Optional LLM transport client (defaults to {@link TranslationLlmClient}) */
	llmClient?: TranslationLlmClient;

	/** Optional legacy full-body translation service (defaults to {@link LegacyBodyTranslationService}) */
	legacyBodyTranslation?: LegacyBodyTranslationService;
}

/**
 * Core service for translating content using {@link OpenAI}.
 *
 * @example
 * ```typescript
 * const translator = new TranslatorService(dependencies);
 * const result = await translator.translateContent(file);
 *
 * console.log(result.content); // Translated content
 * ```
 */
export class TranslatorService {
	private readonly logger = baseLogger.child({ component: TranslatorService.name });

	/** OpenAI client instance for LLM API calls */
	private readonly openai: OpenAI;

	/** LLM model identifier for chat completions */
	private readonly model: string;

	/** Fallback model ids OpenRouter tries after {@link model} */
	private readonly fallbackModels: readonly string[];

	/** Rate limiting queue for LLM API calls */
	private readonly queue: PQueue;

	/** Retry configuration for LLM API calls */
	private readonly retryConfig: RetryOptions;

	public readonly services: {
		/** Locale service for language-specific rules */
		locale: LocaleService;

		/** Language detector for content analysis */
		languageDetector: LanguageDetectorService;
	};

	/** Translation guidelines for consistent term translations */
	public translationGuidelines: string | null = null;

	public readonly managers: {
		/** Single owner of chunk and completion token limits; updated in place, never replaced */
		readonly chunks: ChunksManager;
		validation: PostTranslationValidationService;
		languageCheck: TranslationLanguageCheck;
	};

	private readonly promptBuilder: TranslationPromptBuilder;

	/** OpenAI chat completion transport with retries and rate limiting */
	private readonly llmClient: TranslationLlmClient;

	/** Segment path for the markdown body: extraction, batches, inline groups and reinsertion */
	private readonly segmentBodyTranslator: SegmentBodyTranslator;

	/** Full-document and chunked markdown body translation fallback */
	private readonly legacyBodyTranslation: LegacyBodyTranslationService;

	/** Resolves OpenRouter `GET /v1/models` limits for chunk and completion caps */
	private readonly openRouterModelLimitsService: OpenRouterModelLimitsService;

	/**
	 * Creates a new TranslatorService instance with injected dependencies.
	 *
	 * @param dependencies Dependency injection container with OpenAI client, rate limiter, and configuration
	 */
	constructor(dependencies: TranslatorServiceDependencies) {
		this.openai = dependencies.openai;
		this.model = dependencies.model;
		this.fallbackModels = dependencies.fallbackModels ?? [];
		this.queue = dependencies.queue;
		this.services = {
			locale: dependencies.localeService,
			languageDetector: dependencies.languageDetectorService,
		};
		this.retryConfig = dependencies.retryConfig;
		this.openRouterModelLimitsService = dependencies.openRouterModelLimitsService;
		this.managers = {
			chunks: new ChunksManager(this.model),
			validation: new PostTranslationValidationService({
				getTranslationGuidelines: () => this.translationGuidelines,
				localeGuards: this.services.locale.definitions.validationGuards,
			}),
			languageCheck: new TranslationLanguageCheck(this.services.languageDetector),
		};
		this.promptBuilder = new TranslationPromptBuilder(
			this.services.languageDetector,
			this.services.locale,
		);
		this.llmClient =
			dependencies.llmClient ??
			new TranslationLlmClient({
				openai: this.openai,
				model: this.model,
				fallbackModels: this.fallbackModels,
				queue: this.queue,
				retryConfig: this.retryConfig,
				promptBuilder: this.promptBuilder,
				estimateInputTokens: (content) => this.managers.chunks.estimateTokenCount(content),
				getCompletionTokenCap: () => this.managers.chunks.getCompletionTokenCap(),
				resolveDocumentSourceLanguage: (fullMarkdown) =>
					this.resolveDocumentSourceLanguage(fullMarkdown),
				getTranslationGuidelines: () => this.translationGuidelines,
			});
		this.segmentBodyTranslator = new SegmentBodyTranslator({
			batchTranslator: new SegmentBatchTranslator(this.llmClient),
			chunks: this.managers.chunks,
		});
		this.legacyBodyTranslation =
			dependencies.legacyBodyTranslation ??
			new LegacyBodyTranslationService({
				chunksManager: this.managers.chunks,
				llmClient: this.llmClient,
			});
	}

	/**
	 * Tests LLM API connectivity and authentication, retrying transient failures.
	 *
	 * @throws {ApplicationError} with {@link ErrorCode.InitializationError} If LLM API is not accessible or credentials are invalid
	 *
	 * @example
	 * ```typescript
	 * await TranslatorService.testConnectivity();
	 * console.log("✅ LLM API is healthy");
	 * ```
	 */
	public async testConnectivity(): Promise<void> {
		this.logger.info(
			{ model: this.model, llmApiBaseUrl: env.LLM_API_BASE_URL },
			"Testing LLM API connectivity",
		);

		const response = await this.llmClient.pingLanguageModel(this.logger);

		if (!this.llmClient.isLLMResponseValid(response)) {
			throw new ApplicationError(
				"Invalid LLM API response",
				ErrorCode.InitializationError,
				`${TranslatorService.name}.${this.testConnectivity.name}`,
				{ response },
			);
		}

		this.logger.info(
			{
				model: this.model,
				response: {
					id: response.id,
					usage: response.usage,
					message: response.choices[0]?.message,
				},
			},
			"LLM API connectivity test successful",
		);

		await this.maybeApplyOpenRouterModelLimits();
	}

	/**
	 * When enabled and the base URL is hosted OpenRouter, loads `GET /v1/models` limits for {@link env.LLM_MODEL} and every fallback model, keeping the smallest
	 * to widen per-chunk input budgets and align `max_completion_tokens` with `top_provider.max_completion_tokens`.
	 */
	private async maybeApplyOpenRouterModelLimits() {
		if (!env.LLM_API_BASE_URL.includes("openrouter")) {
			return;
		}

		if (!this.openRouterModelLimitsService.isHostedOpenRouterBaseUrl(env.LLM_API_BASE_URL)) {
			this.logger.debug(
				{ baseUrl: env.LLM_API_BASE_URL },
				"Skipping OpenRouter model metadata: base URL is not hosted OpenRouter",
			);

			return;
		}

		if (!env.LLM_API_KEY) {
			this.logger.debug("Skipping OpenRouter model metadata: LLM_API_KEY is not set");

			return;
		}

		const limits: OpenRouterModelLimits | null =
			await this.openRouterModelLimitsService.fetchSmallestLimitsForModels(
				env.LLM_API_BASE_URL,
				env.LLM_API_KEY,
				[this.model, ...this.fallbackModels],
			);

		if (!limits) {
			return;
		}

		const completionCap = Math.min(env.MAX_TOKENS, limits.maxCompletionTokens ?? env.MAX_TOKENS);
		const grossChunkInputTokens = Math.floor(
			limits.contextLength - SYSTEM_PROMPT_TOKEN_RESERVE - completionCap,
		);

		if (grossChunkInputTokens < 256) {
			this.managers.chunks.applyModelLimits({ maxCompletionTokensPerResponse: completionCap });
			this.logger.warn(
				{
					model: this.model,
					contextLength: limits.contextLength,
					completionCap,
					grossChunkInputTokens,
				},
				"OpenRouter context window too small for safe chunking; keeping default chunk size",
			);

			return;
		}

		this.managers.chunks.applyModelLimits({
			maxCompletionTokensPerResponse: completionCap,
			maxGrossChunkInputTokens: grossChunkInputTokens,
		});

		this.logger.info(
			{
				model: this.model,
				contextLength: limits.contextLength,
				maxCompletionTokens: limits.maxCompletionTokens,
				grossChunkInputTokens,
				completionCap,
			},
			"Applied OpenRouter model limits for chunking",
		);
	}

	/**
	 * Resolves the document source language once on full markdown before chunking or body-only extraction.
	 *
	 * Uses the same string passed into the frontmatter split (after verbatim masking when enabled), so CLD sees the whole file the workflow will translate.
	 *
	 * @param fullMarkdown Full markdown for this translation pass
	 *
	 * @returns Detected React source code, or `en` when the input is too short for CLD or detection is inconclusive
	 */
	private async resolveDocumentSourceLanguage(fullMarkdown: string) {
		return (await this.services.languageDetector.detectPrimaryLanguage(fullMarkdown)) ?? "en";
	}

	/**
	 * Main translation method that processes files and manages the translation workflow.
	 *
	 * Automatically handles large files through intelligent chunking while preserving
	 * markdown structure and code blocks. Uses token estimation to determine if
	 * content needs to be split into manageable pieces. Includes post-translation
	 * validation to ensure content integrity.
	 *
	 * ### Workflow
	 *
	 * 1. Validates input content
	 * 2. Resolves source language once on full-file markdown (after any verbatim masking used for legacy fallback)
	 * 3. Translates the body via AST segments on the unmasked body, or via masked full-body/chunked fallback when segment extraction is unsafe
	 * 4. Optionally replaces very large fenced code blocks with placeholders only on the legacy fallback path when `MASK_VERBATIM_LARGE_FENCES` is enabled
	 * 5. Restores verbatim fences when masking was applied on the legacy path
	 * 6. Validates translation completeness
	 * 7. Cleans up and returns translated content
	 *
	 * @param file File containing content to translate
	 *
	 * @returns Translated content, advisory reviewer notices, LLM usage totals, and the translation path used
	 *
	 * @throws {ApplicationError} with {@link ErrorCode.NoContent} if file's content is empty
	 *
	 * @example
	 * ```typescript
	 * const file = new TranslationFile(
	 *   '# Hello\n\nWelcome to React!',
	 *   'hello.md',
	 *   'docs/hello.md',
	 *   'abc123'
	 * );
	 * const result = await translator.translateContent(file);
	 * console.log(result.content); // '# Olá\n\nBem-vindo ao React!'
	 * ```
	 */
	public async translateContent(file: TranslationFile): Promise<TranslationResult> {
		file.logger.info({ file: file.getLogContext() }, "Translating content for file");

		if (!file.content.length) {
			file.logger.error({ fileContent: file.content.length }, "File content is empty");

			throw new ApplicationError(
				`File content is empty: ${file.filename}`,
				ErrorCode.NoContent,
				`${TranslatorService.name}.${this.translateContent.name}`,
				{ filename: file.filename, path: file.path },
			);
		}

		const translationStartTime = Date.now();
		const usageMeter = new LlmUsageMeter();

		const verbatimMask =
			env.MASK_VERBATIM_LARGE_FENCES ?
				maskLargeVerbatimFencedCodeBlocks(file.content, {
					estimateTokens: (markdown) => this.managers.chunks.estimateTokenCount(markdown),
					minTokens: env.MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS,
				})
			:	null;

		const translationInput =
			verbatimMask && verbatimMask.replacements.length > 0 ?
				verbatimMask.maskedMarkdown
			:	file.content;

		file.documentSourceLanguage = await this.resolveDocumentSourceLanguage(translationInput);

		const leadingFrontmatterSplit = splitLeadingYamlFrontmatter(translationInput);
		const hasBodyAfterLeadingYaml = leadingFrontmatterSplit.rest.length > 0;
		const preservedYamlBlock = hasBodyAfterLeadingYaml ? leadingFrontmatterSplit.block : "";
		const translationPayload =
			hasBodyAfterLeadingYaml ? leadingFrontmatterSplit.rest : translationInput;

		if (preservedYamlBlock) {
			file.logger.debug(
				{
					preservedYamlLength: preservedYamlBlock.length,
					bodyLength: translationPayload.length,
				},
				"Leading YAML frontmatter held back from LLM; will merge back after translation",
			);
		}

		const legacyBodyWorkFile = new TranslationFile(
			translationPayload,
			file.filename,
			file.path,
			file.sha,
			file.logger,
			file.documentSourceLanguage,
		);

		const unmaskedBodySplit = splitLeadingYamlFrontmatter(file.content);
		const unmaskedBodyPayload =
			unmaskedBodySplit.rest.length > 0 ? unmaskedBodySplit.rest : file.content;

		const segmentBodyWorkFile = new TranslationFile(
			unmaskedBodyPayload,
			file.filename,
			file.path,
			file.sha,
			file.logger,
			file.documentSourceLanguage,
		);

		const fileBodySplit = splitLeadingYamlFrontmatter(file.content);
		const sourceBodyForArtifacts =
			fileBodySplit.rest.length > 0 ? fileBodySplit.rest : file.content;

		const bodyResult = await this.translateMarkdownBody(
			segmentBodyWorkFile,
			legacyBodyWorkFile,
			usageMeter,
		);
		let translatedContent = bodyResult.text;

		if (verbatimMask && verbatimMask.replacements.length > 0) {
			translatedContent = restoreMaskedVerbatimFences(translatedContent, verbatimMask.replacements);
		}

		translatedContent = stripSpuriousOuterMarkdownFencesWhenSourceHadNoFences(
			sourceBodyForArtifacts,
			translatedContent,
			file.logger,
		);

		if (preservedYamlBlock) {
			const frontmatterParts = extractFrontmatterParts(preservedYamlBlock);
			const mergedBlock =
				frontmatterParts ?
					buildFrontmatterBlock(
						frontmatterParts.bom,
						await this.translateFrontmatterStringFields(frontmatterParts.inner, file, usageMeter),
					)
				:	preservedYamlBlock;

			translatedContent = mergePreservedYamlFrontmatter(
				mergedBlock,
				translatedContent,
				translationPayload,
			);
		}

		translatedContent = applyMechanicalTranslationRepairs(translatedContent, {
			mdnLocaleSlug: resolveMdnLocaleSlug(this.services.locale.languageCode),
			localeRepairs: resolveLocaleMechanicalRepairs(this.services.locale.languageCode),
		});

		const validationIssues = this.managers.validation.collectPostTranslationValidationIssues(
			file,
			translatedContent,
		);
		const { blocking, advisory: reviewerNotices } =
			partitionPostTranslationValidationIssues(validationIssues);

		file.logger.debug(
			{
				blockingGuardIds: blocking.map((issue) => issue.guardId),
				advisoryGuardIds: reviewerNotices.map((notice) => notice.guardId),
				validationIssues,
			},
			"Post-translation validation partitioned",
		);

		if (blocking.length > 0) {
			throw this.managers.validation.createValidationFailedError(
				file,
				translatedContent,
				validationIssues,
			);
		}

		const translationDuration = Date.now() - translationStartTime;

		this.managers.validation.recordSoftValidationWarnings(file, translatedContent);

		const advisoryGuardCount = reviewerNotices.length;

		if (advisoryGuardCount > 0) {
			file.logger.warn(
				{ guardIds: reviewerNotices.map((notice) => notice.guardId) },
				"Translation completed with advisory validation notices",
			);
			file.logger.debug(
				{ reviewerNotices: reviewerNotices },
				"Advisory validation hints for maintainers",
			);
		}

		file.logger.info(
			{
				filename: file.filename,
				originalLength: file.content.length,
				translatedLength: translatedContent.length,
				durationMs: translationDuration,
				sizeRatio: (translatedContent.length / file.content.length).toFixed(2),
				advisoryGuardCount,
				translationPath: bodyResult.path,
				llmUsage: usageMeter.totals,
			},
			"Translation completed successfully",
		);

		return {
			content: cleanupTranslatedContent(translatedContent, file),
			reviewerNotices,
			llmUsage: usageMeter.totals,
			translationPath: bodyResult.path,
		};
	}

	/**
	 * Translates the `description` string field of a YAML frontmatter document when present; other keys are left unchanged.
	 *
	 * @param innerYaml The inner YAML of the frontmatter document
	 * @param file The file instance for logger context
	 * @param usageMeter Accumulator for LLM usage across the active file
	 *
	 * @returns The translated YAML frontmatter document
	 */
	private async translateFrontmatterStringFields(
		innerYaml: string,
		file: TranslationFile,
		usageMeter: LlmUsageMeter,
	) {
		let doc;

		try {
			doc = parseDocument(innerYaml);
		} catch (error) {
			file.logger.warn({ error }, "YAML frontmatter parse failed; keeping original metadata");
			return innerYaml;
		}

		if (doc.errors.length > 0) {
			file.logger.warn(
				{ messages: doc.errors.map((error) => error.message) },
				"YAML frontmatter document has errors; keeping original metadata",
			);
			return innerYaml;
		}

		const root = doc.contents;
		if (!isMap(root)) return innerYaml;

		const batchItems: { fieldKey: FrontmatterBatchFieldKey; source: string }[] = [];

		const descriptionValue = doc.get("description");
		if (typeof descriptionValue === "string") {
			const trimmed = descriptionValue.trim();
			if (trimmed.length > 0) {
				batchItems.push({ fieldKey: "description", source: trimmed });
			}
		}

		if (batchItems.length === 0) {
			return doc.toString({ lineWidth: 0 });
		}

		file.logger.debug(
			{ fields: batchItems.map((item) => item.fieldKey) },
			"Translating YAML frontmatter string fields in one structured LLM call",
		);

		const { envelope, usage } = await this.llmClient.callLanguageModelFrontmatterBatch(
			file,
			batchItems,
		);
		usageMeter.record(usage);
		const translatedByKey = new Map(
			envelope.items.map((item) => [item.fieldKey, item.translated] as const),
		);

		for (const { fieldKey } of batchItems) {
			let translatedScalar = translatedByKey.get(fieldKey);
			if (translatedScalar === undefined) {
				file.logger.warn(
					{ fieldKey },
					"Frontmatter batch response missing a field; keeping original value",
				);
				continue;
			}

			const snippetFile = new TranslationFile(
				translatedScalar,
				`${file.filename}#${fieldKey}`,
				file.path,
				file.sha,
				file.logger,
				file.documentSourceLanguage,
			);

			translatedScalar = cleanupFullBodyTranslation(translatedScalar, snippetFile);

			if (!translatedScalar.length) {
				file.logger.warn(
					{ fieldKey },
					"Frontmatter field translation was empty after cleanup; keeping original value",
				);
				continue;
			}

			doc.set(fieldKey, translatedScalar);
		}

		return doc.toString({ lineWidth: 0 });
	}

	/**
	 * Translates markdown body via AST segment batches with full-body fallback.
	 *
	 * Default path: {@link extractTranslatableBodySegments} on the unmasked body, token-budgeted
	 * segment batches, and {@link reinsertSegments}. Parse warnings or segment batch failures fall
	 * back to {@link LegacyBodyTranslationService.translateMarkdownBodyLegacy} on the legacy work file (verbatim-masked when enabled).
	 *
	 * @param segmentBodyWorkFile Work file whose `content` is the unmasked markdown body (frontmatter already split off)
	 * @param legacyBodyWorkFile Work file whose `content` is the body for full-body fallback (masked when verbatim masking is on)
	 * @param usageMeter Accumulator for LLM usage across the active file
	 *
	 * @returns Translated markdown body before frontmatter merge, with the path that produced it
	 */
	private async translateMarkdownBody(
		segmentBodyWorkFile: TranslationFile,
		legacyBodyWorkFile: TranslationFile,
		usageMeter: LlmUsageMeter,
	): Promise<BodyTranslationResult> {
		try {
			const result = await this.segmentBodyTranslator.translate(segmentBodyWorkFile, usageMeter);

			if (result.path !== "ineligible") return result;

			segmentBodyWorkFile.logger.info(
				{ parseWarnings: result.parseWarnings, path: segmentBodyWorkFile.path },
				"Segment extraction unsafe; falling back to full-body translation",
			);
		} catch (error) {
			if (!getSegmentFailureRecovery(error).legacyFallback) {
				throw error;
			}

			segmentBodyWorkFile.logger.warn(
				{
					path: segmentBodyWorkFile.path,
					error: error instanceof Error ? error.message : String(error),
				},
				"Segment batch translation failed; falling back to full-body translation",
			);
		}

		return this.legacyBodyTranslation.translateMarkdownBodyLegacy(legacyBodyWorkFile, usageMeter);
	}
}
