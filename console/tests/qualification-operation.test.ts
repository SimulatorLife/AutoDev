import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_QUALIFICATION_SCHEMA_ID } from "@simulatorlife/autodev-core";

import { fetchQualification } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "qualification-operation-test-token"
};

test("the qualification Console client uses the generated Incur operation path", async () => {
    const payload = {
        schema: CONTROL_API_QUALIFICATION_SCHEMA_ID,
        readOnly: true,
        generation: "uninstalled",
        stale: false,
        run: null
    } as const;
    const requests: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return Response.json({ ok: true, data: payload });
    };

    const result = await fetchQualification(CONFIG, { fetchImpl });
    assert.deepEqual(result, { kind: "ok", data: payload });
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0]!.url).pathname, "/control/operations/get-qualification-status");
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(requests[0]!.headers.get("x-autodev-actor"), "autodev-local");
    assert.equal(requests[0]!.headers.get("accept"), "application/json");
    assert.equal(requests[0]!.cache, "no-store");
});
