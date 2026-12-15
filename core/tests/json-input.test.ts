import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import { jsonDocumentInput, jsonNullInput } from "../src/control-api/json-input.ts";
import { controlApiRevisionSchema } from "../src/control-api/shared.ts";
import { workspaceCatalogEntryInputSchema, workspaceCatalogUpsertInputSchema } from "../src/control-api/workspaces.ts";

/**
The canonical upsert input without the JSON encoding, which is the shape the
published contract describes.
*/
const canonicalUpsertInputSchema = z
    .object({
        expectedRevision: controlApiRevisionSchema.nullable(),
        entry: workspaceCatalogEntryInputSchema
    })
    .strict();

function withoutDescriptions(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutDescriptions);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key]) => key !== "description")
            .map(([key, entry]) => [key, withoutDescriptions(entry)])
    );
}

test("a canonical object input also accepts its JSON document", () => {
    const schema = jsonDocumentInput(z.strictObject({ id: z.string() }));
    assert.deepEqual(schema.parse('{"id":"acme/app"}'), { id: "acme/app" });
    assert.deepEqual(schema.parse({ id: "acme/app" }), { id: "acme/app" });
});

test("a canonical object input refuses a malformed JSON document", () => {
    const schema = jsonDocumentInput(z.strictObject({ id: z.string() }));
    for (const document of ["{not json", "[]", "42", "null", '"acme/app"']) {
        const result = schema.safeParse(document);
        assert.equal(result.success, false, `${document} is not a JSON object document`);
        assert.equal(result.error?.issues[0]?.message, "Expected a JSON object document.");
    }
});

test("a canonical nullable input also accepts the JSON null literal", () => {
    const schema = jsonNullInput(controlApiRevisionSchema.nullable());
    assert.equal(schema.parse("null"), null);
    assert.equal(schema.parse(null), null);
    const revision = "a".repeat(64);
    assert.equal(schema.parse(revision), revision);
    assert.equal(schema.safeParse("not-a-revision").success, false);
});

test("the canonical upsert input accepts the JSON encoding of its entry", () => {
    const entry = { id: "acme/app", baseBranch: "main" };
    const fromDocument = workspaceCatalogUpsertInputSchema.parse({ expectedRevision: null, entry: JSON.stringify(entry) });
    const fromObject = workspaceCatalogUpsertInputSchema.parse({ expectedRevision: null, entry });
    assert.deepEqual(fromDocument, fromObject);
    // The canonical value is the catalog entry the schema describes, not the
    // document that carried it.
    assert.deepEqual(fromDocument.entry, { id: "acme/app", baseBranch: "main", enabled: true, agentRoles: null, kind: "github" });
});

test("the canonical upsert input refuses a malformed entry document", () => {
    for (const entry of ["{not json", "[]", "42", "null"]) {
        const result = workspaceCatalogUpsertInputSchema.safeParse({ expectedRevision: null, entry });
        assert.equal(result.success, false, `${entry} is not a JSON object document`);
        assert.equal(result.error?.issues[0]?.message, "Expected a JSON object document.");
        assert.deepEqual(result.error?.issues[0]?.path, ["entry"]);
    }
});

test("the canonical upsert input still requires the revision a write is compared against", () => {
    const result = workspaceCatalogUpsertInputSchema.safeParse({ entry: { id: "acme/app" } });
    assert.equal(result.success, false);
    assert.equal(result.error?.issues[0]?.path?.[0], "expectedRevision");
});

test("the published upsert input schema is the canonical schema's own", () => {
    const published = z.toJSONSchema(workspaceCatalogUpsertInputSchema, { io: "input", unrepresentable: "any" });
    const canonical = z.toJSONSchema(canonicalUpsertInputSchema, { io: "input", unrepresentable: "any" });
    // The JSON encoding is a transport spelling of the canonical value, so the
    // published contract keeps the canonical shape.
    assert.deepEqual(withoutDescriptions(published), withoutDescriptions(canonical));
});
