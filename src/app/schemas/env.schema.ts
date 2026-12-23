import { z } from "zod";

import type { EnvironmentSchemaDefaults } from "@/app/constants";

import {
	environmentDefaults,
	LogLevel,
	REACT_TRANSLATION_LANGUAGES,
	RuntimeEnvironment,
	TRANSLATION_GUIDELINES_CANDIDATES,
} from "@/app/constants";
import { createGithubTokenSchema } from "@/shared/schemas/github-token.schema";

const envDefaults = resolveEnvDefaults();

/** Environment configuration schema for runtime validation */
const envSchema = z.object({
	/** Node.js's runtime environment */
	NODE_ENV: z.enum(RuntimeEnvironment).default(envDefaults.NODE_ENV),

	/** Logging level for the application */
	LOG_LEVEL: z.enum(LogLevel).default(envDefaults.LOG_LEVEL),

	/** The GitHub Personal Access Token (optional in test environment) */
	GH_TOKEN:
		isTestEnvironment() ?
			createGithubTokenSchema("GH_TOKEN").optional()
		:	createGithubTokenSchema("GH_TOKEN"),

	/**
	 * Optional GitHub Personal Access Token for fallback authentication.
	 *
	 * Used when the primary token (GitHub App bot) receives 403 errors due to
	 * insufficient permissions. The fallback client automatically retries with
	 * this PAT when configured.
	 */
	GH_PAT_TOKEN: createGithubTokenSchema("GH_PAT_TOKEN").optional(),

	/** The OpenAI/OpenRouter/etc API key (optional in test environment) */
	LLM_API_KEY:
		isTestEnvironment() ?
			createGithubTokenSchema("LLM_API_KEY").optional()
		:	createGithubTokenSchema("LLM_API_KEY"),

	/** The forked repository's owner */
	REPO_FORK_OWNER: optionalEnvString(envDefaults.REPO_FORK_OWNER),

	/** The name of the forked repository */
	REPO_FORK_NAME: optionalEnvString(envDefaults.REPO_FORK_NAME),

	/**
	 * Upstream repository owner (`reactjs` for official React docs).
	 *
	 * Override in `.env` or GitHub Actions variable `REPO_UPSTREAM_OWNER` when testing
	 * (e.g. point PRs at your fork as the logical upstream for every matrix locale).
	 */
	REPO_UPSTREAM_OWNER: optionalEnvString(envDefaults.REPO_UPSTREAM_OWNER),

	/** Original repository name */
	REPO_UPSTREAM_NAME: optionalEnvString(envDefaults.REPO_UPSTREAM_NAME),

	/** The LLM model to use */
	LLM_MODEL: optionalEnvString(envDefaults.LLM_MODEL),

	/**
	 * Comma-separated fallback model ids, tried in order when `LLM_MODEL` returns an error.
	 *
	 * OpenRouter only: when set, every request carries OpenRouter's `models` list
	 * (`[LLM_MODEL, ...fallbacks]`) and OpenRouter moves to the next model on errors such as a 503
	 * or a rate limit. Empty (the default) sends requests without a `models` list.
	 *
	 * @example "z-ai/glm-5.3:free,google/gemini-3.1-flash-lite"
	 */
	LLM_FALLBACK_MODELS: z.preprocess(
		(value) => (Array.isArray(value) ? value.join(",") : emptyEnvValueToUndefined(value)),
		z
			.string()
			.optional()
			.transform((value) =>
				(value ?? "")
					.split(",")
					.map((model) => model.trim())
					.filter((model) => model.length > 0),
			),
	),

	/** The OpenAI/OpenRouter/etc API base URL */
	LLM_API_BASE_URL: z.url().default(envDefaults.LLM_API_BASE_URL),

	/** The OpenAI project's ID. Used for activity tracking on OpenAI. */
	OPENAI_PROJECT_ID: z.string().optional(),

	/**
	 * The URL of the application to override the default URL.
	 *
	 * Used for activity tracking on {@link https://openrouter.ai/|OpenRouter}.
	 */
	HEADER_APP_URL: optionalEnvUrl(envDefaults.HEADER_APP_URL),

	/**
	 * The title of the application to override the default title.
	 *
	 * Used for activity tracking on {@link https://openrouter.ai/|OpenRouter}.
	 */
	HEADER_APP_TITLE: optionalEnvString(envDefaults.HEADER_APP_TITLE),

	/** The number of items to process in each batch */
	BATCH_SIZE: z.coerce.number().positive().default(envDefaults.BATCH_SIZE),

	/**
	 * The target language for translation.
	 *
	 * Must be one of the {@link REACT_TRANSLATION_LANGUAGES|supported React translation languages}.
	 * GitHub Actions passes `matrix.lang` via `--lang` (see `.github/workflows/workflow.yml` and `translation-cli.util.ts`).
	 *
	 * @see
	 */
	TARGET_LANGUAGE: defaultEnvEnum(REACT_TRANSLATION_LANGUAGES, envDefaults.TARGET_LANGUAGE),

	/**
	 * The source language for translation and language-detector display names.
	 *
	 * Official React docs use English (`en`). That is the default. The translation workflow
	 * does not set this variable.
	 *
	 * @see {@link REACT_TRANSLATION_LANGUAGES}
	 */
	SOURCE_LANGUAGE: defaultEnvEnum(REACT_TRANSLATION_LANGUAGES, envDefaults.SOURCE_LANGUAGE),

	/** Maximum tokens to generate in a single LLM response */
	MAX_TOKENS: z.coerce.number().positive().default(envDefaults.MAX_TOKENS),

	/**
	 * Whether to enable console logging in addition to file logging.
	 *
	 * When `false`, logs are only written to files.
	 * Useful for reducing terminal clutter in debug mode while preserving detailed file logs.
	 */
	LOG_TO_CONSOLE: optionalEnvBoolean(envDefaults.LOG_TO_CONSOLE),

	/**
	 * Timeout for GitHub API requests in **milliseconds**.
	 *
	 * Prevents indefinite hangs on slow or stuck API calls. If a request exceeds this
	 * timeout, it will be aborted and throw an error.
	 */
	GH_REQUEST_TIMEOUT: z.coerce.number().positive().default(envDefaults.GH_REQUEST_TIMEOUT),

	/**
	 * Timeout for one LLM chat completion request in **milliseconds**.
	 *
	 * A request that runs longer is aborted and retried by the caller's retry policy, so a hung
	 * provider costs one timeout per attempt instead of the OpenAI SDK default of 10 minutes.
	 */
	LLM_REQUEST_TIMEOUT_MS: z.preprocess(
		emptyEnvValueToUndefined,
		z.coerce.number().int().positive().default(envDefaults.LLM_REQUEST_TIMEOUT_MS),
	),

	/** Maximum p-retry attempts per LLM chat completion on transient API errors */
	MAX_RETRY_ATTEMPTS: z.coerce.number().positive().default(envDefaults.MAX_RETRY_ATTEMPTS),

	/** Concurrency limit for LLM requests */
	MAX_LLM_CONCURRENCY: z.coerce.number().int().positive().default(envDefaults.MAX_LLM_CONCURRENCY),

	/**
	 * Caps how many LLM requests may **start** per rolling 60s window (strict sliding window via `p-queue`).
	 *
	 * Set to `0` to disable. For OpenRouter free models (`free-models-per-min`), use `15` or `16` and keep
	 * `MAX_LLM_CONCURRENCY` low (for example `1`). This does not affect OpenRouter's separate `free-models-per-day` cap.
	 */
	LLM_MAX_REQUESTS_PER_MINUTE: optionalEnvNumber(
		z.coerce.number().int().min(0).default(envDefaults.LLM_MAX_REQUESTS_PER_MINUTE),
	),

	/**
	 * Optional explicit filename for the translation guidelines file.
	 *
	 * When set, bypasses auto-discovery and fetches this specific file from the
	 * upstream repository root. Use when the repo's guidelines file doesn't match
	 * any of the common naming conventions in {@link TRANSLATION_GUIDELINES_CANDIDATES}.
	 *
	 * @example "GLOSSARY.md" // for pt-br.react.dev
	 * @example "TRANSLATION.md" // for ru.react.dev
	 */
	TRANSLATION_GUIDELINES_FILE: z.string().optional(),

	/**
	 * Optional comma-separated repository paths for targeted re-translation.
	 *
	 * When set, discovery limits processing to these paths and bypasses valid-pull-request
	 * skip logic so an open translation PR can be refreshed in place.
	 *
	 * @example "src/content/reference/rsc/use-client.md"
	 */
	TRANSLATION_FILE_PATHS: z.string().optional(),

	/**
	 * Files one translation run may process. Refreshes of open PRs count and go first,
	 * then new files in path order. `0` removes the cap. Targeted runs
	 * (`TRANSLATION_FILE_PATHS`) are exempt.
	 */
	MAX_FILES_PER_RUN: optionalEnvNumber(
		z.coerce.number().int().min(0).default(envDefaults.MAX_FILES_PER_RUN),
	),

	/**
	 * Open translation PRs (fork `translate/...` heads) at which a run stops opening new
	 * PRs. Refreshes of open PRs still run. `0` removes the ceiling. Targeted runs are exempt.
	 */
	MAX_OPEN_TRANSLATION_PRS: optionalEnvNumber(
		z.coerce.number().int().min(0).default(envDefaults.MAX_OPEN_TRANSLATION_PRS),
	),

	/**
	 * When enabled, fences at or above `MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS` become HTML
	 * placeholders before the LLM and are restored after. Prose inside those fences is not
	 * translated while masked.
	 */
	MASK_VERBATIM_LARGE_FENCES: optionalEnvBoolean(envDefaults.MASK_VERBATIM_LARGE_FENCES),

	/** `Tiktoken` threshold (same estimator as chunking) for treating a fence as verbatim */
	MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS: optionalEnvNumber(
		z.coerce.number().positive().default(envDefaults.MASK_VERBATIM_LARGE_FENCES_MIN_TOKENS),
	),

	/**
	 * Set by the GitHub Actions runner when present. Adds workflow run URLs to PR bodies and issue comments.
	 *
	 * `workflow.yml` passes these through explicitly so Bun `import.meta.env` picks up run metadata.
	 */
	GITHUB_ACTIONS: z.preprocess(emptyEnvValueToUndefined, z.stringbool().optional()),

	/** GitHub host URL for the run (e.g. `https://github.com`) */
	GITHUB_SERVER_URL: z.string().optional(),

	/** `owner/repo` for the repository where the workflow executes */
	GITHUB_REPOSITORY: z.string().optional(),

	/** Numeric workflow run id */
	GITHUB_RUN_ID: z.string().optional(),

	/** Step output file; the runner writes `has_backlog` here so `workflow.yml` can hold `UPSTREAM_SHA_<LANG>` */
	GITHUB_OUTPUT: z.preprocess(emptyEnvValueToUndefined, z.string().optional()),

	/** Step summary file; the runner writes its run report here */
	GITHUB_STEP_SUMMARY: z.preprocess(emptyEnvValueToUndefined, z.string().optional()),

	/** Workflow display name from the workflow file `name` field */
	GITHUB_WORKFLOW: z.string().optional(),

	/** Full ref that triggered the workflow (e.g. `refs/heads/main`, `refs/tags/v1.0.0`) */
	GITHUB_REF: z.string().optional(),

	/** Short ref name (branch or tag without `refs/heads/` / `refs/tags/`) */
	GITHUB_REF_NAME: z.string().optional(),
});

