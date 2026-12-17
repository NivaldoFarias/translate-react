import type { WorkflowStatistics } from "@/app/services/runner/types";

import type { RunnerOptions, RunnerServiceDependencies } from "./runner.types";

import { baseLogger } from "@/app/utils/";
import { toSafeErrorLogFields } from "@/shared/errors/";

import { BaseRunnerService } from "./base.service";

/**
 * Main orchestrator class that manages the entire translation process workflow.
 *
 * - Handles file processing, translation, GitHub operations, and progress tracking.
 * - The runner implements a batch processing system to efficiently handle multiple files
 * while providing real-time progress feedback through structured logging.
 *
 * ### Features
 *
 * - Batch processing with configurable size
 * - Real-time progress tracking via Pino logger
 * - Structured error handling
 *
 * @example
 * ```typescript
 * const runner = new RunnerService(dependencies, options);
 * await runner.run();
 * ```
 */
export class RunnerService extends BaseRunnerService {
	/**
	 * Creates a new RunnerService with injected dependencies.
	 *
	 * @param services Injected service dependencies
	 * @param options Runner configuration options
	 */
	constructor(services: RunnerServiceDependencies, options?: RunnerOptions) {
		super(services, options);

		this.logger = baseLogger.child({ component: RunnerService.name });
	}

	/**
	 * Executes the main translation workflow.
	 *
	 * ### Workflow
	 *
	 * 1. Verifies LLM connectivity
	 * 2. Verifies GitHub token permissions
	 * 3. Syncs fork with upstream
	 * 4. Fetches repository tree
	 * 5. Identifies files for translation (when none remain after filtering, batch translation is skipped)
	 * 6. Processes files in batches when there is work to do
	 * 7. Reports results
	 *
	 * @returns Statistics about the workflow execution (success/failure counts)
	 */
	public async run(): Promise<WorkflowStatistics> {
		try {
			await this.verifyLLMConnectivity();
			await this.verifyPermissions();
			await this.syncFork();

			await this.fetchRepositoryTree();

			const hasFilesToTranslate = await this.fetchFilesToTranslate();
			if (hasFilesToTranslate) {
				await this.processInBatches();
			}

			this.state.processedResults = Array.from(this.metadata.results.values());

			this.logger.info("Translation workflow completed");

			await this.updateIssueWithResults();

			return this.printFinalStatistics();
		} catch (error) {
			this.logger.error(toSafeErrorLogFields(error), "Translation workflow failed");

			await this.postPartialResults();

			throw error;
		}
	}

	/**
	 * Posts the results collected so far to the progress issue after an aborted run.
	 *
	 * Skipped when no file was processed (connectivity or permission failures). Posting is best
	 * effort: a failure is logged and never replaces the error that aborted the run.
	 */
	private async postPartialResults(): Promise<void> {
		if (this.metadata.results.size === 0) return;

		this.state.processedResults = Array.from(this.metadata.results.values());

		try {
			await this.updateIssueWithResults();
		} catch (postError) {
			this.logger.error(
				{ error: postError },
				"Failed to post partial results to the progress issue after abort",
			);
		}
	}
}
