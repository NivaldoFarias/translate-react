import { describe, expect, mock, test } from "bun:test";
import * as fc from "fast-check";

import type {
	ProcessedFileResult,
	PullRequestReviewSnapshot,
	PullRequestReviewState,
} from "@/app/services/github/types";

import type { MockGitHubService } from "@tests/mocks";

import { RUNNER_BOT_LOGIN } from "@/app/constants";
import { PullRequestProgressAction } from "@/app/services/github/types";
import { TranslationBranchLifecycleManager } from "@/app/services/runner/workflow/translation-branch.lifecycle.manager";
import { TranslationFileProcessor } from "@/app/services/runner/workflow/translation-file.processor";
import { TranslationPullRequestLifecycleManager } from "@/app/services/runner/workflow/translation-pull-request.lifecycle.manager";
import { getTranslationBranchNameFromPath } from "@/app/utils/";

import {
	createMockPullRequestListItem,
	createMockPullRequestReviewSnapshot,
	createTranslationFileFixture,
} from "@tests/fixtures";
import { buildRunnerServiceDependencies } from "@tests/helpers/runner-dependencies.harness";
import { createMockLanguageDetectorService, createMockTranslatorService } from "@tests/mocks";

const FILE_PATH = "src/content/reference/react/useState.md";
const BRANCH_NAME = getTranslationBranchNameFromPath(FILE_PATH);
const TRANSLATED_PREFIX = "pt:";

/** In-memory pull request on the fork, as GitHub would hold it */
interface FakePullRequest {
	number: number;
	state: "open" | "closed";
	conflicted: boolean;
	humanEdited: boolean;
	reviews: PullRequestReviewSnapshot[];
}

/** Counters of writes the runner made to GitHub */
interface WriteCounts {
	commits: number;
	created: number;
	closed: number;
	bodyUpdates: number;
}

/**
 * Stateful in-memory stand-in for the GitHub calls the per-file pipeline makes.
 *
 * Holds one translation branch and the pull requests opened from it. Rejects what GitHub
 * would reject (a second open pull request for the same head branch).
 */
class FakeFork {
	public branchContent = "# English source";
	public pullRequests: FakePullRequest[] = [];
	public writes: WriteCounts = { commits: 0, created: 0, closed: 0, bodyUpdates: 0 };
	private clock = 0;
	private nextNumber = 1;

	public get openPullRequest() {
		return this.pullRequests.find((pullRequest) => pullRequest.state === "open");
	}

	/** The open pull request, or a thrown error when the command's `check` let a bad state through */
	public requireOpenPullRequest() {
		const open = this.openPullRequest;
		if (!open) throw new Error("no open pull request");

		return open;
	}

	public tick() {
		this.clock += 1;

		return new Date(Date.UTC(2026, 0, 1, 0, 0, this.clock));
	}

	public review(state: PullRequestReviewState) {
		const open = this.requireOpenPullRequest();

		open.reviews.push(
			createMockPullRequestReviewSnapshot({
				id: this.clock,
				state,
				submittedAt: this.tick(),
			}),
		);
	}

	/** GitHub rewrites the state of the maintainer's latest decisive review instead of adding one */
	public dismissLatestDecisiveReview() {
		const open = this.requireOpenPullRequest();
		const index = open.reviews.findLastIndex(
			(review) => review.state === "APPROVED" || review.state === "CHANGES_REQUESTED",
		);
		const decisive = open.reviews[index];

		if (decisive) open.reviews[index] = { ...decisive, state: "DISMISSED" };
	}

