import type { SetRequired } from "type-fest";

import type { FailOpenReasonId } from "@/app/constants/fail-open.constants";
import type { GitHubService } from "@/app/services/github/github.service";
import type { PatchedRepositoryTreeItem, PullRequestStatus } from "@/app/services/github/types";
import type {
	CacheCheckResult,
	LanguageDetectionResult,
	ProtectedDraft,
	PrFilterResult as PullRequestFilterResult,
} from "@/app/services/runner/types";

import type { RunnerServiceDependencies } from "../runner.types";

import { withRetry } from "@/app/clients/";
import { DEFAULT_RETRY_CONFIG } from "@/app/clients/octokit/octokit.constants";
import { FAIL_OPEN_REASONS } from "@/app/constants/fail-open.constants";
import { TranslationFile } from "@/app/services/translator/";
import {
	baseLogger,
	filterToTranslationTargets,
	getConfiguredTranslationTargetPaths,
	isConfiguredForceRetranslatePath,
} from "@/app/utils/";
import { toSafeErrorLogFields } from "@/shared/errors/error.helpers";

import { TranslationPullRequestValidityManager } from "./translation-pull-request-validity.manager";
import {
	FILE_FETCH_BATCH_SIZE,
	LANGUAGE_CACHE_TTL_MS,
	MIN_CACHE_CONFIDENCE,
} from "./workflow.constants";

/** Per-reason count of files discovery kept in the queue after a check failed open */
export type FailOpenInventory = Record<FailOpenReasonId, number>;

/**
 * Returns a zeroed fail-open counter map for discovery inventory logging.
 *
 * @returns Empty inventory with zero counts for each fail-open reason
 */
function createEmptyFailOpenInventory(): FailOpenInventory {
	return {
		[FAIL_OPEN_REASONS.prValidityEvaluationError]: 0,
		[FAIL_OPEN_REASONS.languageDetectionEmptyContent]: 0,
		[FAIL_OPEN_REASONS.languageDetectionShortContent]: 0,
		[FAIL_OPEN_REASONS.languageDetectionCldUnreliable]: 0,
	};
}

/**
 * Manages file discovery and filtering pipeline for translation workflow.
 *
 * Orchestrates the multi-stage file discovery process including cache checks,
 * PR validation, content fetching, and language detection. Each stage progressively
 * narrows the candidate set to minimize expensive operations.
 */
export class FileDiscoveryManager {
	private readonly logger = baseLogger.child({ component: FileDiscoveryManager.name });

	private readonly translationPullRequestValidity: TranslationPullRequestValidityManager;

	/**
	 * Initializes the file discovery manager with service dependencies.
	 *
	 * @param services Injected service dependencies for GitHub, translation, and caching
	 */
	constructor(private readonly services: RunnerServiceDependencies) {
		this.translationPullRequestValidity = new TranslationPullRequestValidityManager(services);
	}

