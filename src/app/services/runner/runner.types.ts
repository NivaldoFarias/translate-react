import type { CacheService } from "@/app/services/cache/";
import type { LanguageCacheEntry } from "@/app/services/cache/types";
import type { GitHubService } from "@/app/services/github/";
import type {
	PatchedRepositoryTreeItem,
	ProcessedFileResult,
	PullRequestStatus,
} from "@/app/services/github/types";
import type { LanguageDetectorService } from "@/app/services/language-detector/";
import type { LocaleService } from "@/app/services/locale/";
import type { TranslationFile, TranslatorService } from "@/app/services/translator/";

import type { ProtectedDraft, RunBacklog } from "./types";
import type { FailOpenInventory } from "./workflow/file-discovery.manager";
import type { RunLimits } from "./workflow/run-limits.util";

/**
 * Configuration options for the runner service.
 *
 * Controls batch processing and workflow behavior.
 */
export interface RunnerOptions {
	/** The number of files to process in each batch */
	batchSize: number;

	/**
	 * Per-run file cap and open-PR ceiling for scheduled runs. Omitted means unlimited, which
	 * smoke and integration runs rely on. Targeted runs (`TRANSLATION_FILE_PATHS`) ignore it.
	 */
	runLimits?: RunLimits;
}

/** Dependency injection interface for RunnerService */
export interface RunnerServiceDependencies {
	/** GitHub API services */
	github: GitHubService;

	/** Translation service for LLM operations */
	translator: TranslatorService;

	/** Language detection cache */
	languageCache: CacheService<LanguageCacheEntry>;

	/** Locale service */
	locale: LocaleService;

	/** Language detector service */
	languageDetector: LanguageDetectorService;
}

/** Mutable workflow state accumulated across runner stages */
export interface RunnerState {
	/** Latest upstream repository tree used for discovery */
	repositoryTree: PatchedRepositoryTreeItem[];

	/** Files selected for translation in the current run */
	filesToTranslate: TranslationFile[];

	/** Per-file outcomes from batch processing */
	processedResults: ProcessedFileResult[];

	/** Unix timestamp when the state snapshot was captured */
	timestamp: number;

	/** Queued files this run left for later runs because of {@link RunnerOptions.runLimits} */
	backlog: RunBacklog;

	/** Discovery fail-open counts per reason, or `null` until discovery finishes */
	failOpenByReason: FailOpenInventory | null;

	/** Protected drafts discovery found, for the run summary */
	protectedDrafts: ProtectedDraft[];

	/**
	 * Map of file paths to invalid PR information.
	 *
	 * Tracks files that have existing PRs with conflicts or unmergeable status.
	 * Used to add informational notes when creating new PRs for these files.
	 */
	invalidPRsByFile?: Map<
		string,
		{
			/** GitHub pull request number for the invalid translation PR */
			prNumber: number;

			/** Mergeability and conflict status of the invalid pull request */
			status: PullRequestStatus;
		}
	>;
}
