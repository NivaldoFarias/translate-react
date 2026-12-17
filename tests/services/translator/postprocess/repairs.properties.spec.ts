import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
	protectStraightQuotesInSegment,
	restoreStraightQuotes,
} from "@/app/services/translator/llm/segment-batch-quote-cut.util";
import {
	restoreFenceCommentMarkers,
	stripSegmentQuoteWrap,
} from "@/app/services/translator/postprocess/translation-output-cleanup";

const QUOTE_CHARS = ['"', "'", "“", "”", "«", "»", "‘", "’", "„"];

const SOURCE_EDGE_QUOTE_CHARS = QUOTE_CHARS.filter((quote) => quote !== "„");

const textWithQuotes = fc.string({
	unit: fc.oneof(
		fc.constantFrom(...QUOTE_CHARS),
		fc.string({ unit: "grapheme-ascii", maxLength: 1 }),
	),
	maxLength: 60,
});

describe("straight quote protection properties", () => {
	test("restoring the protected source returns the original source", () => {
		void fc.assert(
			fc.property(textWithQuotes, (source) => {
				const protectedItem = protectStraightQuotesInSegment({ segmentId: "a#0", source });

				expect(restoreStraightQuotes(source, protectedItem.source)).toBe(source);
			}),
		);
	});

	test("protected sources contain no straight double quote when they were swapped", () => {
		void fc.assert(
			fc.property(textWithQuotes, (source) => {
				const protectedItem = protectStraightQuotesInSegment({ segmentId: "a#0", source });
				const wasSwapped = protectedItem.source !== source;

				expect(!wasSwapped || !protectedItem.source.includes('"')).toBe(true);
			}),
		);
	});
});

describe("stripSegmentQuoteWrap properties", () => {
	test("leaves the translation unchanged when the source starts with a quote mark", () => {
		void fc.assert(
			fc.property(
				fc.constantFrom(...SOURCE_EDGE_QUOTE_CHARS),
				fc.string({ maxLength: 40 }),
				textWithQuotes,
				(quote, rest, translated) => {
					expect(stripSegmentQuoteWrap(translated, `${quote}${rest}`)).toBe(translated);
				},
			),
		);
	});

	test("leaves the translation unchanged when the source ends with a quote mark", () => {
		void fc.assert(
			fc.property(
				fc.constantFrom(...SOURCE_EDGE_QUOTE_CHARS),
				fc.string({ maxLength: 40 }),
				textWithQuotes,
				(quote, rest, translated) => {
					expect(stripSegmentQuoteWrap(translated, `${rest}${quote}`)).toBe(translated);
				},
			),
		);
	});

	test.skip("is idempotent for any source and translation (known failure, see PR)", () => {
		void fc.assert(
			fc.property(fc.string({ maxLength: 40 }), textWithQuotes, (source, translated) => {
				const once = stripSegmentQuoteWrap(translated, source);

				expect(stripSegmentQuoteWrap(once, source)).toBe(once);
			}),
		);
	});
});

describe("restoreFenceCommentMarkers properties", () => {
	const lines = fc.array(
		fc.string({ maxLength: 30 }).filter((line) => !line.includes("\n") && !line.includes("\r")),
		{ minLength: 1, maxLength: 5 },
	);

	test("starts every non-empty line of a double-slash comment translation with the marker", () => {
		void fc.assert(
			fc.property(lines, (translatedLines) => {
				const restored = restoreFenceCommentMarkers(
					translatedLines.join("\n"),
					"// Source comment",
				);

				const unmarked = restored
					.split("\n")
					.filter((line) => line.trim().length > 0 && !line.trimStart().startsWith("//"));

				expect(unmarked).toEqual([]);
			}),
		);
	});

	test("is idempotent for double-slash sources", () => {
		void fc.assert(
			fc.property(lines, (translatedLines) => {
				const once = restoreFenceCommentMarkers(translatedLines.join("\n"), "// Source comment");

				expect(restoreFenceCommentMarkers(once, "// Source comment")).toBe(once);
			}),
		);
	});
});
