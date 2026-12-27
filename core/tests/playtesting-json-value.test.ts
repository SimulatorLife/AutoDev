import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import { playtestJsonValueSchema } from "../src/playtesting/json-value.ts";
import { isPlaytestJsonValue } from "../src/playtesting/json-value-guard.ts";

function nestedValue(depth: number): unknown {
    let value: unknown = null;
    for (let level = 0; level < depth; level += 1) {
        value = { child: value };
    }
    return value;
}

function hasReferenceTo(value: unknown, reference: string): boolean {
    if (Array.isArray(value)) return value.some((entry) => hasReferenceTo(entry, reference));
    if (typeof value !== "object" || value === null) return false;
    const record = value as Record<string, unknown>;
    return record.$ref === reference || Object.values(record).some((entry) => hasReferenceTo(entry, reference));
}

test("Playtest JSON values reject non-finite numbers and nesting beyond 64 levels", () => {
    assert.equal(playtestJsonValueSchema.safeParse({ observed: [null, true, "state", 4.5] }).success, true);
    assert.equal(playtestJsonValueSchema.safeParse(NaN).success, false);
    assert.equal(playtestJsonValueSchema.safeParse(Infinity).success, false);
    assert.equal(playtestJsonValueSchema.safeParse(nestedValue(64)).success, true);
    assert.equal(playtestJsonValueSchema.safeParse(nestedValue(65)).success, false);

    const cyclic: Record<string, unknown> = {};
    cyclic.child = cyclic;
    assert.equal(playtestJsonValueSchema.safeParse(cyclic).success, false);
});

test("the browser-safe Playtest JSON guard matches the Core schema boundary", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.child = cyclic;
    const sparse: unknown[] = [];
    sparse.length = 1;
    const invalidValues: readonly unknown[] = [undefined, NaN, Infinity, new Date(), sparse, cyclic, nestedValue(65)];
    for (const value of invalidValues) {
        assert.equal(isPlaytestJsonValue(value), false);
        assert.equal(playtestJsonValueSchema.safeParse(value).success, false);
    }
    for (const value of [null, false, 0, "state", nestedValue(64)]) {
        assert.equal(isPlaytestJsonValue(value), true);
        assert.equal(playtestJsonValueSchema.safeParse(value).success, true);
    }
});

test("Playtest JSON value schema remains recursive in JSON Schema output", () => {
    const document = z.toJSONSchema(playtestJsonValueSchema, { unrepresentable: "throw" });
    const definitions = document.$defs;
    assert.ok(definitions && typeof definitions === "object", "recursive values have named JSON Schema definitions");

    const recursiveDefinition = Object.entries(definitions).find(([name, schema]) => hasReferenceTo(schema, `#/$defs/${name}`));
    assert.ok(recursiveDefinition, "the value definition references itself for nested JSON values");
});
