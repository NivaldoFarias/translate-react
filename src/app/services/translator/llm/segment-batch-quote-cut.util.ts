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

/** Left and right curly double quotes sent in place of straight ones */
const CURLY_DOUBLE_QUOTE_PATTERN = /[“”]/g;

/** Non-global form of {@link CURLY_DOUBLE_QUOTE_PATTERN} for `test`, which keeps no state */
const HAS_CURLY_DOUBLE_QUOTE_PATTERN = /[“”]/;

/**
 * Returns `true` when a source's straight double quotes can be swapped for curly ones and
 * swapped back after translation without changing quotes the author wrote.
 *
 * @param source Source segment text
 *
 * @returns Whether the source has straight double quotes and no curly ones
 */
function canSwapStraightQuotes(source: string) {
	return source.includes('"') && !HAS_CURLY_DOUBLE_QUOTE_PATTERN.test(source);
}

/**
 * Replaces straight double quotes in a segment source with curly quotes before it is sent.
 *
 * Instructions alone don't stop every model from copying a straight `"` into its JSON reply,
 * which closes the string and drops the rest of the segment. A curly quote can't end a JSON
 * string, so the model can copy it safely. {@link restoreStraightQuotes} swaps it back.
 *
 * @param item Segment batch item with its original source
 *
 * @returns The same item, with straight double quotes in `source` turned into curly pairs
 *
 * @example
 * ```typescript
 * protectStraightQuotesInSegment({ segmentId: "a#0", source: 'Click "back".' });
 * // => { segmentId: "a#0", source: "Click “back”." }
 * ```
 */
export function protectStraightQuotesInSegment(item: SegmentBatchRequestItem) {
	if (!canSwapStraightQuotes(item.source)) return item;

	let quoteIndex = 0;
	const source = item.source.replace(STRAIGHT_DOUBLE_QUOTE_PATTERN, () => {
		const quote = quoteIndex % 2 === 0 ? "“" : "”";
		quoteIndex += 1;

		return quote;
	});

	return { ...item, source };
}

/**
 * Turns curly double quotes in a translation back into straight ones when its source was
 * protected by {@link protectStraightQuotesInSegment}.
 *
 * @param source Original segment source, before protection
 * @param translated Translated segment text returned by the model
 *
 * @returns Translation with the source's straight-quote style restored
 */
export function restoreStraightQuotes(source: string, translated: string) {
	if (!canSwapStraightQuotes(source)) return translated;

	return translated.replace(CURLY_DOUBLE_QUOTE_PATTERN, '"');
}
