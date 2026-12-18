# translate-react

Drafts translations of `react.dev` pages into pull requests on locale forks, for human reviewers to finish and merge.

## Language

**Draft**:
A translation pull request opened by the bot on a locale fork. It is a starting point for a human reviewer, never a merge-ready translation.
_Avoid_: Translation PR (when it implies "done"), final translation

**Smoke run**:
A run of the real translation pipeline with a real LLM against fixture pages, with GitHub mocked. It produces drafts to inspect, but opens nothing.
_Avoid_: Dry run, test run

**Segment batch**:
A group of up to 20 prose segments from one page, sent to the LLM in a single structured request. When the reply is unusable (truncated, invalid JSON, dropped or rewritten ids), the batch is split or retried before the page falls back to full-body translation.
_Avoid_: Chunk (that's a slice of the full-body fallback path)

**Readiness gate**:
The quality bar that full-profile smoke runs must clear for each locale before scheduled translation can be enabled. Reviewers judge whether the drafts are acceptable, not just whether the run passed.
_Avoid_: Green smoke, passing run

**Circuit breaker**:
Stops a run after `MAX_CONSECUTIVE_FAILURES` files fail in a row, for failures that might be file-specific or transient (bad output, provider outage).
_Avoid_: Kill switch

**Run-fatal error**:
An LLM account error that every later file in the run would hit too: no credit, a spent key limit, the daily free-model quota or a rejected API key. The run stops after the file that hit it, without waiting for the circuit breaker.
_Avoid_: Fatal error (too broad), quota error (covers per-minute limits too)
