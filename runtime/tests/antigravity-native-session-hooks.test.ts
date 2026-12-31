import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { JsonConfigConflictError } from "@simulatorlife/autodev-data/files";

import {
    antigravityNativeSessionHooksDrift,
    antigravityNativeSessionHooksPath,
    hasAntigravityHost,
    reconcileAntigravityNativeSessionHooks
} from "../src/platform/antigravity-native-session-hooks.ts";

const EVENTS = ["SessionStart", "PreInvocation", "Stop"];

function fixture() {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-antigravity-hooks-"));
    const settingsPath = antigravityNativeSessionHooksPath(temporary.path);
    const command = {
        nodeExecutable: process.execPath,
        scriptPath: path.join(import.meta.dirname, "../src/hooks/native-session.ts"),
        codexHome: path.join(temporary.path, "operator's codex")
    };
    const write = (value: unknown) => {
        mkdirSync(path.dirname(settingsPath), { recursive: true });
        writeFileSync(settingsPath, typeof value === "string" ? value : JSON.stringify(value));
    };
    return { settingsPath, command, write, home: temporary.path, [Symbol.dispose]: () => temporary.remove() };
}

test("the hooks are added beside the operator's own, updated in place, and left alone when current", () => {
    using hooks = fixture();
    const { settingsPath, command } = hooks;
    const operator = { PreToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] };
    hooks.write({ "operator-lint": operator });
    assert.deepEqual(antigravityNativeSessionHooksDrift(settingsPath, command), EVENTS);

    reconcileAntigravityNativeSessionHooks(settingsPath, command);
    const installed = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.deepEqual(installed["operator-lint"], operator);
    assert.deepEqual(Object.keys(installed["autodev-native-session"]), EVENTS);
    assert.deepEqual(antigravityNativeSessionHooksDrift(settingsPath, command), []);

    const before = statSync(settingsPath);
    reconcileAntigravityNativeSessionHooks(settingsPath, command);
    assert.equal(statSync(settingsPath).ino, before.ino);

    const moved = { ...command, nodeExecutable: "/node/updated/node" };
    assert.deepEqual(antigravityNativeSessionHooksDrift(settingsPath, moved), EVENTS);
    reconcileAntigravityNativeSessionHooks(settingsPath, moved);
    assert.equal(readFileSync(settingsPath, "utf8").includes(process.execPath), false);
});

test("an unreadable file and an edit made meanwhile are never overwritten", () => {
    using hooks = fixture();
    const { settingsPath, command } = hooks;
    hooks.write("{ invalid json");
    assert.throws(() => reconcileAntigravityNativeSessionHooks(settingsPath, command));
    assert.equal(readFileSync(settingsPath, "utf8"), "{ invalid json");

    hooks.write({});
    const beforeWrite = () => hooks.write({ "operator-lint": {} });
    assert.throws(() => reconcileAntigravityNativeSessionHooks(settingsPath, command, { beforeWrite }), JsonConfigConflictError);
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { "operator-lint": {} });
});

test("a host is found by its data directory, not by Gemini CLI's", () => {
    using hooks = fixture();
    mkdirSync(path.join(hooks.home, ".gemini"));
    assert.equal(hasAntigravityHost(hooks.home), false);
    mkdirSync(path.join(hooks.home, ".gemini", "antigravity-ide"));
    assert.equal(hasAntigravityHost(hooks.home), true);
});

test("the installed command runs as Antigravity runs it, and starts nothing for a managed session", () => {
    using hooks = fixture();
    reconcileAntigravityNativeSessionHooks(hooks.settingsPath, hooks.command);
    const [handler] = JSON.parse(readFileSync(hooks.settingsPath, "utf8"))["autodev-native-session"].PreInvocation;
    const input = JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "8f699f76-2237-4d71-9b0c-54d3b617efa5",
        artifactDirectoryPath: path.join(hooks.home, ".gemini", "antigravity-cli", "brain")
    });
    const run = (command: string, environment: NodeJS.ProcessEnv) =>
        spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf8", env: { HOME: hooks.home, PATH: "/usr/bin:/bin", ...environment } });
    const observed = run(handler.command, {});
    assert.deepEqual([observed.status, observed.stdout, observed.stderr], [0, "{}", ""]);
    const managed = run(handler.command.replaceAll(process.execPath, "/no/such/node"), { AUTODEV_SESSION_ID: "managed-session" });
    assert.deepEqual([managed.status, managed.stdout.trim(), managed.stderr], [0, "{}", ""]);
});
