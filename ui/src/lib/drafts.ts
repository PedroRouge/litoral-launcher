/** Unsent chat text by friend. Apart from the composer so the start bundle can ask without loading the chat. */
export const drafts = new Map<string, string>();

export const hasDrafts = (): boolean => [...drafts.values()].some((d) => d.trim() !== "");
