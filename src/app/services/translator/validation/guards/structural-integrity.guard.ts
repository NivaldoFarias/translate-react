import type { PostTranslationValidationGuard } from "../validation.types";

import {
	countMarkdownHeadings,
	findCodeFenceMismatch,
	findDuplicatedHeadingMarkerLines,
	findMissingMdxSlugComments,
} from "../analyzers/structural-integrity.analyzer";
import { POST_TRANSLATION_GUARD_IDS } from "../validation.constants";

/**
 * Rejects translations that altered or removed MDX heading slug comments.
 *
 * @param source Original markdown before translation
 * @param translated Model output to validate
 *
 * @returns Guard failure with retry hint, or `null` when all slug comments are preserved
 */
export const mdxSlugPreservedGuard: PostTranslationValidationGuard = (source, translated) => {
	const missing = findMissingMdxSlugComments(source, translated);

	if (missing.length === 0) {
		return null;
	}

	const sample = missing.slice(0, 5).join(", ");

	return {
		guardId: POST_TRANSLATION_GUARD_IDS.mdxSlugPreserved,
		message: `MDX slug comments missing or altered (${missing.length}): ${sample}`,
		retryHint:
			"Keep every `{/*slug-id*/}` comment exactly as in the source (English ids). Translate only visible heading and body text.",
	};
};

/**
 * Rejects translations that removed markdown heading lines from the source.
 *
 * @param source Original markdown before translation
 * @param translated Model output to validate
 *
 * @returns Guard failure with retry hint, or `null` when heading counts match
 */
export const headingCountPreservedGuard: PostTranslationValidationGuard = (source, translated) => {
	const sourceCount = countMarkdownHeadings(source);
	const translatedCount = countMarkdownHeadings(translated);

	if (sourceCount === 0 || sourceCount === translatedCount) {
		return null;
	}

	return {
		guardId: POST_TRANSLATION_GUARD_IDS.headingCountPreserved,
		message: `Heading count mismatch (source ${sourceCount}, translated ${translatedCount})`,
		retryHint:
			"Preserve every markdown heading from the source. Translate heading text only; do not remove sections or collapse headings.",
	};
};

/**
 * Rejects duplicated markdown heading markers such as `## ## Title`.
 *
 * @param _source Original markdown before translation
 * @param translated Model output to validate
 *
 * @returns Guard failure with retry hint, or `null` when heading syntax is valid
 */
export const headingSyntaxGuard: PostTranslationValidationGuard = (_source, translated) => {
	const violations = findDuplicatedHeadingMarkerLines(translated);

	if (violations.length === 0) {
		return null;
	}

	return {
		guardId: POST_TRANSLATION_GUARD_IDS.headingSyntax,
		message: `Duplicated heading markers detected: ${violations.join(" | ")}`,
		retryHint:
			"Translate heading text only. Do not repeat markdown `#` markers that already exist outside the translatable segment.",
	};
};

/**
 * Rejects translations whose code fences differ from the source in number, order or info string.
 *
 * @param source Original markdown before translation
 * @param translated Model output to validate
 *
 * @returns Guard failure with retry hint, or `null` when every fence line matches
 */
export const codeFencesPreservedGuard: PostTranslationValidationGuard = (source, translated) => {
	const mismatch = findCodeFenceMismatch(source, translated);

	if (!mismatch) {
		return null;
	}

	const { sourceCount, translatedCount, sourceLine } = mismatch;
	const location =
		sourceLine === null ? "extra fences at the end" : `first mismatch at source line ${sourceLine}`;

	return {
		guardId: POST_TRANSLATION_GUARD_IDS.codeFencesPreserved,
		message: `Code fences do not match the source (source ${sourceCount}, translated ${translatedCount}, ${location})`,
		retryHint:
			"Keep every code fence line exactly as in the source, including the language and file name after the backticks.",
	};
};
