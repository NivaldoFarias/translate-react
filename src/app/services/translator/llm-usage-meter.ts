import type {
	TranslationLlmUsageSnapshot,
	TranslationLlmUsageTotals,
} from "./llm/translation-llm.usage";

import {
	emptyTranslationLlmUsageTotals,
	mergeTranslationLlmUsage,
} from "./llm/translation-llm.usage";

/**
 * Accumulates LLM token and cost usage across every call of one {@link TranslatorService.translateContent} invocation.
 *
 * Usage is an accumulator rather than return data: failed segment attempts before the legacy fallback
 * and parallel segment batches must still count.
 */
export class LlmUsageMeter {
	private current: TranslationLlmUsageTotals = emptyTranslationLlmUsageTotals();

	/**
	 * Aggregated usage recorded so far.
	 *
	 * @returns Running totals across every recorded call
	 */
	public get totals(): TranslationLlmUsageTotals {
		return this.current;
	}

	/**
	 * Adds one completion's usage into the running totals.
	 *
	 * @param usage Token and cost snapshot from an LLM call, if reported
	 */
	public record(usage: TranslationLlmUsageSnapshot | null): void {
		this.current = mergeTranslationLlmUsage(this.current, usage);
	}
}
