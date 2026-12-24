import { collectPostTranslationValidationIssues } from "@/app/services/translator/validation/guards";

import { mockTranslateWithProductionCleanup } from "./segment-round-trip.util";

/** One row in the guard simulation table for a fixture */
export interface GuardSimulationRow {
	/** Post-translation guard identifier under test */
	readonly guardId: string;

	/** Whether the guard fires on a deliberately bad full-body translation */
	readonly firesOnSimulatedBadFullBody: boolean;

	/** Whether segment freeze prevents the guard from firing */
	readonly preventedBySegmentFreeze: boolean;
}

const STRUCTURAL_GUARD_IDS = new Set([
	"markdownLinksPreserved",
	"fenceFunctionIdentifiers",
	"fenceJsxStaticText",
	"contentRatio",
]);

/**
 * Simulates a bad full-body translation by corrupting the source markdown.
 *
 * @param source The source markdown
 *
 * @returns The corrupted markdown
 */
function simulateBadFullBodyTranslation(source: string) {
	let corrupted = source;

	corrupted = corrupted.replace(/\]\(([^)]+)\)/g, "](broken-url)");
	corrupted = corrupted.replace(/\bfunction\s+([A-Za-z_$][\w$]*)/g, "function renamed_$1");
	corrupted = corrupted.replace(/>([^<{]+)</g, ">[translated]<");

	return corrupted;
}

/**
 * Builds guard simulation rows comparing full-body corruption with a translation through the
 * production segment path, where structure is frozen.
 *
 * @param source Fixture markdown
 *
 * @returns Per-guard simulation rows for structural guards
 */
export async function simulateGuardOutcomes(source: string): Promise<GuardSimulationRow[]> {
	const badFullBody = simulateBadFullBodyTranslation(source);
	const segmentOnly = await mockTranslateWithProductionCleanup(source, (text) => `${text}ü`);

	const fullBodyIssues = collectPostTranslationValidationIssues(source, badFullBody);
	const segmentIssues = collectPostTranslationValidationIssues(source, segmentOnly);

	const fullBodyIds = new Set(fullBodyIssues.map((issue) => issue.guardId));
	const segmentIds = new Set(segmentIssues.map((issue) => issue.guardId));

	const rows: GuardSimulationRow[] = [];

	for (const guardId of STRUCTURAL_GUARD_IDS) {
		rows.push({
			guardId,
			firesOnSimulatedBadFullBody: fullBodyIds.has(guardId),
			preventedBySegmentFreeze: fullBodyIds.has(guardId) && !segmentIds.has(guardId),
		});
	}

	return rows;
}
