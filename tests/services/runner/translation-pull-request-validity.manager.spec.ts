import { describe, expect, test } from "bun:test";

import { RUNNER_BOT_LOGIN } from "@/app/constants";
import { TranslationPullRequestValidityManager } from "@/app/services/runner/workflow/translation-pull-request-validity.manager";

import {
	createMockPullRequestListItem,
	createMockPullRequestReviewSnapshot,
	createPullRequestStatusFixture,
	createTranslatedLanguageAnalysis,
	createUntranslatedLanguageAnalysis,
} from "@tests/fixtures";
import { buildRunnerServiceDependencies } from "@tests/helpers/runner-dependencies.harness";
import { useTranslationTargetPaths } from "@tests/helpers/translation-target.harness";
import { createMockGitHubService, createMockLanguageDetectorService } from "@tests/mocks";

function createValidityManager(
	overrides: Parameters<typeof buildRunnerServiceDependencies>[0] = {},
) {
	return new TranslationPullRequestValidityManager(buildRunnerServiceDependencies(overrides));
}

describe("TranslationPullRequestValidityManager", () => {
	test("returns valid when open PR has translated fork content and is in sync", async () => {
		const github = createMockGitHubService();
		const languageDetector = createMockLanguageDetectorService();

		github.findPullRequestByBranch.mockResolvedValue(createMockPullRequestListItem(42));
		github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture());
		github.getForkFileContentAtBranch.mockResolvedValue(
			"Texto em português com comprimento suficiente para análise linguística confiável.",
		);
		languageDetector.analyzeLanguage.mockResolvedValue(
			createTranslatedLanguageAnalysis({
				ratio: 0.95,
				languageScore: { target: 0.95, source: 0.05 },
			}),
		);

		const manager = createValidityManager({ github, languageDetector });

		const result = await manager.evaluate("src/content/reference/react/legacy.md");

		expect(result.isValid).toBe(true);
		expect(result.pullRequest?.number).toBe(42);
	});

	test("returns out_of_sync when pull request has merge conflicts", async () => {
		const github = createMockGitHubService();

		github.findPullRequestByBranch.mockResolvedValue(createMockPullRequestListItem(7));
		github.checkPullRequestStatus.mockResolvedValue(
			createPullRequestStatusFixture({
				hasConflicts: true,
				mergeable: false,
				needsUpdate: true,
				mergeableState: "dirty",
			}),
		);

		const manager = createValidityManager({ github });

		const result = await manager.evaluate("src/content/page.md");

		expect(result.isValid).toBe(false);
		expect(result.invalidReason).toBe("out_of_sync");
	});

	test("returns not_translated when fork branch content is not target language", async () => {
		const github = createMockGitHubService();
		const languageDetector = createMockLanguageDetectorService();

		github.findPullRequestByBranch.mockResolvedValue(createMockPullRequestListItem(9));
		github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture());
		github.getForkFileContentAtBranch.mockResolvedValue(
			"This is still English prose long enough for language detection to run reliably.",
		);
		languageDetector.analyzeLanguage.mockResolvedValue(createUntranslatedLanguageAnalysis());

		const manager = createValidityManager({ github, languageDetector });

		const result = await manager.evaluate("src/content/page.md");

		expect(result.isValid).toBe(false);
		expect(result.invalidReason).toBe("not_translated");
	});

	test("returns valid when CHANGES_REQUESTED review exists on an otherwise complete pull request", async () => {
		const github = createMockGitHubService();
		const languageDetector = createMockLanguageDetectorService();

		github.findPullRequestByBranch.mockResolvedValue(createMockPullRequestListItem(55));
		github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture());
		github.getForkFileContentAtBranch.mockResolvedValue(
			"Texto em português com comprimento suficiente para análise linguística confiável.",
		);
		github.listPullRequestReviews.mockResolvedValue([
			createMockPullRequestReviewSnapshot({ body: "Please fix the heading." }),
		]);
		languageDetector.analyzeLanguage.mockResolvedValue(
			createTranslatedLanguageAnalysis({
				ratio: 0.95,
				languageScore: { target: 0.95, source: 0.05 },
			}),
		);

		const manager = createValidityManager({ github, languageDetector });

		const result = await manager.evaluate("src/content/reference/react/legacy.md");

		expect(result.isValid).toBe(true);
		expect(result.pullRequest?.number).toBe(55);
	});

	test("propagates language detection failures from fork content analysis", () => {
		const github = createMockGitHubService();
		const languageDetector = createMockLanguageDetectorService();

		github.findPullRequestByBranch.mockResolvedValue(createMockPullRequestListItem(12));
		github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture());
		github.getForkFileContentAtBranch.mockResolvedValue(
			"Texto em português com comprimento suficiente para análise linguística confiável.",
		);
		languageDetector.analyzeLanguage.mockRejectedValue(
			new Error("Language detection failed after retries"),
		);

		const manager = createValidityManager({ github, languageDetector });

		expect(manager.evaluate("src/content/page.md")).rejects.toThrow(
			"Language detection failed after retries",
		);
	});

	describe("protected drafts", () => {
		const PAGE_PATH = "src/content/page.md";
		const CONFLICTED = {
			hasConflicts: true,
			mergeable: false,
			needsUpdate: true,
			mergeableState: "dirty",
		} as const;

		function createProtectedDraftHarness() {
			const github = createMockGitHubService();
			const languageDetector = createMockLanguageDetectorService();

			github.findPullRequestByBranch.mockResolvedValue(createMockPullRequestListItem(1183));
			github.getForkFileContentAtBranch.mockResolvedValue("English prose left on the branch.");
			languageDetector.analyzeLanguage.mockResolvedValue(createUntranslatedLanguageAnalysis());

			return { github, manager: createValidityManager({ github, languageDetector }) };
		}

		test.each([
			{ name: "a human commit", authors: [RUNNER_BOT_LOGIN, "maintainer"] },
			{ name: "a human commit older than the bot's", authors: ["maintainer", RUNNER_BOT_LOGIN] },
			{ name: "an author GitHub can't match", authors: [RUNNER_BOT_LOGIN, null] },
		])("keeps a conflicted draft with $name", async ({ authors }) => {
			const { github, manager } = createProtectedDraftHarness();
			github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture(CONFLICTED));
			github.listPullRequestCommitAuthors.mockResolvedValue([...authors]);

			const result = await manager.evaluate(PAGE_PATH);

			expect(result.isValid).toBe(true);
			expect(result.protectionReason).toBe("human_edited");
		});

		test("keeps a human-edited draft whose content isn't detected as translated", async () => {
			const { github, manager } = createProtectedDraftHarness();
			github.listPullRequestCommitAuthors.mockResolvedValue(["maintainer"]);

			const result = await manager.evaluate(PAGE_PATH);

			expect(result.isValid).toBe(true);
			expect(result.protectionReason).toBe("human_edited");
		});

		test("keeps a conflicted draft when its commits can't be listed", async () => {
			const { github, manager } = createProtectedDraftHarness();
			github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture(CONFLICTED));
			github.listPullRequestCommitAuthors.mockRejectedValue(new Error("502 Bad Gateway"));

			const result = await manager.evaluate(PAGE_PATH);

			expect(result.isValid).toBe(true);
			expect(result.protectionReason).toBe("commit_lookup_failed");
		});

		test("keeps a draft whose merge state GitHub hasn't computed", async () => {
			const { github, manager } = createProtectedDraftHarness();
			github.checkPullRequestStatus.mockResolvedValue(
				createPullRequestStatusFixture({ mergeable: null, mergeableState: "unknown" }),
			);

			const result = await manager.evaluate(PAGE_PATH);

			expect(result.isValid).toBe(true);
			expect(result.protectionReason).toBe("merge_state_unknown");
		});

		describe("when an operator asks for the page by name", () => {
			useTranslationTargetPaths(PAGE_PATH);

			test("reports the human edits but still lets the draft be replaced", async () => {
				const { github, manager } = createProtectedDraftHarness();
				github.checkPullRequestStatus.mockResolvedValue(createPullRequestStatusFixture(CONFLICTED));
				github.listPullRequestCommitAuthors.mockResolvedValue(["maintainer"]);

				const result = await manager.evaluate(PAGE_PATH);

				expect(result.isValid).toBe(false);
				expect(result.invalidReason).toBe("out_of_sync");
				expect(result.protectionReason).toBe("human_edited");
			});
		});
	});
});
