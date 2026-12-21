import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    copilotNativeSessionHooksDrift,
    copilotNativeSessionHooksPath,
    reconcileCopilotNativeSessionHooks
} from "../src/platform/copilot-native-session-hooks.ts";

test("Copilot CLI hooks install at COPILOT_HOME and preserve operator hooks", () => {
    const home = mkdtempSync(path.join(tmpdir(), "copilot-session-hooks-"));
    const copilotHome = path.join(home, "custom-copilot");
    const settingsPath = copilotNativeSessionHooksPath(home, {
        COPILOT_HOME: copilotHome
    });
    const nativeSessionScript = path.join(home, ".autodev", "src", "hooks", "native-session.ts");
    const codexHome = path.join(home, ".codex");
    const customStartHook = { type: "command", exec: "operator-start", args: [] };
    const customStopHook = { type: "command", exec: "operator-stop", args: [] };
    try {
        mkdirSync(path.dirname(settingsPath), { recursive: true });
        writeFileSync(
            settingsPath,
            JSON.stringify({
                version: 1,
                hooks: {
                    sessionStart: [customStartHook],
                    agentStop: [customStopHook],
                    preToolUse: [{ type: "command", exec: "policy-hook", args: [] }]
                }
            })
        );

        assert.deepEqual(copilotNativeSessionHooksDrift(settingsPath, "/node/bin/node", nativeSessionScript, codexHome), [
            "sessionStart",
            "userPromptSubmitted",
            "agentStop",
            "sessionEnd"
        ]);
        reconcileCopilotNativeSessionHooks(settingsPath, "/node/bin/node", nativeSessionScript, codexHome);

        const config = JSON.parse(readFileSync(settingsPath, "utf8")) as {
            version: number;
            hooks: Record<string, Array<Record<string, unknown>>>;
        };
        assert.equal(config.version, 1);
        assert.deepEqual(config.hooks.sessionStart?.[0], customStartHook);
        assert.deepEqual(config.hooks.agentStop?.[0], customStopHook);
        assert.deepEqual(config.hooks.preToolUse, [{ type: "command", exec: "policy-hook", args: [] }]);
        for (const [hostEvent, event] of [
            ["sessionStart", "start"],
            ["userPromptSubmitted", "prompt"],
            ["agentStop", "stop"],
            ["sessionEnd", "end"]
        ] as const) {
            const hook = config.hooks[hostEvent]?.find((candidate) => candidate.exec === "/node/bin/node");
            assert.deepEqual(hook, {
                type: "command",
                exec: "/node/bin/node",
                args: [nativeSessionScript, event, "--client=copilot_cli"],
                env: { CODEX_HOME: codexHome },
                timeoutSec: 5
            });
        }
        assert.deepEqual(copilotNativeSessionHooksDrift(settingsPath, "/node/bin/node", nativeSessionScript, codexHome), []);

        const firstWrite = readFileSync(settingsPath, "utf8");
        reconcileCopilotNativeSessionHooks(settingsPath, "/node/bin/node", nativeSessionScript, codexHome);
        assert.equal(readFileSync(settingsPath, "utf8"), firstWrite);

        reconcileCopilotNativeSessionHooks(settingsPath, "/node/updated/node", nativeSessionScript, codexHome);
        const updated = JSON.parse(readFileSync(settingsPath, "utf8")) as {
            hooks: Record<string, Array<Record<string, unknown>>>;
        };
        assert.equal(updated.hooks.sessionStart?.filter((hook) => Array.isArray(hook.args) && hook.args[0] === nativeSessionScript).length, 1);
        assert.deepEqual(copilotNativeSessionHooksDrift(settingsPath, "/node/updated/node", nativeSessionScript, codexHome), []);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("Copilot CLI hooks default to the user's .copilot directory", () => {
    const home = path.join(tmpdir(), "copilot-home");
    assert.equal(copilotNativeSessionHooksPath(home, {}), path.join(home, ".copilot", "hooks", "autodev-session.json"));
});

test("malformed Copilot CLI hook configuration is preserved and reported", () => {
    const home = mkdtempSync(path.join(tmpdir(), "copilot-session-hooks-invalid-"));
    const settingsPath = copilotNativeSessionHooksPath(home, {});
    const original = "{ invalid json";
    try {
        mkdirSync(path.dirname(settingsPath), { recursive: true });
        writeFileSync(settingsPath, original);
        assert.throws(() =>
            reconcileCopilotNativeSessionHooks(settingsPath, "/node/bin/node", "/autodev/native-session.ts", "/home/operator/.codex")
        );
        assert.equal(readFileSync(settingsPath, "utf8"), original);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