	/** Builds the object injected as the runner's GitHub service */
	public asGitHubService() {
		return {
			findPullRequestByBranch: () => {
				const open = this.openPullRequest;

				return Promise.resolve(open ? createMockPullRequestListItem(open.number) : undefined);
			},
			checkPullRequestStatus: (prNumber: number) => {
				const conflicted = this.pullRequests.find((pr) => pr.number === prNumber)?.conflicted;

				return Promise.resolve({
					hasConflicts: !!conflicted,
					mergeable: !conflicted,
					needsUpdate: !!conflicted,
					mergeableState: conflicted ? "dirty" : "clean",
					createdBy: "translate-react-bot",
				});
			},
			listPullRequestCommitAuthors: (prNumber: number) => {
				const humanEdited = this.pullRequests.find((pr) => pr.number === prNumber)?.humanEdited;

				return Promise.resolve(humanEdited ? [RUNNER_BOT_LOGIN, "maintainer"] : [RUNNER_BOT_LOGIN]);
			},
			getForkFileContentAtBranch: () => Promise.resolve(this.branchContent),
			listPullRequestReviews: (prNumber: number) =>
				Promise.resolve(this.pullRequests.find((pr) => pr.number === prNumber)?.reviews ?? []),
			createCommentOnPullRequest: () => Promise.resolve({ id: 1 }),
			closePullRequest: (prNumber: number) => {
				const target = this.pullRequests.find((pr) => pr.number === prNumber);
				if (target) target.state = "closed";
				this.writes.closed += 1;

				return Promise.resolve();
			},
			commitTranslation: (options: { content: string }) => {
				this.writes.commits += 1;
				this.branchContent = options.content;

				return Promise.resolve({
					ref: `refs/heads/${BRANCH_NAME}`,
					object: { sha: `commit-${this.writes.commits}` },
				});
			},
			updatePullRequestBody: (prNumber: number) => {
				this.writes.bodyUpdates += 1;
				const target = this.pullRequests.find((pr) => pr.number === prNumber);
				if (target) target.conflicted = false;

				return Promise.resolve();
			},
			createPullRequest: () => {
				if (this.openPullRequest) {
					return Promise.reject(new Error("422: a pull request already exists for head"));
				}

				const created: FakePullRequest = {
					number: this.nextNumber++,
					state: "open",
					conflicted: false,
					humanEdited: false,
					reviews: [],
				};
				this.pullRequests.push(created);
				this.writes.created += 1;

				return Promise.resolve(createMockPullRequestListItem(created.number));
			},
			deleteBranch: () => Promise.resolve({ data: {}, status: 204 }),
		};
	}
}

/** Deliberately small abstraction of the single pull request the runner is looking at */
interface Model {
	/** `merged` is terminal: the fork syncs and discovery no longer hands the file to the runner */
	pr: "none" | "open" | "merged";
	conflicted: boolean;
	branchTranslated: boolean;
	approved: boolean;
	humanEdited: boolean;
}

/** Real code under test plus the fake fork it talks to */
interface Real {
	fork: FakeFork;
	runPass: () => Promise<ProcessedFileResult>;
}

/**
 * Wires the real per-file processor and lifecycle managers to a {@link FakeFork}.
 *
 * Only GitHub, the translator and the language detector are faked.
 */
function createReal(): Real {
	const fork = new FakeFork();
	const translator = createMockTranslatorService();
	let pass = 0;

	translator.translateContent.mockImplementation(() => {
		pass += 1;

		return Promise.resolve({
			content: `${TRANSLATED_PREFIX} versão ${pass}`,
			reviewerNotices: [],
			llmUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: null },
		} as never);
	});

	const languageDetector = createMockLanguageDetectorService();
	languageDetector.analyzeLanguage.mockImplementation((_filename, content) =>
		Promise.resolve({
			languageScore: { target: 0.9, source: 0.1 },
			ratio: 0.9,
			isTranslated: content.startsWith(TRANSLATED_PREFIX),
			detectedLanguage: content.startsWith(TRANSLATED_PREFIX) ? "pt" : "en",
			rawResult: { reliable: true, textBytes: 0, languages: [], chunks: [] },
		}),
	);

	const services = buildRunnerServiceDependencies({
		github: fork.asGitHubService() as unknown as MockGitHubService,
		translator,
		languageDetector,
	});
	const processor = new TranslationFileProcessor(
		services,
		new TranslationBranchLifecycleManager(services),
		new TranslationPullRequestLifecycleManager(services, new Map()),
	);
	const batchProgress = {
		getConsecutiveFailures: () => 0,
		resetConsecutiveFailures: mock(),
		incrementConsecutiveFailures: mock(),
		updateBatchProgress: mock(),
	};

	return {
		fork,
		runPass: () =>
			processor.processFile(
				createTranslationFileFixture({ path: FILE_PATH, filename: "useState.md" }),
				{ current: 1, total: 1 } as never,
				batchProgress,
			),
	};
}

