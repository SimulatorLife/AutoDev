import { compareStrings } from "./sorting.ts";

/**
A JSON value with its object keys in one order and its undefined fields left
out, so values that mean the same serialize, and hash, the same.
*/
export function canonicalJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalJsonValue);
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        return Object.fromEntries(
            Object.keys(record)
                .sort(compareStrings)
                .filter((key) => record[key] !== undefined)
                .map((key) => [key, canonicalJsonValue(record[key])])
        );
    }
    return value;
}
