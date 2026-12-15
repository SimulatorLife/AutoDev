import { z } from "zod";

const JSON_DOCUMENT_ISSUE_MESSAGE = "Expected a JSON object document.";
const JSON_NULL_LITERAL = "null";

/**
A canonical object input that also accepts the JSON encoding of its value, so
every transport can spell the same value: HTTP and MCP send the object, the
CLI sends its JSON document. The decoded document is validated by the canonical
schema unchanged, so the canonical value never depends on its encoding.
*/
export type JsonDocumentInput<Schema extends z.ZodTypeAny> = z.ZodType<z.output<Schema>, z.input<Schema> | string>;

/**
A canonical nullable input that also accepts the JSON null literal, so a
caller can spell a null the way JSON spells it.
*/
export type JsonNullInput<Schema extends z.ZodTypeAny> = z.ZodType<z.output<Schema>, z.input<Schema>>;

function rejectJsonDocument(context: z.RefinementCtx): typeof z.NEVER {
    context.addIssue({ code: "custom", message: JSON_DOCUMENT_ISSUE_MESSAGE });
    return z.NEVER;
}

/**
Accepts the JSON encoding of a canonical object value, so every transport can
spell the same value: HTTP and MCP send the object, the CLI sends its JSON
document. A malformed document, a JSON array and a JSON scalar are refused
with one clear issue. The decoded document is validated by the canonical schema
unchanged, so the canonical value never depends on its encoding.
*/
export function jsonDocumentInput<Schema extends z.ZodTypeAny>(schema: Schema): JsonDocumentInput<Schema> {
    return z.preprocess((value: unknown, context: z.RefinementCtx) => {
        if (typeof value !== "string") return value;
        let document: unknown;
        try {
            document = JSON.parse(value);
        } catch {
            return rejectJsonDocument(context);
        }
        if (document === null || typeof document !== "object" || Array.isArray(document)) {
            return rejectJsonDocument(context);
        }
        return document;
    }, schema) as JsonDocumentInput<Schema>;
}

/**
Accepts the JSON null literal for a canonical nullable value, so a caller can
spell a null the way JSON spells it. Every other value reaches the canonical
schema unchanged.
*/
export function jsonNullInput<Schema extends z.ZodTypeAny>(schema: Schema): JsonNullInput<Schema> {
    return z.preprocess((value: unknown) => (value === JSON_NULL_LITERAL ? null : value), schema) as JsonNullInput<Schema>;
}
