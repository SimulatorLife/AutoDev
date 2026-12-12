import { z } from "zod";

import { hasControlCharacters } from "./control-characters.ts";

const boundedTextSchema = (max: number) =>
    z.string().refine((value) => value.trim().length > 0 && value.length <= max && !hasControlCharacters(value));

/**
The one owner of bounded, non-empty text validation. Zod handles the runtime
string check; refinements preserve Core's UTF-16 length and control-character
rules. The explicit length check matters because Zod's `.max()` counts code
points instead of JavaScript string code units.
*/
export function isBoundedText(value: unknown, max = 256): value is string {
    return boundedTextSchema(max).safeParse(value).success;
}
