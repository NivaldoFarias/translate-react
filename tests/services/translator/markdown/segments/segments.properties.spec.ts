import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { TranslatableSegment } from "@/app/services/translator/markdown/segments";

import {
	extractSegments,
	packSegmentsIntoBatches,
	reinsertSegments,
} from "@/app/services/translator/markdown/segments";
import { SEGMENT_BATCH_MAX_ITEMS_PER_BATCH } from "@/app/services/translator/translator.constants";

const FIXTURE_DIR = join(import.meta.dir, "../../../../fixtures/md");

const word = fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,8}$/);
const sentence = fc.array(word, { minLength: 1, maxLength: 8 }).map((words) => words.join(" "));

const inlineText = fc.oneof(
	sentence,
	sentence.map((text) => `${text} \`useState()\` ${text}`),
	sentence.map((text) => `See [${text}](https://react.dev/learn) now.`),
	sentence.map((text) => `This is *${text}* and **${text}**.`),
	sentence.map((text) => `${text} "quoted ${text}" end.`),
);

const heading = fc
	.tuple(fc.integer({ min: 1, max: 4 }), sentence)
	.map(([level, text]) => `${"#".repeat(level)} ${text}`);

const list = fc
	.array(inlineText, { minLength: 1, maxLength: 4 })
	.map((items) => items.map((item) => `- ${item}`).join("\n"));

const jsFence = fc
	.tuple(sentence, sentence)
	.map(
		([comment, other]) =>
			`\`\`\`js\n// ${comment}\nconst value = "${other}";\nfoo(value); // ${other}\n\`\`\``,
	);

const mdxComponent = sentence.map((text) => `<Note>\n\n${text}\n\n</Note>`);

const block = fc.oneof(heading, inlineText, list, jsFence, mdxComponent);

const frontmatter = sentence.map((text) => `---\ntitle: Title\ndescription: ${text}\n---\n\n`);

const document = fc
	.tuple(
		fc.option(frontmatter, { nil: "" }),
		fc.array(block, { minLength: 1, maxLength: 8 }),
		fc.constantFrom("", "\n"),
	)
	.map(([front, blocks, tail]) => `${front}${blocks.join("\n\n")}${tail}`);

/**
 * Extracts segments then reinserts each segment's own source text.
 *
 * @param source Markdown document
 *
 * @returns The reassembled document
 */
function reinsertOwnSources(source: string) {
	// eslint-disable-next-line @typescript-eslint/no-deprecated -- full-document extraction covers frontmatter
	const { segments } = extractSegments(source);
	const translations = Object.fromEntries(
		segments.map((segment) => [segment.id, segment.sourceText]),
	);

	return reinsertSegments(source, translations, segments);
}

describe("segment roundtrip properties", () => {
	test("reinserting each segment's own source returns generated documents unchanged", () => {
		void fc.assert(
			fc.property(document, (source) => {
				expect(reinsertOwnSources(source)).toBe(source);
			}),
			{ numRuns: 100 },
		);
	});

	const fixtureNames = readdirSync(FIXTURE_DIR).filter((name) => name.endsWith(".md"));

	test.each(fixtureNames)("reinserting own sources returns fixture %s unchanged", (name) => {
		const source = readFileSync(join(FIXTURE_DIR, name), "utf8").replaceAll("\r\n", "\n");

		expect(reinsertOwnSources(source)).toBe(source);
	});

	test("segment spans stay inside the document and never overlap", () => {
		void fc.assert(
			fc.property(document, (source) => {
				// eslint-disable-next-line @typescript-eslint/no-deprecated -- full-document extraction covers frontmatter
				const { segments } = extractSegments(source);
				const sorted = [...segments].sort((left, right) => left.start - right.start);
				const isInBounds = sorted.every(
					(segment) => segment.start >= 0 && segment.end <= source.length,
				);
				const hasOverlap = sorted.some(
					(segment, index) => index > 0 && segment.start < (sorted[index - 1]?.end ?? 0),
				);

				expect(isInBounds).toBe(true);
				expect(hasOverlap).toBe(false);
			}),
			{ numRuns: 100 },
		);
	});
});

describe("packSegmentsIntoBatches properties", () => {
	const estimate = (text: string) => Math.ceil(text.length / 4);

	const segments = fc.array(fc.string({ maxLength: 400 }), { maxLength: 80 }).map((sources) =>
		sources.map((sourceText, index): TranslatableSegment => ({
			id: `seg#${index}`,
			path: `p${index}`,
			kind: "translate",
			sourceText,
			start: 0,
			end: sourceText.length,
		})),
	);

	const budget = fc.integer({ min: 64, max: 2000 });
	const cap = fc.integer({ min: 1, max: SEGMENT_BATCH_MAX_ITEMS_PER_BATCH });

	test("places every segment in exactly one batch and keeps document order", () => {
		void fc.assert(
			fc.property(segments, budget, cap, (input, maxTokens, maxItems) => {
				const batches = packSegmentsIntoBatches(input, estimate, maxTokens, maxItems);

				const packedIds = batches.flat().map((item) => item.segmentId);

				expect(packedIds).toEqual(input.map((segment) => segment.id));
			}),
			{ numRuns: 100 },
		);
	});

	test("never exceeds the item cap and never emits an empty batch", () => {
		void fc.assert(
			fc.property(segments, budget, cap, (input, maxTokens, maxItems) => {
				const batches = packSegmentsIntoBatches(input, estimate, maxTokens, maxItems);

				expect(batches.every((batch) => batch.length > 0 && batch.length <= maxItems)).toBe(true);
			}),
			{ numRuns: 100 },
		);
	});

	test("keeps multi-item batches inside the token budget", () => {
		void fc.assert(
			fc.property(segments, budget, (input, maxTokens) => {
				const batches = packSegmentsIntoBatches(input, estimate, maxTokens);

				const overBudget = batches.filter(
					(batch) => batch.length > 1 && estimate(JSON.stringify({ items: batch })) > maxTokens,
				);

				expect(overBudget).toEqual([]);
			}),
			{ numRuns: 100 },
		);
	});
});
