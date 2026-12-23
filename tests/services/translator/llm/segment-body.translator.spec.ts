import { describe, expect, spyOn, test } from "bun:test";

import type {
	SegmentBatchTransport,
	SegmentBatchTransportResponse,
} from "@/app/services/translator/llm/segment-batch.translator";
import type { SegmentBatchRequestItem } from "@/app/services/translator/translator-segment-batch.schema";

import { ChunksManager } from "@/app/services/translator/chunking";
import { LlmUsageMeter } from "@/app/services/translator/llm-usage-meter";
import { SegmentBatchTranslator } from "@/app/services/translator/llm/segment-batch.translator";
import { SegmentBodyTranslator } from "@/app/services/translator/llm/segment-body.translator";
import * as segmentMarkdown from "@/app/services/translator/markdown/segments";

import { createTranslationFileFixture } from "@tests/fixtures";

type Translate = (source: string) => string;

/** Transport that answers every item with `translate(source)` and records what was sent. */
function createFakeTransport(translate: Translate) {
	const requests: (readonly SegmentBatchRequestItem[])[] = [];

	const transport: SegmentBatchTransport = {
		callLanguageModelSegmentBatch: (_file, items) => {
			requests.push(items);

			const response: SegmentBatchTransportResponse = {
				envelope: {
					items: items.map((item) => ({
						segmentId: item.segmentId,
						translated: translate(item.source),
					})),
				},
				usage: null,
				completionContext: {},
			};

			return Promise.resolve(response);
		},
	};

	return { transport, requests };
}

function createTranslator(translate: Translate) {
	const { transport, requests } = createFakeTransport(translate);
	const translator = new SegmentBodyTranslator({
		batchTranslator: new SegmentBatchTranslator(transport),
		chunks: new ChunksManager("test-model"),
	});

	return { translator, requests };
}

/** Uppercases prose and leaves inline tags such as `<s0>` untouched. */
const shout: Translate = (source) =>
	source.replace(
		/(<\/?[cs]\d+>)|([^<]+)/g,
		(_match, tag?: string, text?: string) => tag ?? (text ?? "").toUpperCase(),
	);

/** Answers from a fixed source-to-translation map, echoing anything not in it. */
function fromDictionary(translations: Readonly<Record<string, string>>): Translate {
	return (source) => translations[source] ?? source;
}

/** Drops every inline tag, which makes inline-group restoration fail. */
const dropTags: Translate = (source) => shout(source).replace(/<\/?[cs]\d+>/g, "");

describe("SegmentBodyTranslator", () => {
	describe("translate", () => {
		test("returns segment-noop when the body has no prose", async () => {
			const { translator, requests } = createTranslator(shout);
			const file = createTranslationFileFixture({ content: "```js\nconst a = 1;\n```\n" });

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result).toEqual({ path: "segment-noop", text: file.content });
			expect(requests).toHaveLength(0);
		});

		test("returns ineligible with the parser warnings when extraction is unsafe", async () => {
			const extractSpy = spyOn(segmentMarkdown, "extractTranslatableBodySegments").mockReturnValue({
				segments: [],
				parseWarnings: ["parse failed: simulated"],
			});
			const { translator } = createTranslator(shout);
			const file = createTranslationFileFixture({ content: "# Hi\n\nBody text." });

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result).toEqual({ path: "ineligible", parseWarnings: ["parse failed: simulated"] });
			extractSpy.mockRestore();
		});

		test("translates prose and keeps code, link targets and emphasis markers", async () => {
			const { translator } = createTranslator(shout);
			const file = createTranslationFileFixture({
				content: "# Hello\n\nRead the [docs](/learn) and call `useState` **now**.\n",
			});

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result).toEqual({
				path: "segment",
				text: "# HELLO\n\nREAD THE [DOCS](/learn) AND CALL `useState` **NOW**.\n",
			});
		});

		test("sends a paragraph with inline markup as one tagged segment", async () => {
			const { translator, requests } = createTranslator(shout);
			const file = createTranslationFileFixture({
				content: "Read the [docs](/learn) **now**.\n",
			});

			await translator.translate(file, new LlmUsageMeter());

			const sentSources = requests.flat().map((item) => item.source);
			expect(sentSources).toHaveLength(1);
			expect(sentSources[0]).toMatch(/<s\d+>docs<\/s\d+>/);
		});

		test("translates the pieces of an inline group whose tags the model dropped", async () => {
			const { translator, requests } = createTranslator(dropTags);
			const file = createTranslationFileFixture({
				content: "Read the [docs](/learn) **now**.\n",
			});

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result).toEqual({ path: "segment", text: "READ THE [DOCS](/learn) **NOW**.\n" });
			expect(requests.length).toBeGreaterThan(1);
		});

		test("lets inline code move within its sentence", async () => {
			const { translator } = createTranslator(
				fromDictionary({
					"After a conditional <c0>return</c0> statement.":
						"Após uma instrução <c0>return</c0> condicional.",
				}),
			);
			const file = createTranslationFileFixture({
				content: "After a conditional `return` statement.",
			});

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result).toEqual({ path: "segment", text: "Após uma instrução `return` condicional." });
		});

		test("translates split pieces when the model drops an inline code tag", async () => {
			const { translator } = createTranslator(
				fromDictionary({
					"After a conditional <c0>return</c0> statement.": "Após uma instrução condicional.",
					"After a conditional ": "Após um ",
					" statement.": " condicional.",
				}),
			);
			const file = createTranslationFileFixture({
				content: "After a conditional `return` statement.",
			});

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result).toEqual({ path: "segment", text: "Após um `return` condicional." });
		});

		test("dispatches segment batches concurrently", async () => {
			let inFlight = 0;
			let maxInFlight = 0;
			const transport: SegmentBatchTransport = {
				callLanguageModelSegmentBatch: async (_file, items) => {
					inFlight += 1;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise((resolve) => setTimeout(resolve, 5));
					inFlight -= 1;

					return {
						envelope: {
							items: items.map((item) => ({ segmentId: item.segmentId, translated: item.source })),
						},
						usage: null,
						completionContext: {},
					};
				},
			};
			const translator = new SegmentBodyTranslator({
				batchTranslator: new SegmentBatchTranslator(transport),
				chunks: new ChunksManager("test-model"),
			});
			const sections = Array.from(
				{ length: 30 },
				(_, index) => `## Section ${index + 1}\n\n${"Documentation paragraph. ".repeat(60)}`,
			);
			const file = createTranslationFileFixture({ content: sections.join("\n\n") });

			const result = await translator.translate(file, new LlmUsageMeter());

			expect(result.path).toBe("segment");
			expect(maxInFlight).toBeGreaterThan(1);
		});
	});
});