/** Type definition for the environment configuration */
export type Environment = z.infer<typeof envSchema>;

export const env = validateEnv();

/**
 * Validates all environment variables against the defined schema.
 *
 * Performs runtime checks to ensure all required variables are present and correctly typed.
 *
 * ### Workflow
 * 1. Parses environment variables using Zod schema
 * 2. Updates `import.meta.env` with validated values
 * 3. Throws detailed error messages for invalid configurations
 *
 * @param env Optional environment object to validate (defaults to `import.meta.env`)
 *
 * @returns Parsed and typed environment configuration
 *
 * @throws {Error} Detailed validation errors if environment variables are invalid
 */
export function validateEnv(env?: Environment): Environment {
	try {
		return envSchema.parse(env ?? import.meta.env);
	} catch (error) {
		if (error instanceof z.ZodError) {
			const issues = error.issues
				.map((issue) => `- ${issue.path.join(".")}: ${issue.message}`)
				.join("\n");
			throw new Error(`Invalid environment variables:\n${issues}`, { cause: error });
		}

		throw error;
	}
}

/**
 * Resolves the environment defaults based on the current {@link Environment.NODE_ENV|`import.meta.env.NODE_ENV`}.
 *
 * If the environment variable is not set or is invalid, defaults to {@link RuntimeEnvironment.Development|`"development"`}.
 *
 * @returns Default values for the active or fallback runtime environment
 */
