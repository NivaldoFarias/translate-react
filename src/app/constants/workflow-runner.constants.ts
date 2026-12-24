/**
 * Canonical HTML base URL for this workflow runner repository.
 *
 * Used when `GITHUB_REPOSITORY` is unset so PR bodies still link to the correct issue tracker
 * (fork/upstream env vars point at React docs repos, not this tool).
 */
export const WORKFLOW_RUNNER_REPOSITORY_HTML_BASE =
	"https://github.com/NivaldoFarias/translate-react" as const;

/** Maintainer guide linked from every translation PR body */
export const WIKI_FOR_REACT_DOCS_MAINTAINERS_URL =
	`${WORKFLOW_RUNNER_REPOSITORY_HTML_BASE}/wiki/For-React-Docs-Maintainers` as const;

/**
 * Commit author login of the runner's GitHub App.
 *
 * Commits made through the operator PAT fallback carry the operator's login instead, so a
 * draft committed that way counts as human-edited.
 */
export const RUNNER_BOT_LOGIN = "translate-react-bot[bot]";

/** Prefix of runner translation commits on fork `translate/…` branches */
export const TRANSLATION_COMMIT_MESSAGE_PREFIX = "docs: translate ";

/** Prefix of every fork branch the runner opens a translation PR from */
export const TRANSLATION_BRANCH_PREFIX = "translate/";
