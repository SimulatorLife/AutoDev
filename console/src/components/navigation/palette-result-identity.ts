const RESULT_ID_PREFIX = "command-palette-result-";

function encodeIdentityPart(value: string): string {
    return Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
The element id of a palette result: its kind and the exact route it opens.

The DOM element, `aria-activedescendant` and the keyboard activation share
this one id, so it must be injective. Hex keeps every byte of both parts and
is legal in an element id.
*/
export function paletteResultId(kind: string, route: string): string {
    return `${RESULT_ID_PREFIX}${encodeIdentityPart(kind)}-${encodeIdentityPart(route)}`;
}

/**
The result the combobox reports as active by element id.
*/
export function paletteResultById<TItem extends { readonly id: string }>(
    results: readonly TItem[],
    activeId: string | null | undefined
): TItem | null {
    if (activeId === null || activeId === undefined) return null;
    return results.find((result) => result.id === activeId) ?? null;
}