function resolveEnvDefaults(): EnvironmentSchemaDefaults {
	const nodeEnv = z.enum(RuntimeEnvironment).safeParse(import.meta.env.NODE_ENV);

	return environmentDefaults[nodeEnv.success ? nodeEnv.data : RuntimeEnvironment.Development];
}

/**
 * Detects if running in test environment.
 *
 * @returns `true` when {@link Environment.NODE_ENV|`NODE_ENV`} is {@link RuntimeEnvironment.Test|`"test"`}
 */
function isTestEnvironment(): boolean {
	return import.meta.env.NODE_ENV === RuntimeEnvironment.Test;
}

/**
 * Treats unset GitHub Actions / `.env` values as missing so schema defaults apply.
 *
 * `vars.HEADER_APP_*`, `LLM_MODEL`, `REPO_*`, and `KEY=` in `.env` often become `""`, which bypasses Zod `.default()`.
 *
 * @param value Raw env value from `import.meta.env` or CI inputs
 *
 * @returns `undefined` for empty strings so Zod defaults apply, otherwise `value`
 */
function emptyEnvValueToUndefined(value: unknown): unknown {
	if (value === "" || value === undefined) {
		return undefined;
	}

	return value;
}

/**
 * Required env enum with defaults when unset or empty.
 *
 * @param values Allowed enum values
 * @param defaultValue Value used when the variable is missing or `""`
 *
 * @returns Zod enum schema with preprocess and default
 */
