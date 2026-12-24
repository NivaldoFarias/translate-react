# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: [SemVer](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A draft could be opened with missing or misplaced code fences, which turns code into prose for the rest of the page. It happened when provider errors pushed a page to the full-body fallback. A page whose code fences don't match the source now fails without opening a PR (`codeFencesPreserved`), and a later run can try it again.
- A scheduled run could replace review fixes on an open draft: when the draft had merge conflicts, or GitHub hadn't worked out whether it could merge, the page was translated again over the human commits. Runs now leave a draft alone when anyone other than the bot has committed to it, or when its commits or merge state can't be checked. The run summary lists these drafts. Running the workflow with `file_path` still replaces the draft, with a warning.

## [0.6.0] - 2026-12-24

### Added

- `LLM_FALLBACK_MODELS`: OpenRouter fallback models, tried in order when the main model returns an error. Requests are sized to fit the smallest model in the chain, and a reply served by a fallback is logged.

### Changed

- A segment batch that fails with a rejected request (HTTP 400) or a transport error that outlasted its retries is no longer retried one segment at a time. A 400 fails the page at once, and a transport failure goes straight to the full-body fallback. Retrying each segment is kept for unusable model output.

### Fixed

- A hung LLM request could block a run for about 20 minutes per attempt (the OpenAI SDK's 10-minute default plus its own retries), so a stalled free model ran smoke jobs into their 120-minute timeout. Requests now time out after `LLM_REQUEST_TIMEOUT_MS` (5 minutes by default) and retry only through `MAX_RETRY_ATTEMPTS`.
- A reply cut off at the completion token limit with no content was retried as "no content" with the same budget, instead of splitting the segment batch or re-chunking. Truncation is now detected first on every path, and a truncated frontmatter reply stops retrying like the other two.
- Post-translation guards ran before the final cleanup, so when the model's reply opened with a preface such as "Here is the translation:", reviewer notices could point one line away from the text in the draft. Guards now check the exact text that ships.
- On OpenRouter, the full-body translation fallback sized its chunks for `MAX_TOKENS` instead of the model's own completion limit, so a page could be sent in pieces too large to translate within one reply. It now chunks for the same limit as segment batches and `max_completion_tokens`.

## [0.5.2] - 2026-12-22

### Fixed

- `pt-br` drafts could translate the product name "React Compiler" and wrote "Solução de Problemas" with a capital P, against the locale's sentence-case headings. The prompt now keeps "React Compiler" in English and no longer asks for the capital P.

## [0.5.1] - 2026-12-18

### Changed

- Segment batches for one file are translated in parallel instead of one after another, within the existing `MAX_LLM_CONCURRENCY` and `LLM_MAX_REQUESTS_PER_MINUTE` limits. The largest smoke fixture now translates in about 3 minutes instead of about 15, and a `quick` smoke job takes about 6 minutes instead of 16–20.
- Lint fails on functions with a cyclomatic complexity above 20 (ESLint `complexity`).

### Fixed

- A run stopped mid-way by the circuit breaker or an LLM account limit no longer leaves out the pull requests it already opened from the translation-progress issue. The comment is now posted with the results so far before the run fails, so the next run no longer reports those pull requests as reused.
- A translation pull request a maintainer approved and then commented on is no longer treated as unapproved, which could close it as not translated. Comment-only reviews no longer replace an earlier approval; a later request for changes or a dismissal still does.

## [0.5.0] - 2026-12-17

### Changed

- A run that hits an LLM account limit (no credit, a spent key limit, the daily free-model quota or an invalid API key) now stops after that file and names the cause in the step summary, instead of failing up to 4 more files before the circuit breaker stopped it with "consecutive failures exceeded threshold".

### Fixed

- Segment translations no longer lose the rest of a sentence at a quoted word. When the model copied an unescaped `"` into its JSON reply, the string closed early and the text after it was dropped, while the reply still parsed (seen in pt-br with Nemotron 3 Ultra, in prose and code comments). Straight double quotes in a segment are now sent as curly quotes, which can't close a JSON string, and turned back into straight quotes in the translation. A segment that still comes back cut is requested once more before it's kept.
- The step summary under-reported tokens and cost on files that needed recovery: segment batch calls whose output was thrown away (a batch later split, retried or replaced by full-body translation) were left out. Every call now counts toward the totals.
- A model reply with no `choices` (OpenRouter can return an `error` object with HTTP 200, for example after an upstream timeout) no longer fails the file, or the startup connectivity check, on the first attempt. It used to crash with `TypeError: undefined is not an object (evaluating 'completion.choices[0]')`, which skipped the retry policy. It now raises a `NO_CONTENT` error that is retried and logs the provider's error.
- Translated code comments no longer turn into broken code when the model drops the comment marker. A `//` line came back as plain text inside a `js` example (seen in pt-br with Nemotron 3 Ultra). The marker of the source comment (`//`, or `/*` and `*/`) is now put back.
- Segment translations no longer come back wrapped in quote marks the source doesn't have. The model sometimes returned a whole paragraph or code comment as `«...»` (seen in ru with Nemotron 3 Ultra), which in a code comment broke the example. The outer quotes are now removed when the source isn't quoted.

## [0.4.0] - 2026-12-10

### Added

- **Breaking (fork operators):** The scheduled poll only translates locales with `"scheduled": true` in `.github/locales.json`. Rows without the field are off. Both bundled locales ship with `false`. Manual runs ignore the flag.
- Translation runs process at most `MAX_FILES_PER_RUN` files (default `3`), refreshes of open PRs first, then new files in path order. Once `MAX_OPEN_TRANSLATION_PRS` translation PRs are open (default `10`), runs stop opening new PRs but keep refreshing open ones. `0` removes either limit, and targeted `file_path` runs ignore both.
- When a run leaves files for later or a file fails, `workflow.yml` keeps `UPSTREAM_SHA_<LANG>` unchanged, so the next poll dispatches another run.
- Each translation job writes a step summary: file counts and backlog, PRs opened and updated, tokens and cost, failed files with their errors, advisory guard counts, PAT fallbacks and discovery fail-opens, and open translation PRs waiting on requested changes. It's written even when the run stops early, and failed files and fail-opens also show as warning annotations.

### Changed

- A newer translation run for a locale now waits for the one in progress instead of cancelling it mid-commit (`cancel-in-progress: false`).

## [0.3.2] - 2026-11-27

### Fixed

- A transient LLM rate limit or provider error at startup no longer fails the run: the connectivity check now follows `MAX_RETRY_ATTEMPTS`. Invalid credentials, exhausted credit and a spent daily free-model quota still stop it right away.
- Refreshing an open translation pull request could delete its head branch, leaving it approved but unmergeable. The runner now translates first and moves the branch to the finished commit in one forced update. A failed or no-op translation leaves the branch alone, and cleanup (after a failed file or on SIGINT) never deletes a branch with an open pull request.

## [0.3.1] - 2026-11-24

### Changed

- Updated `p-queue` to v10, `eslint-plugin-jsdoc` to v65 and `type-fest` to v6.
- LLM requests cap output with `max_completion_tokens` instead of the deprecated `max_tokens`. Providers behind a custom `LLM_API_BASE_URL` must accept the newer field.
- `full` smoke runs skip `describing-the-ui.md` for locales other than `pt-br`, because the fixture is already in Portuguese and could never pass.

### Fixed

- `<ConsoleBlock>` and `<ConsoleLogLine>` messages stay in English, matching what the runtime prints, instead of being partly translated by the model or rewritten by `ru` terminology repairs.
- Code comments in fences with line highlights and no space (`js{2-3}`) are now translated like those in other fences.
- The `fenceFunctionIdentifiers` advisory no longer fires on the word "function" in code comments.
- Drafts no longer keep English word order around inline code, links and emphasis ("uma `return` instrução condicional" is now "uma instrução `return` condicional"): the paragraph or heading is translated as one segment. If the model damages the markup, it falls back to split segments.
- A run stops calling the LLM for a file as soon as the account is out of credit or the API key reaches its spending limit, instead of retrying every call.
- Error logs no longer include HTTP headers or request and response objects from LLM and GitHub API errors.
- A non-integer `MAX_LLM_CONCURRENCY` (such as `2.5`) now fails environment validation with the variable named, instead of crashing at startup with a raw `p-queue` v10 error.
- pt-br pull requests no longer show a bogus "Termos Server/Client Component em inglês" advisory for `React Server Components`, which the pt-br rules keep in English. The `englishServerClientTerms` guard now runs only for the `ru` locale, and the Russian retry hint can no longer reach pt-br prompts.
- The `englishServerClientTerms` advisory on `ru` pull requests now points at the real line and shows the matched line, instead of `L1` with the guard hint text. It ignores console output, which stays in English.

## [0.3.0] - 2026-11-23

### Added

- **Breaking (fork operators):** Scheduled translation from `poll.yml` is opt-in via the `SCHEDULED_TRANSLATION_ENABLED` repository variable, which must be exactly `true`. When unset, polls still run but do not start translation. The `dry_run` input is unchanged, and manual `workflow.yml` dispatch is not gated.
- `poll.yml` writes a step summary listing changed locales, upstream SHAs, and whether translation was dispatched or gated off (and why), via the new `ci:poll-gate` script.
- `poll.yml` calls the workflow `enable` API on every run so GitHub's 60-day inactivity timer for scheduled workflows is reset.

### Changed

- The Bun version is now read from the root [`.bun-version`](./.bun-version) file by `setup-bun-deps` via `bun-version-file`. The `bun-version` inputs on `setup-bun-deps` and `run-workflow-smoke` and the `bun-version: ${{ vars.BUN_VERSION }}` lines in workflows are removed. The `BUN_VERSION` repository variable is no longer read; repository owners can delete it.
- CI now runs on Bun `1.4.4` (was `1.3.14`).
- `setup-bun-deps` caches Bun's package cache (`~/.bun/install/cache`) instead of `node_modules` and always runs `bun install --frozen-lockfile`, so a stale restored `node_modules` can no longer hide dependencies missing from `bun.lock`.
- `smoke.yml` and `workflow.yml` jobs set explicit `timeout-minutes` (smoke 120, prepare-matrix 10, translation 240).
- Updated `openai` SDK to v7 (supersedes Dependabot #79 without its TypeScript 7 runtime bump). The only v7 breaking change is a Node.js 22 floor; the app runs on Bun and uses Chat Completions only.
- Updated `eslint-plugin-jsdoc` to v64 (ESM-only, Node.js `^22.22.2 || >=24.15.0` for tooling); no lint rule changes needed.
- Dependabot uses the `bun` ecosystem so update PRs include `bun.lock`, ignores `typescript` majors (the runtime needs the TypeScript 6 compiler API; `tsc` 7 comes from `@typescript/native`), and groups only minor/patch updates so each major arrives as its own PR.

### Fixed

- Scheduled `poll.yml` runs now actually start translation for changed locales: `workflow.yml` picks the matrix from `matrix_json` (new `ci:select-matrix` script) instead of `github.event_name`, which in a called workflow is the caller's event and never `workflow_call`. A supplied `matrix_json` that is invalid or empty now fails the job instead of silently skipping `Sync & Translate`.
- `workflow.yml` translation and the `run-workflow-smoke` action (used by `ci.yml` and `smoke.yml`) pass `LLM_MAX_REQUESTS_PER_MINUTE`, `MASK_VERBATIM_LARGE_FENCES`, and `MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS` from GitHub Environment variables through to the app; they were previously ignored in Actions.
- Blank `LLM_MAX_REQUESTS_PER_MINUTE`, `MASK_VERBATIM_LARGE_FENCES`, and `MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS` fall back to schema defaults (a blank min-token value no longer fails validation), and `MASK_VERBATIM_LARGE_FENCES=false` now parses as `false` instead of `true`.
- `LOG_TO_CONSOLE` and `GITHUB_ACTIONS` also treat blank values as unset, and the test-environment `LOG_TO_CONSOLE` default is now a real `false` instead of the truthy string `"false"`.
- `@eslint/js` is now a declared dev dependency: `eslint.config.ts` imports it, but ESLint 10 no longer installs it, so a clean `bun install` failed `lint` and `type-check`. Environment validation errors now carry the original Zod error as `cause` (ESLint 10 `preserve-caught-error`).

### Security

- Workflows pass `inputs.file_path`, `inputs.langs`, `matrix.*`, and the resolved target path to `run:` scripts through `env:` instead of inline `${{ }}` interpolation, hardening against script injection.
- `ci.yml` drops the unused top-level `actions: write` permission (now `contents: read` only).

## [0.2.17] - 2026-07-20

### Changed

- **Breaking (contributors):** Locale modules use a role-based layout under `src/app/locales/`: each locale ships `locale.ts`, `rules.ts`, and a `repairs/` module set (`constants.ts`, `definition.ts`, `index.ts`); shared `repairs/` infrastructure and a single `registry.ts` register definitions (`LocaleService` resolves from there; `services/locale/` remains a re-export).
- Post-assembly mechanical cleanup also removes spurious whitespace between markdown links and trailing punctuation (for example `[label](url) ,` → `[label](url),`).

## [0.2.16] - 2026-07-15

### Added

- Advisory `englishServerClientTerms` guard surfaces English Server/Client Component product terms left in translated prose on translation pull requests.
- Russian locale mechanical repairs fix prod-validated calques, English Server/Client Component terms left in Russian prose, and common missing `ё` spellings outside fenced and inline code.

### Changed

- Segment and frontmatter batch prompts use optional `rules.segmentSpecific` when defined, adding batch context and omitting full-document instructions (such as MDN URL rewrites) that do not apply to isolated segment snippets.
- Russian locale prompt rules expand style and semantic guidance: formal `вы`, `ё`, guillemets, `бандлер`, lowercase server/client component phrasing, and calque avoidance for terms like `null prototype` and `client-marked code`; loanword, RichTextEditor dependency, and instrumental-case guidance were refined in a follow-up pass.
- Russian locale mechanical repairs add RichTextEditor dependency phrasing, instrumental-case fixes after Server/Client swaps, link-label localization, English prose leak cleanup, and duplicated `_не_` emphasis repair.

## [0.2.15] - 2026-07-15

### Added

- Translation and smoke CLIs accept `--model` to override `LLM_MODEL` for a single local run.
- Manual `smoke.yml` dispatch accepts an optional `files` input (comma-separated fixture basenames) to smoke specific fixtures instead of a profile.
- `ci:smoke` accepts `--out-dir`/`-o` and `SMOKE_OUTPUT_DIR` to override the reviewable output directory.

### Changed

- `setup-bun-deps` coalesces an empty `BUN_VERSION` to `1.3.14`; workflows no longer duplicate that default in YAML.
- `smoke.yml` `lang` dispatch choices are checked against `.github/locales.json` in CI.
- Blank GitHub Environment values for `LLM_MODEL` and `REPO_*` fall back to schema defaults instead of passing through as empty strings.
- CI smoke jobs upload `artifacts/smoke/` on every run (not only on failure), matching manual `smoke.yml` dispatch.
- `bun run lint` now lint-checks `.github` YAML with `eslint-plugin-yml` and validates workflows with `actionlint`.
- Workflow smoke writes to gitignored `artifacts/smoke/` and uploads that tree as a standard zip artifact so `gh run download` works without a tarball workaround.
- Locale definitions live under `src/app/locales/<lang>/locale.ts`; production-validated locale mechanical repairs register in `repairs.ts` and run after shared post-assembly cleanup.
- Translated markdown is mechanically cleaned after assembly: MDN docs links use the target locale slug (`ru`, `pt-BR`), echoed `'use client'` guillemet duplicates and corrupted `_output_` emphasis regressions are repaired, common segment spacing regressions (inline code, link labels, headings) are repaired, and trailing newlines match the source file.
- Markdown link advisory guards treat MDN locale rewrites as equivalent to the source `en-US` URLs so mechanical MDN repairs do not flood PR bodies with false positives.

## [0.2.14] - 2026-07-13

### Added

- Manual `workflow.yml` dispatch accepts an optional `llm_model` input that overrides the selected GitHub Environment `LLM_MODEL` when set.

### Changed

- Translation PR bodies and progress comments now describe bot output as **drafts** for locale contributors, advise manual validation before merge, and explain how to fix issues (PR to the fork branch or request changes on the bot PR). Maintainer wiki copy mirrors the same framing.

### Fixed

- `bun run type-check` keeps using TypeScript 7 via `@typescript/native` while the runtime stays on TypeScript 6 for programmatic fence parsing after the production dependency bump.

## [0.2.13] - 2026-07-09

### Added

- Manual `smoke.yml` dispatch accepts an optional `llm_model` input that overrides the selected GitHub Environment `LLM_MODEL` when set.

### Changed

- README and package metadata now describe the project as drafting translation pull requests for locale contributors, not as an automatic translation service.

## [0.2.12] - 2026-07-07

### Changed

- Russian translation prompts now steer idiomatic English phrases toward natural Russian (for example `null prototype`, `client-marked code`, Server Component defaults, latency and rendering calques, and `tree graph` alt text) so regenerated `ru` pages read less like word-for-word machine translation.
- ESLint requires a blank line before each JSDoc block that follows another member, including single-line property docs on interfaces and types.

### Fixed

- `verifyLLMConnectivity()` no longer fails on providers that require at least 16 output tokens; `CONNECTIVITY_TEST_MAX_TOKENS` is raised from 5 to 32.
- OpenRouter LLM API errors log parsed `providerMetadata` and nested `providerMessage` text instead of stringified JSON blobs.

## [0.2.11] - 2026-07-06

### Added

- Targeted file re-translation: pass `--file` / `-f` locally, set `TRANSLATION_FILE_PATHS`, or use workflow `file_path` on manual dispatch to limit a run to specific `src/**/*.md` paths and refresh an open translation pull request in place instead of skipping it.
- Manual `smoke.yml` dispatch accepts an optional `lang` input (default `pt-br`) to run real-LLM workflow smoke for a chosen configured locale.

### Changed

- Manual targeted workflow runs skip recording the upstream locale SHA so a single-file refresh does not advance the poll baseline.
- CI real-LLM smoke runs only on pull requests, not on pushes to `main` or `dev`, so post-merge workflow failures no longer block the default branch when translator changes land without a fresh PR gate.

## [0.2.10] - 2026-07-02

### Added

- Optional `fork_owner` on each `.github/locales.json` row overrides the workflow default fork owner when poll or manual matrix builds translation jobs.
- CI runs a real-LLM workflow smoke gate once per configured locale before merging changes under `src/app/services/translator/`, `src/app/services/runner/`, or `src/app/locales/`; `ci:smoke` accepts `--lang` to target a specific locale instead of the `pt-br` default.
- `run-workflow-smoke` composite action shares the checkout, dependency setup, and `ci:smoke` invocation between the CI gate and the manual `smoke.yml` dispatch.

### Removed

- Automated maintainer remediation: the runner no longer re-translates open pull requests from `CHANGES_REQUESTED` review text or posts remediation comments; maintainers edit the branch manually. Open PRs with pending reviews are still treated as workflow-complete when in sync and translated.

### Changed

- CI smoke gate requires only the default `pt-br` locale before merge; other configured locales run as optional jobs that do not block the workflow. Smoke jobs cap at 120 minutes.
- Discovery retries transient GitHub errors during pull-request validity checks before fail-open inclusion, and unexpected CLD failures after retries now stop the workflow instead of silently scheduling extra translation work; empty, short, or unidentifiable content still counts as not translated.
- GitHub file content, pull request, and translation-progress issue operations now live in dedicated modules composed by `GitHubService`; branch cleanup hooks bind directly to the pull request module.
- Translation batch processing now delegates per-file work to dedicated branch, pull request, and file processor modules while the batch manager keeps batching and the consecutive-failure circuit breaker.
- File discovery logs a per-run `failOpen` summary (PR validity errors, empty or short content, unreliable CLD identification) so operators can see how often uncertain paths schedule extra translation work.
- LLM translation calls share one queued retry executor so full-body, frontmatter-batch, and segment-batch paths handle rate limits and API errors consistently.
- GitHub content and default-branch lookups share one API helper; pull request file listing retries use the same Octokit `withRetry` policy as other API calls.
- Legacy full-body and chunked markdown translation now live in a dedicated service; segment-batch failures no longer fall back on auth, quota, or non-splittable errors.
- Advisory validation PR details reuse the same frontmatter and heading detection as post-translation guards instead of parallel regex logic.
- Locale advisory guard labels share one resolver factory across `pt-br` and `ru`.
- PR reviewer-warning formatting now lives under `comment-builder` with the other GitHub comment utilities.
- Shared app utilities split markdown path filtering, GitHub URL builders, and rate-limit detection into topic modules while keeping `@/app/utils` exports stable.
- Fork synchronization uses the fork repository default branch instead of assuming `main`.
- Concurrent `translateContent` calls on the shared translator service no longer share per-file LLM usage or translation-path state.
- Language-detector tag stripping and JSX static-text link analyzers use linear scans instead of nested-regex patterns that could backtrack on near-valid upstream markdown.
- Segment batches pack at most 20 prose segments per LLM request (down from 40), reducing structured JSON parse failures and split retries on segment-heavy pages.
- Russian translation rules explicitly call out the `ё` letter, guillemet quotation marks («»), the `бандлер` glossary term, lowercase `серверные`/`клиентские компоненты` casing, and named MDN built-in type pages, addressing reviewer feedback on generated Russian pull requests.
- Quick `ci:smoke` profile drops the segment-heavy `invalid-hook-call-warning.md` fixture so pre-merge runs finish sooner.
- Translation and smoke workflow jobs no longer set `timeout-minutes`, so long locale runs are not cut off at the previous two-hour caps.
- Segment batch failures from truncated output, id mismatch, or malformed JSON now split the batch on the first error instead of repeating the same LLM call through `p-retry`, reducing wasted retries and LLM cost.
- Manual `smoke.yml` dispatch selects fixtures by profile only; the `files` input is removed.
- GitHub Actions smoke packs `.out/` into `artifacts/smoke/<profile>-<run_id>.tar.gz` before upload (because `upload-artifact` skips hidden dot-directories) and uses `archive: false` so downloads extract with one `tar -xzf`, not zip then tar.
- `ci:smoke` artifact capture writes `pull-request.md` when the runner refreshes an open pull request, not only on new PR creation.
- Advisory validation on translation pull requests inlines the guard id and violation tally on each `###` heading, uses `####` line anchors one level below, and fences violation snippets in `markdown` code blocks so sample headings do not render as PR content.
- Release history bullets rewritten for outcome-first, reader-facing prose.

### Fixed

- Workflow smoke sets `TARGET_LANGUAGE` from the locale input before `ci:smoke` starts, and CLI override bootstrap no longer loads env validation early, so non-default locale smoke runs use the correct translation rules.
- Segment-batch and frontmatter-batch LLM calls with provider `finishReason: "error"` now fail like full-body calls instead of accepting malformed provider output.
- GitHub integration logs only safe error fields (`message`, `status`, `code`, `name`) so Octokit request headers are not written to workflow logs.
- Consecutive translation failures now halt the workflow once the circuit-breaker threshold is reached instead of continuing through remaining files.
- Upstream tree paths containing `..`, backslashes, or paths outside `src/<segment>/.../*.md` are rejected before fetch or commit.
- Full-body LLM calls with provider `finishReason: "error"` no longer pass as success; truncated or malformed output fails and retries instead of reaching guards with misleading `contentRatio` blocks.
- Glued inline code, MDX slug comments, and adjacent markdown links are repaired before advisory validation so those mechanical spacing regressions no longer surface as `mdxSpacing` reviewer notices on translation pull requests.
- Blank `TARGET_LANGUAGE` or `SOURCE_LANGUAGE` from GitHub Actions or `.env` no longer fails validation; empty values default to `pt-br` and `en`.
- Translation pull request conflict notices no longer claim the previous PR was closed when the runner refreshes the branch in place.
- CI per-locale smoke gate jobs no longer inherit the 15-minute workflow timeout that cancelled in-progress `quick` runs.

## [0.2.9] - 2026-06-22

### Added

- Post-translation validation now blocks PRs when heading syntax, heading count, or MDX slug comments (`{/*slug*/}`) drift from the source; additional advisory checks cover MDX spacing, sentence-case headings, and extra markdown links.
- Upstream refresh and maintainer-remediation runs reuse the open translation pull request and branch instead of closing and recreating them.
- `ci:smoke` runs the full translation workflow against real LLM calls with mocked GitHub (`quick`, `workflow`, and `full` profiles); [`.github/workflows/smoke.yml`](./.github/workflows/smoke.yml) supports manual dispatch.

### Changed

- Segment reinsert no longer glues prose, links, or slug comments: boundary whitespace is preserved during cleanup.
- Segment batches are smaller (40 items max) and cap estimated JSON completion tokens to reduce truncation.
- Translation PR advisory warnings use GitHub-style `L{N}` / `L{N}-L{M}` line anchors, grouped in `<details>` sections per guard.
- Russian translation PR bodies label all advisory and structural guard findings (parity with `pt-br`).

### Fixed

- Translated headings no longer get duplicated `##` markers when the model echoes markdown syntax in heading text.
- Maintainer remediation keeps an open pull request when an approved review is already present (no unnecessary branch close).

### Removed

- Gitignored local `smoke-llm` script; use tracked `ci:smoke` instead.

## [0.2.8] - 2026-06-16

### Added

- Markdown body translation runs segment-by-segment by default (prose, link labels, fence comments, and MDX string attributes), with automatic fallback to full-document translation when parsing or batching fails.
- Segment batch failures retry only missing segments (up to three rounds) before wider fallback.

### Changed

- Maintainer remediation follows unresolved `CHANGES_REQUESTED` pull request reviews after the latest runner commit; issue comments no longer invalidate open PRs. Review summaries and inline comments feed the re-translation prompt.
- Translation PR bodies open with a human-review notice, link the maintainer wiki in a `[!TIP]` callout, and group advisory warnings by validator in collapsible sections with per-violation diffs.
- Verbatim fence masking applies only on the legacy full-body fallback path.
- CI reports test coverage via `bun run test:coverage`.
- Legacy full-body translation APIs (`extractSegments`, `buildMarkdownDocumentSystemPrompt`, `translateWithChunking`) are deprecated; used only by fallback.

### Fixed

- MDX-heavy pages stay on the segment path: extraction no longer runs on masked placeholder text from `MASK_VERBATIM_LARGE_FENCES`.

### Removed

- Exploratory segment spike modules and their production exports.

## [0.2.7] - 2026-06-05

### Added

- Post-translation validation blocks PRs when static JSX demo text inside fenced code is translated; advisory findings ship on the PR with maintainer-facing hints.
- Blocking vs advisory guard outcomes are separated: only `contentRatio` and `nonEmptyContent` stop the workflow; other guard failures still open or update the PR with warnings.
- Per-file and run-level LLM usage totals (tokens and OpenRouter cost when available).

### Fixed

- Maintainer-feedback PR checks work on Octokit v22 (discovery and batch no longer fail with `route.endpoint is not a function`).

### Changed

- Maintainer-feedback re-translations refresh the open pull request body, including advisory guard hints.
- Post-translation validation uses a single LLM pass; guard failures no longer trigger extra LLM retries.
- `markdownLinksPreserved` and `fenceFunctionIdentifiers` list every violation in PR hints (no arbitrary caps).
- Translation PR bodies drop operator stats blocks; model, token, and ratio metadata log at `debug` when the PR is built.
- Translation-progress issue comments separate **created** and **updated** pull requests.
- Translation workflow concurrency is per matrix locale: a new run cancels only the in-flight job for that locale.
- Poll workflow no longer cancels an in-progress upstream SHA check when another poll starts on the same ref.
- GitHub Actions: `actions/cache` v5; CI Bun default `1.3.14` (override with `BUN_VERSION`).
- Wiki: locale onboarding checklist, concurrency policy, and parallel matrix capacity guidance.

### Removed

- `git-cliff`, `cliff.toml`, and `release:draft`; releases use curated `## [Unreleased]` entries only.
- Guard-driven LLM retry hints from translation attempt context and prompts.

## [0.2.6] - 2026-06-04

### Added

- Open translation PRs are invalidated and re-translated when a maintainer comments after the latest runner commit; feedback is included in the LLM prompt on the existing branch.
- `pt-br` locale rules: fenced-code policy, maintainer terminology, sentence-case headings, and link preservation.
- Post-translation guards for markdown link integrity and content length ratio (70%–140% of source).

### Fixed

- Unknown `TARGET_LANGUAGE` values fail fast instead of silently falling back to `pt-br`.
- Language detection respects per-instance source and target configuration.

### Changed

- CI enforces parity between `.github/locales.json` and registered locales.

## [0.2.5] - 2026-06-02

### Changed

- Dependabot targets `dev` instead of `main`.
- Updated `p-retry`, GitHub Actions (`checkout`, `create-github-app-token`, `upload-artifact`), and dev tooling (`eslint` 10, `typescript` 6, `typescript-eslint` 8.60).

### Fixed

- Bun test preload path in `bunfig.toml` after dependency upgrades.

## [0.2.4] - 2026-06-02

### Changed

- Clearer prose in `README.md`, `CONTRIBUTING.md`, and `SECURITY.md` (colons and plainer link text replace em-dash glue).

## [0.2.3] - 2026-06-02

### Added

- Content-ratio post-translation guard with retry metadata on translation PRs.
- Release tooling (`release:prepare`) and `release.yml` to tag and publish on merge to `main`.

### Changed

- Translation-progress comments link to the workflow run and release.

### Fixed

- Polled matrix JSON passes correctly through `workflow.yml`.
- Blank OpenRouter metadata env vars no longer fail validation.

## [0.2.2] - 2026-06-01

### Added

- `setup-bun-deps` composite action and `ci:verify-changelog`.
- Translation CLI flags for matrix locale and fork/upstream repos (`--lang`, fork/upstream flags).
- Workflow job timeouts; log artifacts retained 30 days.
- GitHub Sponsors, Dependabot, issue forms, PR template, `CODEOWNERS`, and `CODE_OF_CONDUCT.md`.

### Changed

- Locale registry renamed to `.github/locales.json`.
- Workflows use composite setup, shallow checkout, CLI-driven matrix, and step-scoped secrets.
- Poll jobs can invoke reusable workflows (`actions: write`).
- Translation workflow concurrency groups by event and ref.
- `README.md` adds tagline, badges, How it works, and Sponsor section.

## [0.2.1] - 2026-05-31

### Changed

- Changelog and docs link to the project wiki instead of gitignored local paths.

## [0.2.0] - 2026-05-31

### Added

- Upstream SHA polling runs translation only when `reactjs/<lang>.react.dev` changes ([`poll.yml`](./.github/workflows/poll.yml), [`locales.json`](./.github/locales.json), `ci:poll-upstream`, `ci:resolve-matrix`).
- Repository variables `UPSTREAM_SHA_<LANG>` update after each successful locale job.
- [Project wiki](https://github.com/NivaldoFarias/translate-react/wiki) for workflow, configuration, codebase layout, and maintainer guidance.

### Changed

- Translation workflow is reusable (`workflow_call`); matrix rows come from the locale registry.
- **Breaking (contributors):** source layout under `src/app/`, `src/ci/`, and `src/shared/` with import boundaries; env schemas and `ci:*` entry scripts moved accordingly.
- `README.md`, `CONTRIBUTING.md`, and `SECURITY.md` point to the wiki; env tables removed from the README.
- Translation PR bodies link to the maintainer wiki page.

### Removed

- `ci:smoke-llm` script (use integration tests or later `ci:smoke`).
- In-repo `docs/WORKFLOW.md`, `docs/ARCHITECTURE.md`, and `docs/PROJECT_STRUCTURE.md` (superseded by the wiki).

## [0.1.30] - 2026-05-26

### Added

- Pluggable post-translation validation (frontmatter, headings, fence identifiers, non-empty content).
- Translator pipeline split into focused services (LLM client, prompt builder, pipeline manager, markdown helpers).
- Truncated LLM completion detection for safer retry handling.

### Changed

- Module layout under `src/` with runner `workflow/`, translator `chunking/`, and shared workflow types decoupled from runner imports.
- GitHub token scope failures surface as `InsufficientPermissions`.
- Docs updated for the new layout.

## [0.1.29] - 2026-05-19

### Added

- Skip re-translation when an open `translate/…` PR is in sync and already in the target language.
- Translation-progress issue comments list only PRs opened in the current run.
- Locale-aware progress comment prefixes for `pt-br` and `ru`.

### Changed

- File discovery validates each path individually instead of bulk PR file-list mapping.
- `translate/…` branches reset to a single commit before re-translating; valid open PRs are reused without re-translation.
- Translation-progress comments show branch or tag ref and linked workflow run.
- Actions workflow passes `github.ref` and `github.ref_name` into the translation step.

## [0.1.28] - 2026-05-18

### Added

- Frontmatter `description` translates in one structured LLM call (`title` stays unchanged).
- Body spacing preserved after frontmatter merge.

### Changed

- Language detection applies minimum length to cleaned prose before CLD.
- Already-translated files cache detected language during discovery.
- Shorter conflict notice copy in translation PR bodies.
- Actions checkout uses `github.ref`; `tool_ref` dispatch input removed.
- `LOG_TO_CONSOLE` enables pretty logging in all environments.

### Fixed

- Source markdown reads from upstream default branch, not fork blob tips (prevents re-translating existing fork content as input).
- Discovery retries unreliable PR file lists; skips translate/commit when a mergeable open PR already exists.

## [0.1.27] - 2026-05-18

### Fixed

- Missing `[0.1.26]` release footer link in `CHANGELOG.md`.

## [0.1.26] - 2026-05-18

### Added

- Translation PR bodies show model, metric footnotes, and a feedback tip.
- Feedback links resolve to the runner new-issue chooser.

### Changed

- Chunk translation always runs in parallel; `CHUNK_TRANSLATION_MODE` env var removed.

## [0.1.25] - 2026-05-18

### Added

- `smoke:llm-workflow` script: one-shot real-LLM run with mocked GitHub; artifacts under `.out/`.
- `hydrateRoot.md` fixture for integration and smoke runs.

### Changed

- Document source language is detected once on full-file markdown before chunking, improving prompt accuracy.
- CLD failures log a warning and default to `"en"` for prompts.
- Smoke script and integration tests share fixture loading and in-memory GitHub wiring.

## [0.1.24] - 2026-05-13

### Added

- `CHANGELOG.md`, `CONTRIBUTING.md`, and `SECURITY.md`.
- CI verifies `CHANGELOG.md` matches `package.json` version.
- OpenRouter model metadata sizes chunk inputs and aligns `max_tokens` with provider caps.

### Changed

- OpenRouter defaults documented in README.
- Actions Bun default `1.3` (override with `BUN_VERSION`).
- Unused `TOKEN_COUNT_MODE` and `LOG_MAX_STRING_LENGTH` env defaults removed.

### Fixed

- README `MAX_RETRY_ATTEMPTS` default matches runtime (`3`).

[0.6.0]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.6.0
[0.5.2]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.5.2
[0.5.1]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.5.1
[0.5.0]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.5.0
[0.4.0]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.4.0
[0.3.2]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.3.2
[0.3.1]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.3.1
[0.3.0]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.3.0
[0.2.17]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.17
[0.2.16]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.16
[0.2.15]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.15
[0.2.14]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.14
[0.2.13]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.13
[0.2.12]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.12
[0.2.11]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.11
[0.2.10]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.10
[0.2.9]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.9
[0.2.8]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.8
[0.2.7]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.7
[0.2.6]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.6
[0.2.5]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.5
[0.2.4]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.4
[0.2.3]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.3
[0.2.2]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.2
[0.2.1]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.1
[0.2.0]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.2.0
[0.1.30]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.30
[0.1.29]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.29
[0.1.28]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.28
[0.1.27]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.27
[0.1.26]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.26
[0.1.25]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.25
[0.1.24]: https://github.com/NivaldoFarias/translate-react/releases/tag/v0.1.24
