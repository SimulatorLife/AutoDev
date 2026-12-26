import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runtimeModules } from "../src/platform/install-materializer.ts";
import { renderRuntimeMirrorPackage } from "../src/platform/runtime-mirror-package.ts";
import { CODEX_HOST_ARGUMENT } from "../src/shared/codex-host-argument.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

/**
The installed tree's own tests.

The hook does not run from the repository: the installer copies the Runtime
modules into `$CODEX_HOME/src`, writes the mirror manifest beside them, and
puts the execution contract in `$CODEX_HOME/config`. A hook that works in
the checkout and not in the installed tree enforces nothing, so the
installed layout is exercised here.
*/

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
Materialize the Runtime into a temporary Codex home.

The layout is the one the installer writes: the modules under `src`, the
mirror manifest beside them, and the execution contract under `config`.
*/
function installedCodexHome(t: TestContext): string {
    const codexHome = temporaryDirectory(t, "autodev-installed-tree-");
    const source = path.join(codexHome, "src");
    const modules = runtimeModules(repositoryRoot);
    for (const module of modules) {
        const target = path.join(codexHome, "src", module.slice("runtime/src/".length));
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(path.join(repositoryRoot, module), target);
    }
    const runtimePackagePath = path.join(repositoryRoot, "runtime/package.json");
    const renderedPackage = renderRuntimeMirrorPackage({
        runtimePackage: JSON.parse(readFileSync(runtimePackagePath, "utf8")),
        materialized: new Set(modules)
    });
    writeFileSync(path.join(source, "package.json"), renderedPackage, "utf8");
    // The installed modules resolve their workspace packages through the
    // `node_modules` the installer links beside the mirror root.
    symlinkSync(path.join(repositoryRoot, "runtime/node_modules"), path.join(source, "node_modules"), "dir");
    const config = path.join(codexHome, "config");
    mkdirSync(config, { recursive: true });
    copyFileSync(path.join(repositoryRoot, "config/execution-contract.json"), path.join(config, "execution-contract.json"));
    return codexHome;
}

/**
Run the installed hook with one tool call.
*/
function runInstalledHook(
    codexHome: string,
    input: {
        readonly agentType?: string;
        readonly toolName: string;
        readonly toolInput: unknown;
    },
    runtimeHome = ""
): { readonly status: number; readonly output: string } {
    const payload = JSON.stringify({
        session_id: "session",
        cwd: repositoryRoot,
        hook_event_name: "PreToolUse",
        model: "gpt-6-luna",
        permission_mode: "default",
        tool_name: input.toolName,
        tool_input: input.toolInput,
        tool_use_id: "call",
        transcript_path: null,
        turn_id: "turn",
        ...(input.agentType !== undefined && { agent_type: input.agentType })
    });
    try {
        const output = execFileSync(process.execPath, [path.join(codexHome, "src/hooks/role-sandbox.ts"), CODEX_HOST_ARGUMENT], {
            input: payload,
            env: {
                ...process.env,
                CODEX_HOME: codexHome,
                AUTODEV_HOME: runtimeHome
            },
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"]
        });
        return { status: 0, output };
    } catch (error) {
        const failure = error as {
            status?: number;
            stdout?: string;
            stderr?: string;
        };
        return {
            status: failure.status ?? -1,
            output: `${failure.stdout ?? ""}${failure.stderr ?? ""}`
        };
    }
}

test("the installed hook refuses a write in a read-only role", (t) => {
    const codexHome = installedCodexHome(t);
    const outcome = runInstalledHook(codexHome, {
        agentType: "explorer",
        toolName: "apply_patch",
        toolInput: { input: "*** Begin Patch" }
    });
    // Codex reads the exit code as a blocking refusal and the reason from the
    // hook's output.
    assert.equal(outcome.status, 2);
    assert.match(outcome.output, /permissionDecision/u);
    assert.match(outcome.output, /"deny"/u);
    assert.match(outcome.output, /read-only sandbox/u);
});

test("the installed hook lets a read-only role read", (t) => {
    const codexHome = installedCodexHome(t);
    const outcome = runInstalledHook(codexHome, {
        agentType: "explorer",
        toolName: "exec_command",
        toolInput: { cmd: "ls -la" }
    });
    assert.equal(outcome.status, 0);
    assert.equal(outcome.output, "");
});

test("the installed hook leaves a write-capable role to the session's sandbox", (t) => {
    const codexHome = installedCodexHome(t);
    try {
        const outcome = runInstalledHook(codexHome, {
            agentType: "worker",
            toolName: "exec_command",
            toolInput: { cmd: "rm -rf build" }
        });
        assert.equal(outcome.status, 0);
        assert.equal(existsSync(path.join(codexHome, "hooks", "hooks.log")), false);
    } finally {
        rmSync(codexHome, { recursive: true, force: true });
    }
});

test("the installed hook logs structured PreToolUse denials to CODEX_HOME/hooks/hooks.log", (t) => {
    const codexHome = installedCodexHome(t);
    try {
        const outcome = runInstalledHook(codexHome, {
            agentType: "explorer",
            toolName: "exec_command",
            toolInput: { cmd: "python3 -c 'print(1)'" }
        });
        assert.equal(outcome.status, 2);
        const logContent = readFileSync(path.join(codexHome, "hooks", "hooks.log"), "utf8").trim();
        const record = JSON.parse(logContent) as Record<string, unknown>;
        assert.equal(record.event, "PreToolUse");
        assert.equal(record.hook, "role-sandbox");
        assert.equal(record.decision, "deny");
        assert.equal(record.policy, "read-only");
        assert.equal(record.role, "explorer");
        assert.equal(record.commandHead, "python3 -c 'print(1)'");
    } finally {
        rmSync(codexHome, { recursive: true, force: true });
    }
});

test("the installed hook writes denial logs under AUTODEV_HOME when configured", (t) => {
    const codexHome = installedCodexHome(t);
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));
    const runtimeHome = path.join(codexHome, "runtime-home");
    const outcome = runInstalledHook(
        codexHome,
        {
            agentType: "explorer",
            toolName: "apply_patch",
            toolInput: { input: "*** Begin Patch" }
        },
        runtimeHome
    );

    assert.equal(outcome.status, 2);
    const logPath = path.join(runtimeHome, "hooks", "hooks.log");
    const record = JSON.parse(readFileSync(logPath, "utf8")) as Record<string, unknown>;
    assert.equal(record.decision, "deny");
    const codexLogPath = path.join(codexHome, "hooks", "hooks.log");
    assert.equal(existsSync(codexLogPath), false);
});
