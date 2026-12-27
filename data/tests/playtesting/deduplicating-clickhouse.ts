import assert from "node:assert/strict";

/**
ClickHouse as a table with a deduplication window behaves: an insert whose
token was already stored is accepted and dropped, and a read of one revision
returns the row stored for it.
*/
export function deduplicatingClickHouse() {
    const rows = new Map<string, Record<string, unknown>>();
    const tokens: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        await Promise.resolve();
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const query = url.searchParams.get("query") ?? "";
        if (query.startsWith("INSERT INTO")) {
            const token = url.searchParams.get("insert_deduplication_token");
            assert.ok(token !== null, "every revision insert carries a deduplication token");
            tokens.push(token);
            if (!rows.has(token)) rows.set(token, JSON.parse(String(init?.body)) as Record<string, unknown>);
            return new Response("");
        }
        const id = url.searchParams.get("param_id");
        const version = Number(url.searchParams.get("param_version"));
        const matching = rows.values().filter((row) => Object.values(row).includes(id) && row.version === version);
        return new Response(
            matching
                .map((row) => JSON.stringify(row) + "\n")
                .toArray()
                .join("")
        );
    };
    return { fetchImpl, rows, tokens };
}
