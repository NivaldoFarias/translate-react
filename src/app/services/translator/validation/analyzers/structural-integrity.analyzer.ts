import { MARKDOWN_REGEXES } from "../../markdown/markdown.regexes";

/** Detects duplicated markdown heading marker prefixes such as `## ## Title` */
const HEADING_SYNTAX_REGEXES = {
	doubleMarker: /(?:^|\n)(#{1,6}\s+){2,}/m,
} as const;

/** Matches a code fence line, capturing the marker and info string without indentation */
const CODE_FENCE_LINE = /^[ \t]*((?:`{3,}|~{3,}).*)$/gm;

/** First point where the translation's code fences stop matching the source's */
export interface CodeFenceMismatch {
	/** Number of fence lines in the source */
	readonly sourceCount: number;

	/** Number of fence lines in the translation */
	readonly translatedCount: number;

	/** One-based source line of the first unmatched fence, or `null` when the translation only adds fences at the end */
	readonly sourceLine: number | null;
}

/**
 * Counts markdown heading lines (`#` through `######`) in a document.
 *
 * @param markdown Document text
 *
 * @returns Number of heading lines
 */
export function countMarkdownHeadings(markdown: string) {
	return (markdown.match(MARKDOWN_REGEXES.headings) ?? []).length;
}

/**
 * Collects unique MDX slug comment expressions from markdown.
 *
 * @param markdown Document text to scan
 *
 * @returns De-duplicated slug expressions in first-seen order
 */
export function extractMdxSlugComments(markdown: string) {
	const matches = markdown.match(MARKDOWN_REGEXES.mdxSlugComment) ?? [];
	return [...new Set(matches)];
}

/**
 * Finds MDX slug comments present in the source but missing from the translation.
 *
 * @param source Original markdown
 * @param translated Translated markdown
 *
 * @returns Missing slug expressions
 */
export function findMissingMdxSlugComments(source: string, translated: string) {
	const sourceSlugs = extractMdxSlugComments(source);
	return sourceSlugs.filter((slug) => !translated.includes(slug));
}

/**
 * Finds lines where markdown heading markers were duplicated during translation.
 *
 * @param translated Translated markdown
 *
 * @returns Offending line excerpts (up to five samples)
 */
export function findDuplicatedHeadingMarkerLines(translated: string) {
	const lines = translated.split("\n");
	const violations: string[] = [];

	for (const line of lines) {
		if (HEADING_SYNTAX_REGEXES.doubleMarker.test(line)) {
			violations.push(line.trim());
		}

		if (violations.length >= 5) {
			break;
		}
	}

	return violations;
}

/**
 * Compares code fence lines (marker and info string) in order, ignoring indentation.
 *
 * Counting code blocks is not enough: a moved fence keeps the count, and one lost fence
 * swaps code and prose for the rest of the page.
 *
 * @param source Original markdown
 * @param translated Translated markdown
 *
 * @returns The first mismatch, or `null` when every fence line matches
 */
export function findCodeFenceMismatch(
	source: string,
	translated: string,
): CodeFenceMismatch | null {
	const sourceFences = [...source.matchAll(CODE_FENCE_LINE)];
	const translatedFences = [...translated.matchAll(CODE_FENCE_LINE)];

	const firstMismatch = sourceFences.findIndex(
		(fence, index) => fence[1]?.trimEnd() !== translatedFences[index]?.[1]?.trimEnd(),
	);

	if (firstMismatch === -1 && sourceFences.length === translatedFences.length) {
		return null;
	}

	const offset = sourceFences[firstMismatch]?.index;

	return {
		sourceCount: sourceFences.length,
		translatedCount: translatedFences.length,
		sourceLine: offset === undefined ? null : source.slice(0, offset).split("\n").length,
	};
}
