import type {
	PullRequestReviewSnapshot,
	PullRequestReviewState,
} from "@/app/services/github/types";

/** GitHub `author_association` values that count as qualifying translation PR reviewers */
const REVIEWER_FEEDBACK_ASSOCIATIONS = new Set(["COLLABORATOR", "CONTRIBUTOR", "MEMBER", "OWNER"]);

/** Review states that change a PR's review decision; `COMMENTED` and `PENDING` don't */
const DECISIVE_REVIEW_STATES = new Set<PullRequestReviewState>([
	"APPROVED",
	"CHANGES_REQUESTED",
	"DISMISSED",
]);

/** Bot logins excluded from approved-review preservation checks */
const IGNORED_REVIEWER_LOGINS = new Set(["github-actions[bot]", "vercel[bot]"]);

/**
 * Whether a pull request review author may preserve an approved translation pull request.
 *
 * @param review Normalized pull request review author fields
 *
 * @returns `true` for repository members, collaborators, and contributors, excluding known bots
 */
function isQualifyingReviewer(
	review: Pick<PullRequestReviewSnapshot, "login" | "userType" | "authorAssociation">,
) {
	if (review.userType === "Bot") {
		return false;
	}

	if (IGNORED_REVIEWER_LOGINS.has(review.login)) {
		return false;
	}

	return REVIEWER_FEEDBACK_ASSOCIATIONS.has(review.authorAssociation);
}

/**
 * Keeps each qualifying reviewer's latest decisive review, ignoring comment-only reviews.
 *
 * @param reviews Pull request reviews on the translation pull request
 *
 * @returns Map from reviewer login to that reviewer's latest `APPROVED`, `CHANGES_REQUESTED` or `DISMISSED` review
 */
function latestDecisiveReviewByLogin(reviews: readonly PullRequestReviewSnapshot[]) {
	const latest = new Map<string, PullRequestReviewSnapshot>();

	for (const review of reviews) {
		const isDecisive = DECISIVE_REVIEW_STATES.has(review.state);
		if (!isDecisive || !isQualifyingReviewer(review)) {
			continue;
		}

		const existing = latest.get(review.login);
		if (!existing || review.submittedAt > existing.submittedAt) {
			latest.set(review.login, review);
		}
	}

	return latest;
}

/**
 * Whether a qualifying maintainer's latest decisive review is an approval.
 *
 * Takes each qualifying author's latest decisive review (`APPROVED`, `CHANGES_REQUESTED` or
 * `DISMISSED`) and reports whether any of them is `APPROVED`. Comment-only reviews don't count,
 * so an approval followed by a comment keeps the approval.
 *
 * @param reviews Pull request reviews on the translation pull request
 *
 * @returns `true` when a qualifying author's latest decisive review is `APPROVED`
 */
export function hasQualifyingApprovedReview(reviews: readonly PullRequestReviewSnapshot[]) {
	return [...latestDecisiveReviewByLogin(reviews).values()].some(
		(review) => review.state === "APPROVED",
	);
}

/**
 * Whether a qualifying maintainer's latest review requests changes.
 *
 * Takes each qualifying author's latest decisive review (`APPROVED`, `CHANGES_REQUESTED` or
 * `DISMISSED`) and reports whether any of them is `CHANGES_REQUESTED`. Comment-only reviews
 * don't count, so a maintainer's follow-up comment keeps the request open.
 *
 * @param reviews Pull request reviews on the translation pull request
 *
 * @returns `true` when the PR is waiting on fixes a maintainer asked for
 */
export function hasPendingChangesRequestedReview(reviews: readonly PullRequestReviewSnapshot[]) {
	return [...latestDecisiveReviewByLogin(reviews).values()].some(
		(review) => review.state === "CHANGES_REQUESTED",
	);
}
