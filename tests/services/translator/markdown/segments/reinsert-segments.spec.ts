import { describe, expect, test } from "bun:test";

import { loadSegmentFixture } from "@tests/fixtures/segment-extraction/load-fixture.util";
import { mockTranslateWithProductionCleanup } from "@tests/helpers/segment-round-trip.util";

describe("reinsertSegments", () => {
	test("preserves spacing around link labels when translation length changes", async () => {
		const source = "Written by [Matt Carroll](https://example.com) and team.";
		const output = await mockTranslateWithProductionCleanup(source, (text) =>
			text.includes("[") ? text : text.trim().replace("Written by", "Escrito por"),
		);

		expect(output).toContain("por [Matt Carroll]");
	});

	test("preserves space before MDX slug comments in headings", async () => {
		const source = loadSegmentFixture("S2");
		const output = await mockTranslateWithProductionCleanup(source, (text) =>
			text.trim() === "Agenda" ? "Pauta" : text,
		);

		expect(output).toMatch(/## Pauta \{.*agenda.*\}/i);
	});

	test("does not duplicate heading markers when segment output repeats them", async () => {
		const source = "## How to migrate {/*how-to-migrate*/}\n\nBody.";
		const output = await mockTranslateWithProductionCleanup(source, (text) =>
			text.trim() === "How to migrate" ? "## Como migrar" : text,
		);

		expect(output).toContain("## Como migrar {/*how-to-migrate*/}");
		expect(output).not.toContain("## ##");
	});

	test("round-trips S2 fixture with variable-length mock translations", async () => {
		const source = loadSegmentFixture("S2");
		const output = await mockTranslateWithProductionCleanup(source, (text) => `${text.trim()}ü`);

		expect(output).toContain("ü");
		expect(output).not.toMatch(/\S\{\/\*/);
	});

	test("round-trips S6 fixture without gluing slug comments to heading text", async () => {
		const source = loadSegmentFixture("S6");
		const output = await mockTranslateWithProductionCleanup(source, (text) =>
			text.trim().length > 0 ? `${text.trim()}ü` : text,
		);

		expect(output).not.toMatch(/\S\{\/\*/);
		expect(output).not.toMatch(/##\s+##/);
	});

	test("round-trips S4 fixture while preserving JSX static text segments", async () => {
		const source = loadSegmentFixture("S4");
		const output = await mockTranslateWithProductionCleanup(source, suffixMockTranslate);

		expect(output).toContain("ü");
		expect(output).not.toMatch(/##\s+##/);
	});
});

/**
 * Appends ü to trimmed translatable prose for structure-preserving mock output.
 *
 * @param text Segment source text
 *
 * @returns Mock translation
 */
function suffixMockTranslate(text: string) {
	const trimmed = text.trim();
	return trimmed.length === 0 ? text : `${text.trim()}ü`;
}