function defaultEnvEnum<T extends Readonly<[string, ...string[]]>>(
	values: T,
	defaultValue: T[number],
) {
	return z.preprocess(emptyEnvValueToUndefined, z.enum(values).default(defaultValue));
}

/**
 * Optional env string with production defaults when unset or empty.
 *
 * @param defaultValue Value used when the variable is missing or `""`
 *
 * @returns Zod string schema with preprocess and default
 */
function optionalEnvString(defaultValue: string) {
	return z.preprocess(emptyEnvValueToUndefined, z.string().optional().default(defaultValue));
}

/**
 * Optional env URL with production defaults when unset or empty.
 *
 * @param defaultValue URL used when the variable is missing or `""`
 *
 * @returns Zod URL schema with preprocess and default
 */
function optionalEnvUrl(defaultValue: string) {
	return z.preprocess(emptyEnvValueToUndefined, z.url().optional().default(defaultValue));
}

/**
 * Optional numeric env with defaults when unset or empty.
 *
 * Without this, `z.coerce.number()` turns `""` (unset GitHub `vars.*`) into `0`.
 *
 * @param schema Coercing number schema carrying its own `.default()`
 *
 * @returns Zod schema that maps `""` to `undefined` before coercion
 */
function optionalEnvNumber<T extends z.ZodType>(schema: T) {
	return z.preprocess(emptyEnvValueToUndefined, schema);
}

/**
 * Optional boolean env with defaults when unset or empty.
 *
 * Unlike `z.coerce.boolean()`, the string `"false"` parses as `false`.
 *
 * @param defaultValue Value used when the variable is missing or `""`
 *
 * @returns Zod boolean schema with preprocess and default
 */
function optionalEnvBoolean(defaultValue: boolean) {
	return z.preprocess((value) => {
		const normalized = emptyEnvValueToUndefined(value);

		if (typeof normalized !== "string") return normalized;

		const lowered = normalized.trim().toLowerCase();
		if (["true", "1", "yes", "on"].includes(lowered)) return true;
		if (["false", "0", "no", "off"].includes(lowered)) return false;

		return normalized;
	}, z.boolean().default(defaultValue));
}
