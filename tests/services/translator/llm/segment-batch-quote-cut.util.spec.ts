import { describe, expect, test } from "bun:test";

import {
	findSegmentIdsCutAtStraightQuote,
	isSegmentLikelyCutAtStraightQuote,
	protectStraightQuotesInSegment,
	restoreStraightQuotes,
} from "@/app/services/translator/llm/segment-batch-quote-cut.util";

const BACK_LINK_SOURCE = 'Try searching for a video, selecting it, and clicking "back":';
const LIKE_BUTTON_SOURCE =
	'In our example app above, notice that there are already animations when you click the "like" button and in the Suspense fallback glimmer.';
const SHORT_QUOTED_SOURCE = 'Click "back" to return to the feed.';

describe("segment-batch-quote-cut.util", () => {
	describe("isSegmentLikelyCutAtStraightQuote", () => {
		test("flags a translation that stops where the source opens a quoted word", () => {
			const translated = "Tente buscar um vídeo, selecioná-lo e clicar em ";

			expect(isSegmentLikelyCutAtStraightQuote(BACK_LINK_SOURCE, translated)).toBe(true);
		});

		test("flags a long paragraph cut mid-sentence at a quote", () => {
			const translated =
				"No nosso app de exemplo acima, observe que já existem animações quando você clica no botão ";

			expect(isSegmentLikelyCutAtStraightQuote(LIKE_BUTTON_SOURCE, translated)).toBe(true);
		});

		test("accepts a translation that kept the quotes with guillemets", () => {
			const translated = "Clique em «voltar» para retornar ao feed.";

			expect(isSegmentLikelyCutAtStraightQuote(SHORT_QUOTED_SOURCE, translated)).toBe(false);
		});

		test("accepts a translation that kept escaped straight quotes", () => {
			const translated = 'Clique em "voltar" para retornar ao feed.';

			expect(isSegmentLikelyCutAtStraightQuote(SHORT_QUOTED_SOURCE, translated)).toBe(false);
		});

		test("accepts a translation that kept curly quotes", () => {
			const translated = "Clique em “voltar” para retornar ao feed.";

			expect(isSegmentLikelyCutAtStraightQuote(SHORT_QUOTED_SOURCE, translated)).toBe(false);
		});

		test("flags a code comment cut down to its prefix", () => {
			const source = '// Transition type for the cause "nav forward"';
			const translated = "// Tipo de transição para a causa ";

			expect(isSegmentLikelyCutAtStraightQuote(source, translated)).toBe(true);
		});

		test("accepts a translation that dropped the quotes but kept the whole sentence", () => {
			const source = '// Animate each item in list ("what")';
			const translated = "// Animar cada item na lista (o que)";

			expect(isSegmentLikelyCutAtStraightQuote(source, translated)).toBe(false);
		});

		test("ignores sources without a quoted span", () => {
			expect(isSegmentLikelyCutAtStraightQuote("Hello world", "Olá")).toBe(false);
		});

		test("ignores quote-free translations that are not shorter than the source", () => {
			const translated = "Pressione o botão Redefinir na caixa de areia.";

			expect(isSegmentLikelyCutAtStraightQuote('Press "Reset".', translated)).toBe(false);
		});
	});

	describe("findSegmentIdsCutAtStraightQuote", () => {
		test("returns only the ids whose translations look cut, in request order", () => {
			const requestedItems = [
				{ segmentId: "a#0", source: 'Click "Reset" on the sandbox to see it again.' },
				{ segmentId: "b#0", source: "Hello world" },
				{ segmentId: "c#0", source: 'Add a header for "6 Videos" and "Back":' },
			];
			const translations = new Map([
				["a#0", "Clique em "],
				["b#0", "Olá mundo"],
				["c#0", "Adicione um cabeçalho para "],
			]);

			const cutIds = findSegmentIdsCutAtStraightQuote(requestedItems, translations);

			expect(cutIds).toEqual(["a#0", "c#0"]);
		});

		test("skips ids with no translation yet", () => {
			const requestedItems = [{ segmentId: "a#0", source: 'Click "Reset".' }];

			expect(findSegmentIdsCutAtStraightQuote(requestedItems, new Map())).toEqual([]);
		});
	});

	describe("protectStraightQuotesInSegment", () => {
		test("turns straight double quotes into curly pairs", () => {
			const item = { segmentId: "a#0", source: 'Add a header for "6 Videos" and "Back":' };

			expect(protectStraightQuotesInSegment(item)).toEqual({
				segmentId: "a#0",
				source: "Add a header for “6 Videos” and “Back”:",
			});
		});

		test("leaves a source without straight quotes unchanged", () => {
			const item = { segmentId: "a#0", source: "Hello world" };

			expect(protectStraightQuotesInSegment(item)).toBe(item);
		});

		test("leaves a source that already has curly quotes unchanged", () => {
			const item = { segmentId: "a#0", source: 'Mixed “curly” and "straight"' };

			expect(protectStraightQuotesInSegment(item)).toBe(item);
		});
	});

	describe("restoreStraightQuotes", () => {
		test("turns curly quotes back into straight ones for a protected source", () => {
			const translated = "Clique em “voltar”.";

			expect(restoreStraightQuotes('Click "back".', translated)).toBe('Clique em "voltar".');
		});

		test("keeps guillemets the model chose", () => {
			const translated = "Нажмите «назад».";

			expect(restoreStraightQuotes('Click "back".', translated)).toBe(translated);
		});

		test("leaves translations of unprotected sources unchanged", () => {
			const translated = "Olá “mundo”";

			expect(restoreStraightQuotes("Hello world", translated)).toBe(translated);
		});
	});
});
