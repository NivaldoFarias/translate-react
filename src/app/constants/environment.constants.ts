import { homepage, name, version } from "@package";

import type { ReactLanguageCode } from "./react-translation.constants";

import { LogLevel, RuntimeEnvironment } from "./runtime.constants";

/**
 * Default LLM request timeout: 5 minutes.
 *
 * On 2026-12-23 the slowest successful segment batch on the free Nemotron model took just under
 * 5 minutes, while hung requests ran into the OpenAI SDK default of 10 minutes plus 2 SDK
 * retries, about 20 minutes per attempt, until smoke jobs hit their 120-minute timeout.
 */
const LLM_REQUEST_TIMEOUT_DEFAULT_MS = 300_000;

/** Default values and types for the application environment schema */
export interface EnvironmentSchemaDefaults {
	/** Active Node runtime environment */
	NODE_ENV: RuntimeEnvironment;

	/** Minimum Pino log level */
	LOG_LEVEL: LogLevel;

	/** GitHub API token for Octokit */
	GH_TOKEN: string;

	/** API key for the OpenAI-compatible LLM provider */
	LLM_API_KEY: string;

	/** Optional OpenAI project id request header */
	OPENAI_PROJECT_ID: string;

	/** Base URL for the LLM API */
	LLM_API_BASE_URL: string;

	/** Application title sent in outbound HTTP headers */
	HEADER_APP_TITLE: string;

	/** Application homepage URL sent in outbound HTTP headers */
	HEADER_APP_URL: string;

	/** Fork repository owner */
	REPO_FORK_OWNER: string;

	/** Fork repository name */
	REPO_FORK_NAME: string;

	/** Upstream repository owner */
	REPO_UPSTREAM_OWNER: string;

	/** Upstream repository name */
	REPO_UPSTREAM_NAME: string;

	/** Model id sent to the LLM provider */
	LLM_MODEL: string;

	/** Fallback model ids OpenRouter tries after `LLM_MODEL`; empty sends no `models` list */
	LLM_FALLBACK_MODELS: string[];

	/** Number of files processed per translation batch */
	BATCH_SIZE: number;

	/** Target translation locale code */
	TARGET_LANGUAGE: ReactLanguageCode;

	/** Source document locale code */
	SOURCE_LANGUAGE: ReactLanguageCode;

	/** Maximum completion tokens per LLM call */
	MAX_TOKENS: number;

	/** Whether Pino mirrors logs to stdout */
	LOG_TO_CONSOLE: boolean;

	/** Octokit request timeout in milliseconds */
	GH_REQUEST_TIMEOUT: number;

	/** LLM chat completion request timeout in milliseconds */
	LLM_REQUEST_TIMEOUT_MS: number;

	/** Maximum concurrent in-flight LLM requests */
	MAX_LLM_CONCURRENCY: number;

	/** Maximum p-retry attempts per LLM chat completion on transient API errors */
	MAX_RETRY_ATTEMPTS: number;

	/**
	 * When greater than zero, caps how many LLM requests may start per rolling minute across the process
	 * (via {@link https://github.com/sindresorhus/p-queue#intervalCap|p-queue} strict interval). Use for
	 * OpenRouter `free-models-per-min` and similar quotas. `0` disables interval limiting.
	 */
	LLM_MAX_REQUESTS_PER_MINUTE: number;

	/**
	 * When `true`, large fenced blocks become HTML comment placeholders before the LLM and are restored after.
	 */
	MASK_VERBATIM_LARGE_FENCES: boolean;

	/** Minimum estimated tokens (tiktoken) for a fence to be masked when `MASK_VERBATIM_LARGE_FENCES` is on */
	MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS: number;

	/** Comma-separated repository paths for targeted re-translation (`--file` / workflow `file_path`) */
	TRANSLATION_FILE_PATHS?: string;

	/** Files one translation run may process, refreshes included. `0` removes the cap. */
	MAX_FILES_PER_RUN: number;

	/** Open translation PRs at which a run stops opening new ones. `0` removes the ceiling. */
	MAX_OPEN_TRANSLATION_PRS: number;
}

/**
 * Placeholders for the environment schema.
 *
 * Most of these values are overridden by provided environment variables.
 *
 * @see {@link EnvironmentSchemaDefaults}
 */
export const ENV_PLACEHOLDERS = {
	REPO_FORK_OWNER: "nivaldofarias",
	REPO_FORK_NAME: "pt-br.react.dev",
	REPO_UPSTREAM_OWNER: "reactjs",
	REPO_UPSTREAM_NAME: "pt-br.react.dev",
	LLM_MODEL: "openai/gpt-oss-20b:free",
	LLM_FALLBACK_MODELS: [],
	LLM_API_BASE_URL: "https://openrouter.ai/api/v1",
	HEADER_APP_TITLE: `${name} v${version}`,
	HEADER_APP_URL: homepage,
	TARGET_LANGUAGE: "pt-br",
	SOURCE_LANGUAGE: "en",
	BATCH_SIZE: 1,
	GH_TOKEN: "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
	LLM_API_KEY: "sk-1234567890abcdefghijklmnopqrstuvwxyzABCDEF1234567890",
	OPENAI_PROJECT_ID: "",
	MAX_TOKENS: 8192,
	LOG_TO_CONSOLE: true,
	GH_REQUEST_TIMEOUT: 30_000,
	LLM_REQUEST_TIMEOUT_MS: LLM_REQUEST_TIMEOUT_DEFAULT_MS,
	MAX_RETRY_ATTEMPTS: 3,
	MAX_LLM_CONCURRENCY: 4,
	LLM_MAX_REQUESTS_PER_MINUTE: 0,
	MASK_VERBATIM_LARGE_FENCES: false,
	MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS: 120,

	/** pt-br has one active reviewer merging about one PR a day; 3 per run keeps a scheduled week reviewable. */
	MAX_FILES_PER_RUN: 3,

	/** Six pt-br drafts sat with changes requested for five months (2026-06 to 2026-11); 10 keeps the queue within one reviewer's reach. */
	MAX_OPEN_TRANSLATION_PRS: 10,
} satisfies Partial<EnvironmentSchemaDefaults>;

export const environmentDefaults: Record<RuntimeEnvironment, EnvironmentSchemaDefaults> = {
	[RuntimeEnvironment.Development]: {
		NODE_ENV: RuntimeEnvironment.Development,
		LOG_LEVEL: LogLevel.Debug,
		...ENV_PLACEHOLDERS,
	},
	[RuntimeEnvironment.Test]: {
		NODE_ENV: RuntimeEnvironment.Test,
		LOG_LEVEL: LogLevel.Debug,
		...ENV_PLACEHOLDERS,
		LOG_TO_CONSOLE: false,
	},
	[RuntimeEnvironment.Staging]: {
		NODE_ENV: RuntimeEnvironment.Staging,
		LOG_LEVEL: LogLevel.Info,
		...ENV_PLACEHOLDERS,
		BATCH_SIZE: 10,
	},
	[RuntimeEnvironment.Production]: {
		NODE_ENV: RuntimeEnvironment.Production,
		LOG_LEVEL: LogLevel.Warn,
		...ENV_PLACEHOLDERS,
		BATCH_SIZE: 10,
		LOG_TO_CONSOLE: false,
	},
};
