import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { captureLaunchAgent, restoreLaunchAgent, unrestoredServiceError } from "../src/platform/macos/launchd.ts";

const LABEL = "com.example.service";

function fixture(t: TestContext, { isLoaded, plist }: { readonly isLoaded: boolean; readonly plist: string | null }) {
    const directory = mkdtempSync(path.join(tmpdir(), "launch-agent-restore-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const plistFile = path.join(directory, `${LABEL}.plist`);
    if (plist !== null) writeFileSync(plistFile, plist, { mode: 0o640 });
    const calls: string[] = [];
    const record = (call: string): void => {
        calls.push(call);
    };
    const launchd = {
        isLoaded: () => isLoaded,
        bootout: () => record("bootout"),
        enable: () => record("enable"),
        disable: () => record("disable"),
        bootstrap: (file: string) => record(`bootstrap ${readFileSync(file, "utf8")}`)
    };
    return { calls, record, launchd, plistFile, snapshot: captureLaunchAgent(launchd, LABEL, plistFile) };
}

test("a service goes back to exactly what it was before a failed replacement", (t) => {
    for (const { isLoaded, plist, expected } of [
        { isLoaded: true, plist: "previous", expected: ["bootout", "state", "enable", "bootstrap previous"] },
        { isLoaded: false, plist: "previous", expected: ["bootout", "state", "disable"] },
        { isLoaded: false, plist: null, expected: ["bootout", "state", "disable"] }
    ]) {
        const { calls, record, launchd, plistFile, snapshot } = fixture(t, { isLoaded, plist });
        writeFileSync(plistFile, "candidate");
        restoreLaunchAgent(launchd, snapshot, () => record("state"));
        assert.deepEqual(calls, expected);
        assert.equal(existsSync(plistFile), plist !== null);
        if (plist === null) continue;
        assert.equal(readFileSync(plistFile, "utf8"), plist);
        assert.equal(statSync(plistFile).mode & 0o777, 0o640);
    }
});

test("a setup and a restore that both fail keep both reasons", () => {
    const setupError = new Error("port is in use");
    const rollbackError = new Error("Bootstrap failed: 5");
    const error = unrestoredServiceError("Gateway setup failed (start)", setupError, rollbackError, "candidate retained in /private/generation-1");
    assert.equal(
        error.message,
        "Gateway setup failed (start): port is in use; the previous service could not be restored: Bootstrap failed: 5; candidate retained in /private/generation-1"
    );
    assert.deepEqual(error.errors, [setupError, rollbackError]);
    assert.equal(error.cause, setupError);
});
