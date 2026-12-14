/**
The one word-by-word text match every free-form search uses.

The input is split into lower-case words, and a candidate matches when its
text contains every word, in any order. The Runtime's canonical `search`
operation, the diagnostics session search and the Console palette's section
match all read it, so a word matches the same way on every surface. It is
zod-free so the palette's browser bundle can read it.
*/

const SEARCH_WORD_SEPARATOR = /\s+/u;

export function searchWords(query: string): readonly string[] {
    return query.toLowerCase().trim().split(SEARCH_WORD_SEPARATOR).filter(Boolean);
}

/**
Whether the text contains every word. No words match everything.
*/
export function hasAllSearchWords(text: string, words: readonly string[]): boolean {
    if (words.length === 0) return true;
    const lower = text.toLowerCase();
    return words.every((word) => lower.includes(word));
}