/** Compares what GitHub holds with what the model believes about the pull request */
function expectGitHubMatchesModel(model: Model, real: Real) {
	expect(real.fork.openPullRequest !== undefined).toBe(model.pr === "open");
	expect(real.fork.pullRequests.filter((pr) => pr.state === "open").length).toBeLessThanOrEqual(1);
}

/** Base step: applies the event, then checks GitHub still agrees with the model */
abstract class Step implements fc.AsyncCommand<Model, Real> {
	public abstract check(model: Model): boolean;

	protected abstract apply(model: Model, real: Real): void | Promise<void>;

	public async run(model: Model, real: Real) {
		await this.apply(model, real);
		expectGitHubMatchesModel(model, real);
	}
}

/** A maintainer review event: approval, change request, comment-only or dismissal */
class ReviewCommand extends Step {
	constructor(private readonly kind: "approve" | "request-changes" | "comment" | "dismiss") {
		super();
	}

	public check(model: Model) {
		return model.pr === "open";
	}

	protected apply(model: Model, real: Real) {
		if (this.kind === "approve") real.fork.review("APPROVED");
		if (this.kind === "request-changes") real.fork.review("CHANGES_REQUESTED");
		if (this.kind === "comment") real.fork.review("COMMENTED");
		if (this.kind === "dismiss") real.fork.dismissLatestDecisiveReview();

		if (this.kind === "approve") model.approved = true;
		if (this.kind === "request-changes" || this.kind === "dismiss") model.approved = false;
	}

	public toString() {
		return `maintainer ${this.kind}`;
	}
}

/** Upstream `main` moves, so the open pull request no longer merges cleanly */
class UpstreamChangesCommand extends Step {
	public check(model: Model) {
		return model.pr === "open";
	}

	protected apply(model: Model, real: Real) {
		real.fork.requireOpenPullRequest().conflicted = true;
		model.conflicted = true;
	}

	public toString() {
		return "upstream changes";
	}
}

/** Someone other than the runner commits to the draft, such as a review fix */
class HumanCommitsCommand extends Step {
	public check(model: Model) {
		return model.pr === "open";
	}

	protected apply(model: Model, real: Real) {
		real.fork.requireOpenPullRequest().humanEdited = true;
		model.humanEdited = true;
	}

	public toString() {
		return "human commits";
	}
}

/** The branch no longer holds target-language content (reset, or a poor translation landed) */
class BranchLosesTranslationCommand extends Step {
	public check(model: Model) {
		return model.pr === "open";
	}

	protected apply(model: Model, real: Real) {
		real.fork.branchContent = "# English source";
		model.branchTranslated = false;
	}

	public toString() {
		return "branch loses translation";
	}
}

/** A maintainer merges the pull request; the fork syncs and the file stops reaching the runner */
class MergeCommand extends Step {
	public check(model: Model) {
		return model.pr === "open" && !model.conflicted;
	}

	protected apply(model: Model, real: Real) {
		real.fork.requireOpenPullRequest().state = "closed";
		model.pr = "merged";
	}

	public toString() {
		return "maintainer merges";
	}
}

/**
 * A maintainer closes the pull request without merging it.
 *
 * The runner lists only open pull requests, so the model treats this like `none`: the next pass
 * translates again and opens a new pull request. This pins today's behaviour (issue #142, finding
 * 1) and needs updating if maintainer-closed pull requests ever get their own policy.
 */
class MaintainerClosesCommand extends Step {
	public check(model: Model) {
		return model.pr === "open";
	}

	protected apply(model: Model, real: Real) {
		real.fork.requireOpenPullRequest().state = "closed";
		model.pr = "none";
		model.conflicted = false;
		model.approved = false;
		model.humanEdited = false;
	}

	public toString() {
		return "maintainer closes without merging";
	}
}

/** One runner pass over the file: the model predicts which writes happen and what is reported */
class RunnerPassCommand extends Step {
	public check(model: Model) {
		return model.pr !== "merged";
	}