	/**
	 * Discovers and filters files requiring translation through complete pipeline.
	 *
	 * Executes the full file discovery workflow by coordinating markdown filtering,
	 * cache checks, PR filtering, content fetching, and language detection. Returns
	 * files ready for translation along with metadata about invalid PRs for notification.
	 *
	 * ### Pipeline Stages
	 *
	 * 1. **Markdown filter**: Filters to markdown files in `src/` directory
	 * 2. **Deduplication**: Removes duplicate file paths
	 * 3. **Language cache lookup**: Queries cache to skip known translated files
	 * 4. **PR existence check**: Validates existing PRs to skip files with valid translations
	 * 5. **Content fetching**: Downloads file content in parallel batches from GitHub
	 * 6. **Language detection**: Analyzes content and updates cache with detection results
	 *
	 * @param repositoryTree Complete repository file tree from GitHub
	 *
	 * @returns Files to translate, invalid PRs by file path, paths that already have an open PR,
	 * protected drafts, and per-reason fail-open counts
	 *
	 * @example
	 * ```typescript
	 * const result = await fileDiscovery.discoverFiles(treeItems);
	 * console.log(result.filesToTranslate.length);
	 * // ^? 45 (files requiring translation)
	 * console.log(result.invalidPRsByFile.size);
	 * // ^? 2 (files with conflicted PRs)
	 * ```
	 */
	public async discoverFiles(repositoryTree: PatchedRepositoryTreeItem[]): Promise<{
		filesToTranslate: TranslationFile[];
		invalidPRsByFile: Map<string, { prNumber: number; status: PullRequestStatus }>;
		refreshPaths: Set<string>;
		protectedDrafts: ProtectedDraft[];
		failOpenInventory: FailOpenInventory;
	}> {
		this.logger.debug({ fileCount: repositoryTree.length }, "Starting file discovery pipeline");

		const failOpenInventory = createEmptyFailOpenInventory();
		const targetPaths = getConfiguredTranslationTargetPaths();

		const uniqueFiles = repositoryTree.filter(
			(file, index, self) => index === self.findIndex((compare) => compare.path === file.path),
		);
		const scopedFiles = filterToTranslationTargets(uniqueFiles, targetPaths);

		if (targetPaths.length > 0) {
			this.logger.info(
				{ targetPaths, matchedFiles: scopedFiles.length },
				"Restricting discovery to configured translation file paths",
			);
		}

		this.logger.debug(
			{ before: repositoryTree.length, after: scopedFiles.length },
			"Stage 1/5: Deduplication and target-path filter complete",
		);

		const { candidateFiles, cacheHits, cacheMisses } = this.checkCache(scopedFiles);
		this.logger.debug(
			{ before: scopedFiles.length, after: candidateFiles.length, cacheHits, cacheMisses },
			"Stage 2/5: Cache lookup complete",
		);

		const { filesToFetch, numFilesWithPRs, invalidPRsByFile, refreshPaths, protectedDrafts } =
			await this.filterByPRs(candidateFiles, failOpenInventory);
		this.logger.debug(
			{
				before: candidateFiles.length,
				after: filesToFetch.length,
				skippedByValidPRs: numFilesWithPRs,
				invalidPRs: invalidPRsByFile.size,
			},
			"Stage 3/5: PR filter complete",
		);

		const uncheckedFiles = await this.fetchContent(filesToFetch);
		this.logger.debug(
			{ before: filesToFetch.length, after: uncheckedFiles.length },
			"Stage 4/5: Content fetch complete",
		);

		const { numFilesFiltered, filesToTranslate } = await this.detectAndCacheLanguages(
			uncheckedFiles,
			failOpenInventory,
		);
		this.logger.debug(
			{
				before: uncheckedFiles.length,
				after: filesToTranslate.length,
				detectedAsTranslated: numFilesFiltered,
			},
			"Stage 5/5: Language detection complete",
		);

		const totalFiltered = cacheHits + numFilesFiltered + numFilesWithPRs;
		const failOpenTotal = Object.values(failOpenInventory).reduce((sum, count) => sum + count, 0);

		this.logger.info(
			{
				pipeline: {
					initial: repositoryTree.length,
					afterDedup: scopedFiles.length,
					afterCache: candidateFiles.length,
					afterPRFilter: filesToFetch.length,
					afterContentFetch: uncheckedFiles.length,
					final: filesToTranslate.length,
				},
				filtered: {
					byCache: cacheHits,
					byExistingPRs: numFilesWithPRs,
					byLanguageDetection: numFilesFiltered,
					total: totalFiltered,
				},
				failOpen: {
					total: failOpenTotal,
					byReason: failOpenInventory,
				},
			},
			`Translation pipeline complete: ${filesToTranslate.length} files need translation (${totalFiltered} filtered across stages)`,
		);

		return {
			filesToTranslate,
			invalidPRsByFile,
			refreshPaths,
			protectedDrafts,
			failOpenInventory,
		};
	}

	/**
	 * Builds cache key from filename and content hash.
	 *
	 * Format: `filename:contentHash` ensures uniqueness based on both file
	 * identity and content version.
	 *
	 * @param file File to build cache key for
	 *
	 * @returns Cache key
	 */
	private buildLanguageCacheKey(
		file: SetRequired<PatchedRepositoryTreeItem, "sha"> | TranslationFile,
	): string {
		return `${file.filename}:${file.sha}`;
	}

	/**
	 * Checks language cache to identify files already known to be translated.
	 *
	 * Queries the cache for each file using its path and content hash (SHA).
	 * Files with cached Portuguese detection results above the confidence threshold
	 * are filtered out, avoiding expensive content fetching and re-analysis.
	 *
	 * @param files Repository tree files to check against cache
	 *
	 * @returns Cache statistics and remaining candidate files for further processing
	 *
	 * @example
	 * ```typescript
	 * const result = this.checkCache(repositoryFiles);
	 * console.log(result.cacheHits);
	 * // ^? 135 (out of 192 files)
	 * ```
	 */
	public checkCache(files: PatchedRepositoryTreeItem[]): CacheCheckResult {
		const candidateFiles: typeof files = [];

		const filesToFetchCache = files.filter((file) => !!file.sha) as SetRequired<
			PatchedRepositoryTreeItem,
			"sha"
		>[];

		const cacheKeys = filesToFetchCache.map((file) => this.buildLanguageCacheKey(file));
		const languageCaches = this.services.languageCache.getMany(cacheKeys);

		let cacheHits = 0;
		let cacheMisses = 0;
		const targetLanguage = this.services.languageDetector.languages.target;

		for (const file of files) {
			if (!file.sha) {
				cacheMisses++;
				candidateFiles.push(file);
				continue;
			}

			const cacheKey = this.buildLanguageCacheKey(file);
			const cache = languageCaches.get(cacheKey);

			if (cache?.detectedLanguage === targetLanguage && cache.confidence > MIN_CACHE_CONFIDENCE) {
				if (isConfiguredForceRetranslatePath(file.path)) {
					cacheMisses++;
					candidateFiles.push(file);
					continue;
				}

				cacheHits++;
				continue;
			}

			cacheMisses++;
			candidateFiles.push(file);
		}

		return { candidateFiles, cacheHits, cacheMisses };
	}

