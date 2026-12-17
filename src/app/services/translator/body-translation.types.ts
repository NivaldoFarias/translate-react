/** Translation strategy used for the markdown body on one {@link TranslatorService.translateContent} call */
export type TranslationPath = "segment" | "segment-noop" | "legacy-full-body" | "legacy-chunked";

/** Translated markdown body together with the strategy that produced it */
export interface BodyTranslationResult {
	/** Translated markdown body before frontmatter merge */
	text: string;

	/** Strategy that produced {@link BodyTranslationResult.text} */
	path: TranslationPath;
}
