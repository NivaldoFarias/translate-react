import type { SegmentBatchTransport } from "@/app/services/translator/llm/segment-batch.translator";
import type { SegmentExtractionResult } from "@/app/services/translator/markdown/segments/types";

import { ChunksManager } from "@/app/services/translator/chunking";
import { LlmUsageMeter } from "@/app/services/translator/llm-usage-meter";
import { SegmentBatchTranslator } from "@/app/services/translator/llm/segment-batch.translator";
import { SegmentBodyTranslator } from "@/app/services/translator/llm/segment-body.translator";
import { splitLeadingYamlFrontmatter } from "@/app/services/translator/markdown/frontmatter";
import {
	extractSegments,
	filterTranslatableSegments,
} from "@/app/services/translator/markdown/segments/extract-segments.util";
import { reinsertSegments } from "@/app/services/translator/markdown/segments/reinsert-segments.util";
import { TranslationFile } from "@/app/services/translator/translation-file";

/**
 * Normalizes line endings to LF for round-trip comparison.
 *
 * @param text The text to normalize
 *
 * @returns The normalized text
 */
function normalizeNewlines(text: string) {
	return text.replace(/\r\n/g, "\n");
}

/**
 * Applies a deterministic mock translation by appending `[t]` to each translate segment.
 *
 * @param source Original markdown
 *
 * @returns The mock-translated document for structure proof without an LLM
 */
export function mockTranslateSegments(source: string) {
	// eslint-disable-next-line @typescript-eslint/no-deprecated -- fixture helper uses full-document extraction
	const extraction = extractSegments(source);
	const translations: Record<string, string> = {};

	for (const segment of filterTranslatableSegments(extraction.segments)) {
		translations[segment.id] = `${segment.sourceText}[t]`;
	}

	return reinsertSegments(source, translations, extraction.segments);
}

/**
 * Translates a markdown body through the production segment path ({@link SegmentBodyTranslator}),
 * with `translate` standing in for the model. Inline grouping, batching, cleanup and group
 * restoration all run as they do in production.
 *
 * @param source Original markdown, optionally with leading YAML frontmatter (kept as is)
 * @param translate Maps each segment source sent to the model to its translation
 *
 * @returns The translated document
 */
export async function mockTranslateWithProductionCleanup(
	source: string,
	translate: (segmentSource: string) => string,
) {
	const normalized = source.replace(/\r\n/g, "\n");
	const { block, rest } = splitLeadingYamlFrontmatter(normalized);
	const transport: SegmentBatchTransport = {
		callLanguageModelSegmentBatch: (_file, items) =>
			Promise.resolve({
				envelope: {
					items: items.map((item) => ({
						segmentId: item.segmentId,
						translated: translate(item.source),
					})),
				},
				usage: null,
				completionContext: {},
			}),
	};
	const translator = new SegmentBodyTranslator({
		batchTranslator: new SegmentBatchTranslator(transport),
		chunks: new ChunksManager("test-model"),
	});
	const file = new TranslationFile(rest, "test.md", "src/content/test.md", "sha", undefined, "en");

	const result = await translator.translate(file, new LlmUsageMeter());
	if (result.path === "ineligible") {
		throw new Error(`Segment extraction unsafe: ${result.parseWarnings.join("; ")}`);
	}

	return block ? `${block}${result.text}` : result.text;
}

/**
 * Proves extract → identity reinsert round-trip on translate-kind segments.
 *
 * @param source The source markdown
 *
 * @returns Whether the output matches the input (LF-normalized) and extraction metadata
 */
export function identityRoundTrip(source: string) {
	// eslint-disable-next-line @typescript-eslint/no-deprecated -- corpus fixtures include frontmatter segments
	const extraction = extractSegments(source);
	const translations: Record<string, string> = {};

	for (const segment of filterTranslatableSegments(extraction.segments)) {
		translations[segment.id] = segment.sourceText;
	}

	const output = reinsertSegments(source, translations, extraction.segments);
	const ok = normalizeNewlines(output) === normalizeNewlines(source);

	return { ok, output, extraction } satisfies {
		ok: boolean;
		output: string;
		extraction: SegmentExtractionResult;
	};
}