	/**
	 * Filters candidate files by validating open translation pull requests per path.
	 *
	 * Skips paths whose `translate/…` branch has an open PR, target-language content on
	 * the fork, and a mergeable sync with base, plus paths whose draft is protected. Out-of-sync PRs are tracked in
	 * `invalidPRsByFile` for conflict messaging when a replacement PR is opened.
	 *
	 * @param candidateFiles Files remaining after cache check that require PR validation
	 * @param failOpenInventory Mutable per-reason counters updated when PR validity evaluation fails open
	 *
	 * @returns Files to fetch, count of skipped files, map of conflicted PRs, paths with an open PR, and protected drafts
	 */
	public async filterByPRs(
		candidateFiles: PatchedRepositoryTreeItem[],
		failOpenInventory: FailOpenInventory = createEmptyFailOpenInventory(),
	): Promise<PullRequestFilterResult> {
		const invalidPRsByFile = new Map<string, { prNumber: number; status: PullRequestStatus }>();
		const refreshPaths = new Set<string>();
		const protectedDrafts: ProtectedDraft[] = [];

		let numFilesWithPRs = 0;
		const filesToFetch: typeof candidateFiles = [];

		for (const file of candidateFiles) {
			try {
				const validity = await withRetry(
					() => this.translationPullRequestValidity.evaluate(file.path),
					`${FileDiscoveryManager.name}.${this.filterByPRs.name}.evaluate`,
					DEFAULT_RETRY_CONFIG,
				);

				if (validity.protectionReason && validity.pullRequest) {
					protectedDrafts.push({
						path: file.path,
						prNumber: validity.pullRequest.number,
						url: validity.pullRequest.html_url,
						reason: validity.protectionReason,
						isRequested: isConfiguredForceRetranslatePath(file.path),
					});
				}

				if (validity.isValid && !isConfiguredForceRetranslatePath(file.path)) {
					numFilesWithPRs++;

					this.logger.debug(
						{
							path: file.path,
							prNumber: validity.pullRequest?.number,
							mergeableState: validity.pullRequestStatus?.mergeableState,
						},
						"Skipping file with valid existing pull request",
					);

					continue;
				}

				if (
					validity.isValid &&
					isConfiguredForceRetranslatePath(file.path) &&
					validity.pullRequest
				) {
					this.logger.debug(
						{
							path: file.path,
							prNumber: validity.pullRequest.number,
							mergeableState: validity.pullRequestStatus?.mergeableState,
						},
						"Force re-translating file with valid existing pull request",
					);
				}

				if (
					validity.invalidReason === "out_of_sync" &&
					validity.pullRequest &&
					validity.pullRequestStatus
				) {
					invalidPRsByFile.set(file.path, {
						prNumber: validity.pullRequest.number,
						status: validity.pullRequestStatus,
					});

					this.logger.debug(
						{
							path: file.path,
							prNumber: validity.pullRequest.number,
							mergeableState: validity.pullRequestStatus.mergeableState,
						},
						"File has out-of-sync translation pull request, will refresh",
					);
				}

				if (validity.pullRequest) {
					refreshPaths.add(file.path);
				}

				filesToFetch.push(file);
			} catch (error) {
				failOpenInventory[FAIL_OPEN_REASONS.prValidityEvaluationError]++;

				this.logger.debug(
					{
						path: file.path,
						failOpenReason: FAIL_OPEN_REASONS.prValidityEvaluationError,
						...toSafeErrorLogFields(error),
					},
					"PR validity fail-open: including file for processing after evaluation error",
				);
				filesToFetch.push(file);
			}
		}

		this.logger.info(
			{
				validPRs: numFilesWithPRs,
				protectedDrafts: protectedDrafts.length,
				invalidPRs: invalidPRsByFile.size,
				toFetch: filesToFetch.length,
			},
			`After PR filter: ${filesToFetch.length} files need content fetch`,
		);

		return { filesToFetch, numFilesWithPRs, invalidPRsByFile, refreshPaths, protectedDrafts };
	}

