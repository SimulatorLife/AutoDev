import assert from "node:assert/strict";
import test from "node:test";

import { operationInputEntryId, operationInputString } from "../src/operations/autodev-helpers.ts";

test("operation input helpers read strings only from records", () => {
    assert.equal(operationInputString({ provider: "openai" }, "provider"), "openai");
    assert.equal(operationInputString({}, "provider"), undefined);
    assert.equal(operationInputEntryId({ entry: { id: "owner/project" } }), "owner/project");
    assert.equal(operationInputEntryId({ entry: { id: 42 } }), undefined);

    for (const input of [null, undefined, [], "record", 0]) {
        assert.equal(operationInputString(input, "provider"), undefined);
        assert.equal(operationInputEntryId(input), undefined);
    }
    assert.equal(operationInputString({ provider: 42 }, "provider"), undefined);
    assert.equal(operationInputEntryId({ entry: [] }), undefined);
});
