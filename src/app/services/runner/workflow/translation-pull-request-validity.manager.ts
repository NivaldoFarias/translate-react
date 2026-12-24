import type { RestEndpointMethodTypes } from "@octokit/rest";

import type { PullRequestStatus } from "@/app/services/github/types";

import type { RunnerServiceDependencies } from "../runner.types";

import { RUNNER_BOT_LOGIN } from "@/app/constants";
import {
	baseLogger,
	getTranslationBranchNameFromPath,
	isConfiguredForceRetranslatePath,
} from "@/app/utils/";
import { toSafeErrorLogFields } from "@/shared/errors/";

/** Why an open translation pull request is not treated as workflow-complete */
export type TranslationPullRequestInvalidReason = "no_open_pr" | "out_of_sync" | "not_translated";

/** Why the runner leaves an open draft alone instead of refreshing or closing it */
export type DraftProtectionReason = "human_edited" | "commit_lookup_failed" | "merge_state_unknown";

/** Outcome of evaluating an open translation pull request for a repository path */
export interface TranslationPullRequestValidity {
	/** Whether the runner should skip translation for this path */
	readonly isValid: boolean;

	/** Open pull request on the translation branch, when one exists */
	readonly pullRequest?: RestEndpointMethodTypes["pulls"]["list"]["response"]["data"][number];

	/** Present when {@link TranslationPullRequestValidity.isValid} is `false` */
	readonly invalidReason?: TranslationPullRequestInvalidReason;

	/** Mergeability snapshot used for sync checks */
	readonly pullRequestStatus?: PullRequestStatus;

	/**
	 * Set when the draft needs a refresh, or an operator asked for one, but shouldn't be
	 * replaced automatically
	 */
	readonly protectionReason?: DraftProtectionReason;
}

/**
 * Decides whether an open translation PR already satisfies the workflow for a path.
 *
 * Valid when there is an open PR on the `translate/…` branch, fork content is in the
 * target language, and the PR is in sync with its base (no merge conflicts). A draft that
 * fails those checks still counts as valid when it is protected: it has human commits, or
 * GitHub couldn't say whether it does or whether it conflicts.
 */
export class TranslationPullRequestValidityManager {
	private readonly logger = baseLogger.child({
		component: TranslationPullRequestValidityManager.name,
	});

	/**
	 * @param services GitHub and language-detector dependencies
	 */
	constructor(private readonly services: RunnerServiceDependencies) {}

	/**
	 * Evaluates whether translation work can be skipped for `filePath`.
	 *
	 * A page an operator asked for by name keeps its own validity, and `protectionReason`
	 * only records that the run is about to replace a protected draft.
	 *
	 * @param filePath Repository path under `src/content/`
	 *
	 * @returns Validity outcome for discovery and per-file processing
	 */
	public async evaluate(filePath: string): Promise<TranslationPullRequestValidity> {
		const validity = await this.evaluateDraft(filePath);

		if (!validity.pullRequest) return validity;

		if (isConfiguredForceRetranslatePath(filePath)) {
			return {
				...validity,
				protectionReason: await this.findCommitProtection(validity.pullRequest.number),
			};
		}

		if (validity.isValid) return validity;

		const protectionReason = await this.findCommitProtection(validity.pullRequest.number);

		if (!protectionReason) return validity;

		this.logger.info(
			{
				filePath,
				prNumber: validity.pullRequest.number,
				protectionReason,
				invalidReason: validity.invalidReason ?? null,
			},
			"Draft is protected from automatic refresh",
		);

		return {
			isValid: true,
			pullRequest: validity.pullRequest,
			pullRequestStatus: validity.pullRequestStatus,
			protectionReason,
		};
	}

	/**
	 * Checks whether the draft's commits rule out replacing it automatically.
	 *
	 * @param prNumber Pull request number on the upstream repository
	 *
	 * @returns Protection reason, or `undefined` when every commit is the runner's own
	 */
	private async findCommitProtection(prNumber: number): Promise<DraftProtectionReason | undefined> {
		try {
			const authors = await this.services.github.listPullRequestCommitAuthors(prNumber);
			const hasHumanCommit = authors.some((login) => login !== RUNNER_BOT_LOGIN);

			return hasHumanCommit ? "human_edited" : undefined;
		} catch (error) {
			this.logger.warn(
				{ prNumber, ...toSafeErrorLogFields(error) },
				"Could not list draft commits; leaving the draft alone",
			);

			return "commit_lookup_failed";
		}
	}

	/**
	 * Evaluates the open draft for `filePath` before protection is applied.
	 *
	 * @param filePath Repository path under `src/content/`
	 *
	 * @returns Validity from the draft's merge state and content
	 */
	private async evaluateDraft(filePath: string): Promise<TranslationPullRequestValidity> {
		const branchName = getTranslationBranchNameFromPath(filePath);
		const openPullRequest = await this.services.github.findPullRequestByBranch(branchName);

		if (!openPullRequest) {
			this.logger.debug({ filePath, branchName }, "No open translation pull request for path");

			return { isValid: false, invalidReason: "no_open_pr" };
		}

		const pullRequestStatus = await this.services.github.checkPullRequestStatus(
			openPullRequest.number,
		);

		if (pullRequestStatus.needsUpdate) {
			this.logger.debug(
				{
					filePath,
					prNumber: openPullRequest.number,
					mergeableState: pullRequestStatus.mergeableState,
				},
				"Translation pull request is out of sync with base",
			);

			return {
				isValid: false,
				pullRequest: openPullRequest,
				invalidReason: "out_of_sync",
				pullRequestStatus,
			};
		}

		if (pullRequestStatus.mergeable === null) {
			return {
				isValid: true,
				pullRequest: openPullRequest,
				pullRequestStatus,
				protectionReason: "merge_state_unknown",
			};
		}

		const forkContent = await this.services.github.getForkFileContentAtBranch(filePath, branchName);

		if (!forkContent?.trim()) {
			this.logger.debug(
				{ filePath, branchName, prNumber: openPullRequest.number },
				"Translation branch has no file content at path",
			);

			return {
				isValid: false,
				pullRequest: openPullRequest,
				invalidReason: "not_translated",
				pullRequestStatus,
			};
		}

		const filename = filePath.split("/").pop() ?? filePath;
		const analysis = await this.services.languageDetector.analyzeLanguage(filename, forkContent);

		if (!analysis.isTranslated) {
			this.logger.debug(
				{
					filePath,
					prNumber: openPullRequest.number,
					detectedLanguage: analysis.detectedLanguage,
					ratio: analysis.ratio,
				},
				"Fork branch content is not detected as translated",
			);

			return {
				isValid: false,
				pullRequest: openPullRequest,
				invalidReason: "not_translated",
				pullRequestStatus,
			};
		}

		this.logger.debug(
			{
				filePath,
				prNumber: openPullRequest.number,
				mergeableState: pullRequestStatus.mergeableState,
			},
			"Open translation pull request is valid",
		);

		return {
			isValid: true,
			pullRequest: openPullRequest,
			pullRequestStatus,
		};
	}
}
