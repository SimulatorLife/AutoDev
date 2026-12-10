import assert from "node:assert/strict";
import test from "node:test";

import { checkOpencliBrowserBridgeReadiness, createOpencliBridgeReadiness } from "../src/shared/opencli-bridge-readiness.ts";

type Daemon = Parameters<typeof checkOpencliBrowserBridgeReadiness>[0];
type Health = Awaited<ReturnType<Daemon["getDaemonHealth"]>>;

const status = {
    ok: true,
    pid: 1,
    uptime: 1,
    extensionConnected: true,
    extensionVersion: "1.0.27",
    contextId: "fixture-profile",
    pending: 0,
    memoryMB: 1,
    port: 19_825
};

function daemon(health: Health, hasJournal = true): Daemon {
    return {
        getDaemonHealth: async () => health,
        supportsCommandJournal: () => hasJournal,
        MIN_JOURNAL_EXTENSION_VERSION: "1.0.22"
    };
}

test("bridge readiness distinguishes connectivity and command journal compatibility", async () => {
    assert.equal((await checkOpencliBrowserBridgeReadiness(daemon({ state: "stopped", status: null }))).state, "on_demand");
    for (const state of ["no-extension", "profile-disconnected"] as const) {
        assert.equal((await checkOpencliBrowserBridgeReadiness(daemon({ state, status }))).state, "not_connected");
    }
    assert.equal((await checkOpencliBrowserBridgeReadiness(daemon({ state: "ready", status }, false))).state, "incompatible");
    assert.deepEqual(await checkOpencliBrowserBridgeReadiness(daemon({ state: "ready", status })), {
        state: "ready",
        contextId: "fixture-profile",
        detail: "Browser Bridge 1.0.27 connected.",
        extensionVersion: "1.0.27"
    });
    assert.equal((await checkOpencliBrowserBridgeReadiness(daemon({ state: "ready", status }), "other-profile")).state, "not_connected");
});

test("two bridge profiles are an incompatibility the operator must resolve, not a closed Chrome", async () => {
    const ambiguous = await checkOpencliBrowserBridgeReadiness(daemon({ state: "profile-required", status }));
    assert.equal(ambiguous.state, "incompatible");
    assert.equal(ambiguous.state === "incompatible" ? ambiguous.cause : null, "ambiguous_profile");
    assert.match(ambiguous.detail, /exactly one/u);
    const tooOld = await checkOpencliBrowserBridgeReadiness(daemon({ state: "ready", status }, false));
    assert.equal(tooOld.state === "incompatible" ? tooOld.cause : null, "extension_too_old");
});

test("bridge readiness names the connected extension the operator can replace", async () => {
    const connected = await checkOpencliBrowserBridgeReadiness(daemon({ state: "ready", status }));
    assert.equal(connected.extensionVersion, "1.0.27");
    const incompatible = await checkOpencliBrowserBridgeReadiness(daemon({ state: "ready", status }, false));
    assert.equal(incompatible.extensionVersion, "1.0.27");
    const disconnected = await checkOpencliBrowserBridgeReadiness(daemon({ state: "no-extension", status }));
    assert.equal(disconnected.extensionVersion, "1.0.27");
});

test("daemon cold starts coalesce and disconnection does not restart it", async () => {
    let starts = 0;
    let state: Health = { state: "stopped", status: null };
    const readiness = createOpencliBridgeReadiness(
        (contextId) => checkOpencliBrowserBridgeReadiness(daemon(state), contextId),
        async () => {
            starts += 1;
            await Promise.resolve();
            state = { state: "ready", status };
        }
    );
    const results = await Promise.all([readiness(), readiness(), readiness()]);
    assert.equal(starts, 1);
    assert.ok(results.every((result) => result.state === "ready"));
    state = { state: "profile-disconnected", status };
    assert.equal((await readiness("fixture-profile")).state, "not_connected");
    assert.equal(starts, 1);
});
