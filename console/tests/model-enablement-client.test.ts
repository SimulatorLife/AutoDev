import assert from "node:assert/strict";
import test from "node:test";

import { updateModelEnablement } from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "model-enable-client-test-token"
};

function validResponse() {
    return {
        schema: "autodev-control-model-v2",
        provider: "codex",
        model: "gpt-6-luna",
        enabled: false,
        previous: true,
        actor: "autodev-local",
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "enabled=false",
                observedGeneration: "enabled=false",
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "The model is disabled."
            },
            history: []
        }
    };
}

test("Console model enablement uses the generated Incur operation client", async () => {
    let request: Request | undefined;
    const result = await updateModelEnablement({ provider: "Codex", model: "gpt-6-luna", enabled: false }, CONFIG, {
        fetchImpl: (async (incoming: Request) => {
            request = incoming;
            return Response.json({ ok: true, data: validResponse() });
        }) as typeof fetch
    });

    assert.equal(result.kind, "ok");
    assert.ok(request);
    assert.equal(new URL(request.url).pathname, "/control/operations/update-model-enablement");
    assert.equal(request.method, "PATCH");
    assert.deepEqual(await request.clone().json(), { provider: "codex", model: "gpt-6-luna", enabled: false });
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
});

test("Console model enablement fails closed when the operation response names another model", async () => {
    const result = await updateModelEnablement({ provider: "codex", model: "gpt-6-luna", enabled: false }, CONFIG, {
        fetchImpl: (async () =>
            Response.json({
                ok: true,
                data: { ...validResponse(), model: "other-model" }
            })) as typeof fetch
    });

    assert.equal(result.kind, "invalid-response");
    if (result.kind === "invalid-response") assert.equal(result.code, "autodev_control_api_invalid_model_enablement_response");
});