	protected async apply(model: Model, real: Real) {
		const before = { ...real.fork.writes };
		const numberBefore = real.fork.openPullRequest?.number;

		const result = await real.runPass();

		const delta = {
			commits: real.fork.writes.commits - before.commits,
			created: real.fork.writes.created - before.created,
			closed: real.fork.writes.closed - before.closed,
			bodyUpdates: real.fork.writes.bodyUpdates - before.bodyUpdates,
		};

		expect(result.error).toBeNull();

		if (model.pr === "none") {
			expect(delta).toEqual({ commits: 1, created: 1, closed: 0, bodyUpdates: 0 });
			expect(result.pullRequestProgress).toBe(PullRequestProgressAction.Created);
			model.pr = "open";
			model.approved = false;
		} else if (model.humanEdited) {
			expect(delta).toEqual({ commits: 0, created: 0, closed: 0, bodyUpdates: 0 });
			expect(result.pullRequestProgress).toBe(PullRequestProgressAction.Reused);
			expect(result.pullRequest?.number).toBe(numberBefore);

			return;
		} else if (model.conflicted) {
			expect(delta).toEqual({ commits: 1, created: 0, closed: 0, bodyUpdates: 1 });
			expect(result.pullRequestProgress).toBe(PullRequestProgressAction.Reused);
			expect(result.pullRequest?.number).toBe(numberBefore);
		} else if (!model.branchTranslated && model.approved) {
			expect(delta).toEqual({ commits: 1, created: 0, closed: 0, bodyUpdates: 1 });
			expect(result.pullRequestProgress).toBe(PullRequestProgressAction.Reused);
			expect(result.pullRequest?.number).toBe(numberBefore);
		} else if (!model.branchTranslated) {
			expect(delta).toEqual({ commits: 1, created: 1, closed: 1, bodyUpdates: 0 });
			expect(result.pullRequestProgress).toBe(PullRequestProgressAction.Created);
			expect(result.pullRequest?.number).not.toBe(numberBefore);
			model.approved = false;
		} else {
			expect(delta).toEqual({ commits: 0, created: 0, closed: 0, bodyUpdates: 0 });
			expect(result.pullRequestProgress).toBe(PullRequestProgressAction.Reused);
			expect(result.pullRequest?.number).toBe(numberBefore);
		}

		model.conflicted = false;
		model.branchTranslated = true;
	}

	public toString() {
		return "runner pass";
	}
}

const reviewKinds = fc.constantFrom("approve", "request-changes", "comment", "dismiss");

/** Weighted so review and branch events usually land between two runner passes */
const commands = [
	fc.constant(new RunnerPassCommand()),
	fc.constant(new UpstreamChangesCommand()),
	fc.constant(new BranchLosesTranslationCommand()),
	fc.constant(new HumanCommitsCommand()),
	fc.constant(new MergeCommand()),
	fc.constant(new MaintainerClosesCommand()),
	reviewKinds.map((kind) => new ReviewCommand(kind)),
	reviewKinds.map((kind) => new ReviewCommand(kind)),
];

/** Creates a fresh model and real pipeline for one generated command sequence */
function setup() {
	const model: Model = {
		pr: "none",
		conflicted: false,
		branchTranslated: false,
		approved: false,
		humanEdited: false,
	};

	return { model, real: createReal() };
}

describe("per-file pull request lifecycle (model-based)", () => {
	test("each runner pass writes what the simplified model predicts", async () => {
		await fc.assert(
			fc.property(fc.commands(commands, { maxCommands: 20, size: "max" }), async (cmds) => {
				await fc.asyncModelRun(setup, cmds);
			}),
			{ numRuns: 300 },
		);
	});

	test("approval survives comments and decides close versus refresh", async () => {
		const reviewAndRefreshCommands = [
			fc.constant(new RunnerPassCommand()),
			fc.constant(new BranchLosesTranslationCommand()),
			reviewKinds.map((kind) => new ReviewCommand(kind)),
		];

		await fc.assert(
			fc.property(
				fc.commands(reviewAndRefreshCommands, { maxCommands: 20, size: "max" }),
				async (cmds) => {
					await fc.asyncModelRun(setup, cmds);
				},
			),
			{ numRuns: 300 },
		);
	});
});
