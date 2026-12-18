import { defineConfig } from "@eslint/config-helpers";
import eslint from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import jsdoc from "eslint-plugin-jsdoc";
import eslintPluginYml from "eslint-plugin-yml";
import globals from "globals";
import tseslint from "typescript-eslint";

import type { RulesConfig } from "@eslint/core";

const jsdocRulesOff = Object.fromEntries(
	Object.keys(jsdoc.rules ?? {}).map((rule) => [`jsdoc/${rule}`, "off"]),
) as Partial<RulesConfig>;

export default defineConfig(
	{
		ignores: [
			"**/node_modules/**",
			"**/out/**",
			"**/dist/**",
			"**/build/**",
			"**/*.tsbuildinfo",
			"**/logs/**",
			"**/.env*",
			"**/coverage/**",
			".claude/worktrees/**",
			"**/docs/**",
			"**/*.md",
			"**/*.json",
			"scripts/**",
		],
	},
	{
		files: ["**/*.{js,cjs,mjs,ts,mts,cts,d.ts}"],
		plugins: {
			"@typescript-eslint": tseslint.plugin,
			jsdoc,
		},
		extends: [
			eslint.configs.recommended,
			tseslint.configs.strictTypeChecked,
			tseslint.configs.stylisticTypeChecked,
			jsdoc.configs["flat/recommended-mixed"],
		],
		languageOptions: {
			globals: {
				...globals.node,
				Bun: "readonly",
				NodeJS: "readonly",
			},
			parser: tseslint.parser,
			parserOptions: {
				project: true,
				tsconfigRootDir: import.meta.dirname,
				ecmaVersion: "latest",
				sourceType: "module",
			},
		},
		rules: {
			/* ESLint */
			"no-unused-vars": "off",
			"no-unsafe-finally": "off",
			"no-console": "error",

			/* TypeScript */
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],

			/* JSDoc */
			"jsdoc/no-undefined-types": ["error", { disableReporting: true, markVariablesAsUsed: true }],
			"jsdoc/tag-lines": ["error", "any", { startLines: 1 }],
			"jsdoc/lines-before-block": ["error", { ignoreSingleLines: false }],
			"jsdoc/sort-tags": [
				"error",
				{
					linesBetween: 1,
					reportIntraTagGroupSpacing: true,
					reportTagGroupSpacing: true,
					tagSequence: [
						{ tags: ["param", "arg", "argument"] },
						{ tags: ["returns", "return"] },
						{ tags: ["throws", "exception"] },
						{ tags: ["see"] },
						{ tags: ["example"] },
						{ tags: ["-other"] },
					],
				},
			],
			"jsdoc/require-jsdoc": [
				"error",
				{
					publicOnly: true,
					contexts: [
						"TSInterfaceDeclaration",
						"TSMethodSignature",
						"TSTypeAliasDeclaration",
						{
							context: "TSPropertySignature",
							inlineCommentBlock: true,
						},
					],
				},
			],
			"jsdoc/require-description": [
				"error",
				{
					contexts: [
						"TSInterfaceDeclaration",
						"TSPropertySignature",
						"TSMethodSignature",
						"TSTypeAliasDeclaration",
					],
				},
			],
		},
	},
	{
		files: ["src/**/*.{ts,tsx}"],
		rules: {
			/**
			 * Measured on `src/` at threshold 8: 36 functions exceed it, the worst scores are 21, 18, 18, 17.
			 * 20 (the ESLint default) flags only `restoreInlineGroup` (21). Lower it as a ratchet.
			 */
			complexity: ["error", 20],
		},
	},
	{
		files: ["src/shared/**/*.{ts,tsx}"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["@/app", "@/app/**"],
							message: "Shared code must not import the app runtime.",
							allowTypeImports: true,
						},
						{
							group: ["@/ci", "@/ci/**"],
							message: "Shared code must not import CI helpers.",
							allowTypeImports: true,
						},
					],
				},
			],
		},
	},
	{
		files: ["src/app/**/*.{ts,tsx}"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["@/ci", "@/ci/**"],
							message: "App must not import ci helpers.",
							allowTypeImports: true,
						},
					],
				},
			],
		},
	},
	{
		files: ["src/ci/**/*.{ts,tsx}"],
		ignores: ["src/ci/services/smoke/**", "src/ci/actions/smoke.ts"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["@/app/composition", "@/app/services/runner", "@/app/services/runner/**"],
							message: "CI must not import runner.",
							allowTypeImports: true,
						},
					],
				},
			],
		},
	},
	{
		files: ["src/app/services/github/**/*.{ts,tsx}"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["@/app/services/runner", "@/app/services/runner/**"],
							message: "GitHub layer must use @/app/services/github/types, not runner.",
							allowTypeImports: true,
						},
						{
							group: ["@/app/services/translator", "@/app/services/translator/**"],
							message:
								"GitHub layer must not import translator; use github/types DTOs and map in runner.",
							allowTypeImports: true,
						},
					],
				},
			],
		},
	},
	{
		files: ["src/app/locales/**/*.{ts,tsx}"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["@/app/services/runner", "@/app/services/runner/**"],
							message: "Locales must use @/app/services/github/types, not runner.",
							allowTypeImports: true,
						},
						{
							group: [
								"@/app/services/github/github.content",
								"@/app/services/github/github.repository-content",
								"@/app/services/github/github.pull-request",
								"@/app/services/github/github.progress-issue",
								"@/app/services/github/github.repository",
								"@/app/services/github/github.branch",
							],
							message:
								"Import GitHubService from @/app/services/github instead of internal modules.",
							allowTypeImports: true,
						},
					],
				},
			],
		},
	},
	{
		files: ["tests/**"],
		ignores: ["tests/fixtures/**", "tests/helpers/**"],
		rules: {
			...jsdocRulesOff,
			"jsdoc/no-undefined-types": ["error", { disableReporting: true, markVariablesAsUsed: true }],
			"@typescript-eslint/no-unsafe-class-instance-assignment": "off",
			"@typescript-eslint/no-unsafe-enum-assignment": "off",
		},
	},
	{
		files: ["*.cjs"],
		languageOptions: {
			globals: globals.commonjs,
		},
	},
	{
		files: ["*.mjs"],
		languageOptions: {
			globals: globals.node,
		},
	},
	...eslintPluginYml.configs.recommended,
	...eslintPluginYml.configs.prettier,
	eslintConfigPrettier,
);
