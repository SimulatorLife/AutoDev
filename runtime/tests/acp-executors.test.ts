import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ProviderCliVersionService } from "../src/providers/cli-versions.ts";
import {
    findAcpExecutor,
    findVendorCliBinary,
    locateProviderCli,
    providerCliIdentity,
    VERSIONED_PROVIDER_ROUTES
} from "../src/shared/acp-executors.ts";

function executable(directory: string, name: string): string {
    const file = path.join(directory, name);
    writeFileSync(file, "#!/bin/sh\necho 1.2.3\n");
    chmodSync(file, 0o755);
    return file;
}

test("one harness serves several routes under one executable identity", () => {
    for (const route of ["antigravity-gemini", "antigravity-claude-gpt"]) {
        assert.deepEqual(providerCliIdentity(route), { command: "agy", label: "Antigravity" });
    }
    assert.deepEqual(providerCliIdentity("minimax"), { command: "mcode", label: "MiniMax" });
});

test("only routes the descriptors list report a CLI, and the versioned list is exact", () => {
    assert.deepEqual(
        [...VERSIONED_PROVIDER_ROUTES],
        ["claude", "codex", "antigravity-gemini", "antigravity-claude-gpt", "copilot", "minimax", "opencli-chatgpt", "opencli-gemini"]
    );
    for (const route of ["antigravity", "antigravity-unregistered", "mcode"]) {
        assert.equal(providerCliIdentity(route), null);
        assert.equal(locateProviderCli(route), null);
    }
});

test("a present vendor CLI with a missing adapter has no ACP executor but an observable version command", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "acp-executors-"));
    try {
        const codex = executable(directory, "codex");
        const environment = { PATH: "", HOME: directory, CODEX_BIN: codex } as NodeJS.ProcessEnv;
        assert.deepEqual(locateProviderCli("codex", environment), { command: "codex", program: codex, args: [] });
        assert.equal(
            findAcpExecutor("codex", environment, () => null),
            null
        );
        const missingFile = path.join(directory, "missing-adapter.js");
        assert.equal(
            findAcpExecutor("codex", environment, () => missingFile),
            null
        );
        assert.deepEqual(
            findAcpExecutor("codex", environment, () => codex),
            { program: process.execPath, programArgs: [codex] }
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("browser transport and model-API routes are not ACP harnesses", () => {
    assert.deepEqual(providerCliIdentity("opencli-chatgpt"), { command: "opencli", label: "opencli" });
    assert.deepEqual(providerCliIdentity("opencli-gemini"), { command: "opencli", label: "opencli" });
    assert.equal(providerCliIdentity("some-model-api-provider"), null);
    assert.equal(locateProviderCli("some-model-api-provider"), null);
});

test("an explicit override locates the vendor CLI and launches it as the ACP executor when it is the harness", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "acp-executors-"));
    try {
        const copilot = executable(directory, "copilot");
        const environment = { PATH: "", HOME: directory, COPILOT_BIN: copilot } as NodeJS.ProcessEnv;
        assert.deepEqual(locateProviderCli("copilot", environment), { command: "copilot", program: copilot, args: [] });
        assert.deepEqual(findAcpExecutor("copilot", environment), { program: copilot, programArgs: [] });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a visible vendor CLI is not adapter readiness", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "acp-executors-"));
    try {
        const claude = executable(directory, "claude");
        const environment = { PATH: "", HOME: directory, CLAUDE_BIN: claude } as NodeJS.ProcessEnv;
        const located = locateProviderCli("claude", environment);
        assert.equal(located?.command, "claude");
        assert.equal(findVendorCliBinary("claude", environment), located?.program);
        // The adapter is read from the Runtime's own dependency closure, so it
        // is the same whether or not the vendor CLI is present.
        const adapter = findAcpExecutor("claude", environment);
        assert.notEqual(adapter?.program, located?.program);
        if (adapter) assert.equal(adapter.program, process.execPath);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a missing vendor CLI is missing for the version probe and the ACP executor", () => {
    const environment = {
        PATH: "",
        HOME: "/nonexistent-home",
        CLAUDE_BIN: "/nonexistent-home/claude",
        COPILOT_BIN: "/nonexistent-home/copilot",
        MCODE_BIN: "/nonexistent-home/mcode"
    } as NodeJS.ProcessEnv;
    for (const provider of ["claude", "copilot", "minimax"]) {
        assert.equal(locateProviderCli(provider, environment), null);
    }
    assert.equal(findAcpExecutor("claude", environment), null);
    assert.equal(findAcpExecutor("copilot", environment), null);
    assert.equal(findAcpExecutor("mcode", environment), null);
});

test("an unusable Codex override is absent to lookups but still throws from the raw vendor lookup", () => {
    const environment = { PATH: "", HOME: "/nonexistent-home", CODEX_BIN: "/nonexistent-home/codex" } as NodeJS.ProcessEnv;
    assert.equal(locateProviderCli("codex", environment), null);
    assert.equal(findAcpExecutor("codex", environment), null);
    assert.throws(() => findVendorCliBinary("codex", environment));
});

test("routes sharing one harness are probed once with exact command evidence", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "acp-executors-"));
    try {
        const agy = executable(directory, "agy");
        const probes: Array<{ command: string; program: string }> = [];
        const service = new ProviderCliVersionService({
            providerIds: () => ["antigravity-gemini", "antigravity-claude-gpt"],
            env: { PATH: "", HOME: directory, AGY_CLI_PATH: agy } as NodeJS.ProcessEnv,
            now: () => new Date("2026-11-09T12:00:00.000Z"),
            capture: (command) => {
                probes.push({ command: command.command, program: command.program });
                return Promise.resolve({ ok: true, version: "1.2.3" });
            }
        });
        await service.refresh();
        assert.equal(probes.length, 1);
        assert.deepEqual(probes[0]?.command, "agy");
        for (const entry of service.snapshot().providers) {
            assert.equal(entry.cli.status === "observed" ? entry.cli.version : "", "1.2.3");
            assert.equal(entry.cli.command, "agy");
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