	/**
	 * Fetches file contents from repository in parallel batches.
	 *
	 * Processes files in batches using {@link FILE_FETCH_BATCH_SIZE} to manage concurrent
	 * GitHub API requests. Loads each path from the upstream default branch via
	 * {@link GitHubService.getFile}. Filters out files with missing metadata.
	 *
	 * @param filesToFetch Files requiring content download
	 *
	 * @returns Successfully fetched files with content ready for language detection
	 *
	 * @example
	 * ```typescript
	 * const files = await this.fetchContent(candidates);
	 * console.log(files.length);
	 * // ^? 45 (successfully fetched files)
	 * ```
	 */
	public async fetchContent(filesToFetch: PatchedRepositoryTreeItem[]): Promise<TranslationFile[]> {
		const uncheckedFiles: TranslationFile[] = [];
		const totalBatches = Math.ceil(filesToFetch.length / FILE_FETCH_BATCH_SIZE);

		for (let index = 0; index < filesToFetch.length; index += FILE_FETCH_BATCH_SIZE) {
			const batchNumber = Math.floor(index / FILE_FETCH_BATCH_SIZE) + 1;
			const batch = filesToFetch.slice(index, index + FILE_FETCH_BATCH_SIZE);

			this.logger.debug(
				{ batch: batchNumber, totalBatches, batchSize: batch.length },
				`Fetching content batch ${batchNumber}/${totalBatches}`,
			);

			const batchResults = await this.fetchBatch(batch);
			const successfulFetches = batchResults.filter(
				(file): file is NonNullable<typeof file> => !!file && file.content.trim().length > 0,
			);

			uncheckedFiles.push(...successfulFetches);

			this.logger.debug(
				{
					batch: batchNumber,
					fetched: successfulFetches.length,
					failed: batch.length - successfulFetches.length,
				},
				`Batch ${batchNumber}/${totalBatches} complete`,
			);
		}

		return uncheckedFiles;
	}

	/**
	 * Fetches a batch of files from GitHub API.
	 *
	 * @param batch Files to fetch in current batch
	 *
	 * @returns Array of translation files or `null` for failed fetches
	 */
	private async fetchBatch(
		batch: PatchedRepositoryTreeItem[],
	): Promise<(TranslationFile | null)[]> {
		return Promise.all(
			batch.map(async (treeItem) => {
				const blob = await this.services.github.getFile(treeItem);

				return TranslationFile.fromRepositoryBlob(blob);
			}),
		);
	}

	/**
	 * Performs language detection and updates cache with results.
	 *
	 * Performs language detection and updates cache with results. Analyzes files
	 * to detect translation status. Updates the language cache with detection results
	 * (language and confidence) for future runs. Files requiring translation are
	 * returned in the result.
	 *
	 * @param uncheckedFiles Files with fetched content awaiting language analysis
	 * @param failOpenInventory Mutable per-reason counters updated from language analysis fallbacks
	 *
	 * @returns Statistics about filtered and analyzed files, plus files needing translation
	 *
	 * @example
	 * ```typescript
	 * const result = await this.detectAndCacheLanguages(fetchedFiles);
	 * console.log(result.numFilesFiltered);
	 * // ^? 38 (files detected as already translated)
	 * console.log(result.filesToTranslate.length);
	 * // ^? 7 (files requiring translation)
	 * ```
	 */
	private async detectAndCacheLanguages(
		uncheckedFiles: TranslationFile[],
		failOpenInventory: FailOpenInventory = createEmptyFailOpenInventory(),
	): Promise<LanguageDetectionResult> {
		let numFilesFiltered = 0;
		const filesToTranslate: TranslationFile[] = [];

		for (const file of uncheckedFiles) {
			const analysis = await this.services.languageDetector.analyzeLanguage(
				file.filename,
				file.content,
			);

			if (analysis.failOpenReason) {
				failOpenInventory[analysis.failOpenReason]++;
			}

			if (file.sha && (analysis.detectedLanguage || analysis.isTranslated)) {
				const cacheKey = this.buildLanguageCacheKey(file);

				this.services.languageCache.set(
					cacheKey,
					{
						detectedLanguage:
							analysis.isTranslated ?
								this.services.languageDetector.languages.target
							:	(analysis.detectedLanguage ?? "und"),
						confidence: analysis.languageScore.target,
						timestamp: Date.now(),
					},
					LANGUAGE_CACHE_TTL_MS,
				);
			}

			if (analysis.isTranslated) {
				numFilesFiltered++;
			} else {
				filesToTranslate.push(file);
			}
		}

		return { numFilesFiltered, filesToTranslate };
	}
}
