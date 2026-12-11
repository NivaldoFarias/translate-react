import type { SegmentBatchRequestItem } from "@/app/services/translator/translator-segment-batch.schema";

/** Straight ASCII double quote, which closes a JSON string early when left unescaped */
const STRAIGHT_DOUBLE_QUOTE_PATTERN = /"/g;

/**
 * Any quotation mark a translation may use in place of a straight double quote:
 * ASCII, curly, low-9, guillemets, and the prime used as a quote.
 */
const ANY_QUOTATION_MARK_PATTERN = /["“”„‟«»″]/g;

/**
 * Minimum straight double quotes in a source segment before the check applies.
 *
 * Two marks form one quoted span, which is the shape that triggers the cut.
 */
const MIN_SOURCE_STRAIGHT_QUOTES = 2;

/** Trailing whitespace left behind when the string closed right before an opening quote */
const TRAILING_WHITESPACE_PATTERN = /\s$/;

/**
 * Returns `true` when a translated segment looks like it was cut at the first straight
 * double quote of its source.
 *
 * In structured-output mode the model writes each translation inside a JSON string. When it
 * copies an unescaped `"` from the source, constrained decoding treats that quote as the end of
 * the string, so everything after it is lost while the JSON still parses. The result has no
 * quotation marks at all, is shorter than the source, and ends with the space that came before
 * the quote. That trailing space separates a cut from a translation that simply dropped the
 * quotes, such as `// Animar cada item na lista (o que)`.
 *
 * @param source Source segment text sent to the model
 * @param translated Translated segment text returned by the model
 *
 * @returns Whether the translation should be requested again
 *
 * @example
 * ```typescript
 * isSegmentLikelyCutAtStraightQuote(
 *   'Try searching for a video, selecting it, and clicking "back":',
 *   "Tente buscar um vídeo, selecioná-lo e clicar em ",
 * );
 * // => true
 * ```
 */
export function isSegmentLikelyCutAtStraightQuote(source: string, translated: string) {
	const sourceStraightQuotes = source.match(STRAIGHT_DOUBLE_QUOTE_PATTERN)?.length ?? 0;

	if (sourceStraightQuotes < MIN_SOURCE_STRAIGHT_QUOTES) return false;

	const translatedQuotationMarks = translated.match(ANY_QUOTATION_MARK_PATTERN)?.length ?? 0;

	if (translatedQuotationMarks > 0) return false;

	if (!TRAILING_WHITESPACE_PATTERN.test(translated)) return false;

	return translated.trim().length < source.trim().length;
}

/**
 * Lists segment ids whose translation looks cut at a straight double quote.
 *
 * @param requestedItems Segment batch items sent to the model
 * @param translations Translated text keyed by real segment id
 *
 * @returns Segment ids to request again, in request order
 */
export function findSegmentIdsCutAtStraightQuote(
	requestedItems: readonly SegmentBatchRequestItem[],
	translations: ReadonlyMap<string, string>,
) {
	return requestedItems
		.filter((item) => {
			const translated = translations.get(item.segmentId);

			return translated !== undefined && isSegmentLikelyCutAtStraightQuote(item.source, translated);
		})
		.map((item) => item.segmentId);
}
