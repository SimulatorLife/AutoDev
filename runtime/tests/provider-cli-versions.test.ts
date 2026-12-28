import assert from "node:assert/strict";
import test from "node:test";

import { ProviderCliVersionService } from "../src/providers/cli-versions.ts";

function nodeCommand(command: string, script: string) {
    return {
        command,
        program: process.execPath,
        args: ["-e", script, "--"]
    };
}

async function readCliVersion(command: ReturnType<typeof nodeCommand>) {
    const service = new ProviderCliVersionService({
        providerIds: () => [command.command],
        env: process.env,
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: () => command
    });
    await service.refresh();
    return service.snapshot().providers[0]?.cli;
}

test("the service uses the CLI that serves each provider", async () => {
    const captured: Array<{ command: string; program: string }> = [];
    const service = new ProviderCliVersionService({
        providerIds: () => [
            "claude",
            "antigravity-gemini",
            "antigravity-claude-gpt",
            "codex",
            "minimax",
            "copilot",
            "opencli-chatgpt",
            "opencli-gemini",
            "not-a-provider"
        ],
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: (provider) => {
            if (provider === "claude") return { command: "claude", program: process.execPath, args: [] };
            if (provider.startsWith("antigravity-")) return { command: "agy", program: process.execPath, args: [] };
            return null;
        },
        capture: (command) => {
            captured.push({ command: command.command, program: command.program });
            return Promise.resolve({ ok: true, version: "1.2.3" });
        }
    });
    await service.refresh();

    const providers = service.snapshot().providers;
    const cliFor = (provider: string) => providers.find((entry) => entry.provider === provider)?.cli;
    assert.equal(cliFor("claude")?.command, "claude");
    assert.equal(cliFor("antigravity-gemini")?.command, "agy");
    assert.equal(cliFor("antigravity-claude-gpt")?.command, "agy");
    assert.equal(cliFor("codex")?.command, "codex");
    assert.equal(cliFor("minimax")?.command, "mcode");
    assert.equal(cliFor("copilot")?.command, "copilot");
    assert.equal(cliFor("opencli-chatgpt")?.command, "opencli");
    assert.equal(cliFor("opencli-gemini")?.command, "opencli");
    assert.equal(cliFor("not-a-provider")?.command, null);
    assert.equal(captured.find(({ command }) => command === "claude")?.program, process.execPath);
});

test("the service reports providers whose CLI is not installed", async () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude", "antigravity-gemini", "minimax", "copilot"],
        env: {
            PATH: "",
            HOME: "/nonexistent-home",
            CLAUDE_BIN: "/nonexistent-home/claude",
            MCODE_BIN: "/nonexistent-home/mcode",
            COPILOT_BIN: "/nonexistent-home/copilot"
        } as NodeJS.ProcessEnv
    });
    await service.refresh();

    for (const provider of service.snapshot().providers) {
        assert.equal(provider.cli.status, "unavailable");
        assert.equal(provider.cli.status === "unavailable" ? provider.cli.kind : "", "not-installed");
    }
});

test("the version read is the version the CLI printed", async () => {
    const capture = await readCliVersion(nodeCommand("claude", String.raw`process.stdout.write('2.1.280 (Claude Code)\n')`));
    assert.deepEqual(capture, {
        status: "observed",
        command: "claude",
        version: "2.1.280",
        observedAt: "2026-11-09T12:00:00.000Z"
    });
});

test("the version can be read when a CLI prints it on stderr", async () => {
    const capture = await readCliVersion(nodeCommand("claude", "process.stderr.write('2.1.280 (Claude Code)')"));
    assert.equal(capture?.status, "observed");
    assert.equal(capture?.status === "observed" ? capture.version : "", "2.1.280");
});

test("a CLI that prints no version is not read as one", async () => {
    const capture = await readCliVersion(nodeCommand("mcode", String.raw`process.stdout.write('command not found\n'); process.exitCode = 127`));
    assert.equal(capture?.status, "unavailable");
    assert.equal(capture?.status === "unavailable" ? capture.reason : "", "The mcode CLI exited with status 127 without reporting a version.");
});

test("a CLI that hangs is stopped rather than waited for", async () => {
    const capture = await readCliVersion(nodeCommand("codex", "setInterval(() => {}, 1_000)"));
    assert.equal(capture?.status, "unavailable");
    assert.equal(capture?.status === "unavailable" ? capture.reason : "", "Reading the codex CLI's version timed out.");
});

test("a CLI cannot exceed the combined stdout and stderr output bound", async () => {
    const capture = await readCliVersion(
        nodeCommand("copilot", "process.stdout.write('x'.repeat(5_000)); process.stderr.write('x'.repeat(5_000)); setInterval(() => {}, 1_000)")
    );
    assert.equal(capture?.status, "unavailable");
    assert.equal(capture?.status === "unavailable" ? capture.reason : "", "The copilot CLI's version output exceeded the size bound.");
});

test("a CLI that cannot start is reported as unavailable", async () => {
    const capture = await readCliVersion({
        command: "claude",
        program: "/no/such/autodev-cli",
        args: []
    });
    assert.equal(capture?.status, "unavailable");
    assert.equal(capture?.status === "unavailable" ? capture.reason : "", "The claude CLI could not be started.");
});

test("the service reports the version it read and the reason for the one it could not", async () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude", "codex"],
        env: { PATH: "", HOME: "/nonexistent-home" } as NodeJS.ProcessEnv,
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: (provider) => ({
            command: provider,
            program: `/opt/bin/${provider}`,
            args: []
        }),
        capture: (command) =>
            Promise.resolve(
                command.command === "codex"
                    ? { ok: true, version: "0.154.0" }
                    : {
                          ok: false,
                          reason: "The claude CLI did not report a version."
                      }
            )
    });
    await service.refresh();
    const snapshot = service.snapshot();
    assert.equal(snapshot.schema, "autodev-control-provider-versions-v1");
    assert.equal(snapshot.source, "runtime-provider-cli-versions");
    const claude = snapshot.providers.find((entry) => entry.provider === "claude");
    const codex = snapshot.providers.find((entry) => entry.provider === "codex");
    // The Codex CLI answered, so its version is the one it reported.
    assert.deepEqual(codex?.cli, {
        status: "observed",
        command: "codex",
        version: "0.154.0",
        observedAt: "2026-11-09T12:00:00.000Z"
    });
    // The Claude CLI is installed but would not answer, which is a different
    // fact from "it is not installed".
    assert.equal(claude?.cli.status, "unavailable");
    assert.equal(claude?.cli.status === "unavailable" ? claude.cli.kind : "", "not-readable");
    assert.equal(claude?.cli.status === "unavailable" ? claude.cli.command : "", "claude");
});

test("providers served by the same CLI share one version read per refresh", async () => {
    const reads: string[] = [];
    const service = new ProviderCliVersionService({
        providerIds: () => ["antigravity-gemini", "antigravity-claude-gpt"],
        env: { PATH: "", HOME: "/nonexistent-home" } as NodeJS.ProcessEnv,
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: () => ({ command: "agy", program: "/opt/bin/agy", args: [] }),
        capture: (command) => {
            reads.push(command.program);
            return Promise.resolve({ ok: true, version: "1.5.3" });
        }
    });
    await service.refresh();
    assert.deepEqual(reads, ["/opt/bin/agy"]);
    assert.deepEqual(
        service.snapshot().providers.map((entry) => entry.cli.status),
        ["observed", "observed"]
    );
});

test("an unreadable agy version is attributed to every Antigravity provider", async () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["antigravity-gemini", "antigravity-claude-gpt"],
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: () => ({ command: "agy", program: "/opt/bin/agy", args: [] }),
        capture: () =>
            Promise.resolve({
                ok: false,
                reason: "The agy CLI did not report a version."
            })
    });

    await service.refresh();

    assert.deepEqual(
        service.snapshot().providers.map(({ cli }) => cli),
        ["antigravity-gemini", "antigravity-claude-gpt"].map(() => ({
            status: "unavailable",
            kind: "not-readable",
            command: "agy",
            reason: "The agy CLI did not report a version.",
            lastAttemptAt: "2026-11-09T12:00:00.000Z"
        }))
    );
});

test("a CLI that is not installed is reported as not installed", async () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude"],
        env: { PATH: "", HOME: "/nonexistent-home" } as NodeJS.ProcessEnv,
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: () => null
    });
    await service.refresh();
    const entry = service.snapshot().providers.find((candidate) => candidate.provider === "claude");
    assert.equal(entry?.cli.status, "unavailable");
    assert.equal(entry?.cli.status === "unavailable" ? entry.cli.kind : "", "not-installed");
    assert.equal(entry?.cli.status === "unavailable" ? entry.cli.command : "", "claude");
});

test("a version nobody has read yet is not a version of zero", () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude"]
    });
    const entry = service.snapshot().providers.find((candidate) => candidate.provider === "claude");
    assert.equal(entry?.cli.status, "unavailable");
    assert.equal(entry?.cli.status === "unavailable" ? entry.cli.lastAttemptAt : "", null);
});

test("every provider gets an entry, including the ones with no CLI", async () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude", "not-a-provider"],
        env: { PATH: "", HOME: "/nonexistent-home" } as NodeJS.ProcessEnv,
        locate: (provider) => (provider === "claude" ? { command: "claude", program: "/opt/bin/claude", args: [] } : null)
    });
    await service.refresh();
    const providers = service.snapshot().providers.map((entry) => entry.provider);
    assert.deepEqual(providers, ["claude", "not-a-provider"]);
    const unknown = service.snapshot().providers.find((entry) => entry.provider === "not-a-provider");
    assert.equal(unknown?.cli.status === "unavailable" ? unknown.cli.reason : "", "This provider is not served by a local CLI.");
});

test("version capture forwards the service environment without leaking parent env", async () => {
    const customEnvironment = {
        AUTODEV_VERSION_PROBE_TOKEN: "2.3.4",
        PATH: process.env.PATH ?? ""
    } as NodeJS.ProcessEnv;
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude"],
        env: customEnvironment,
        locate: () => nodeCommand("claude", "process.stdout.write(process.env.USER ? '1.0.0' : process.env.AUTODEV_VERSION_PROBE_TOKEN || 'missing')")
    });
    await service.refresh();
    const entry = service.snapshot().providers.find((candidate) => candidate.provider === "claude");
    assert.equal(entry?.cli.status, "observed");
    assert.equal(entry?.cli.status === "observed" ? entry.cli.version : "", "2.3.4");
});

test("starting the service reads immediately and stopping cancels the active probe", async () => {
    let probeCount = 0;
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude"],
        now: () => new Date("2026-11-09T12:00:00.000Z"),
        locate: () => {
            probeCount += 1;
            return nodeCommand("claude", "setInterval(() => {}, 1_000)");
        },
        refreshIntervalMs: 60_000
    });

    service.start();
    service.stop();
    await service.settled();

    assert.equal(probeCount, 1);
    assert.deepEqual(service.snapshot().providers[0]?.cli, {
        status: "unavailable",
        kind: "not-readable",
        command: "claude",
        reason: "Reading the claude CLI's version was cancelled.",
        lastAttemptAt: "2026-11-09T12:00:00.000Z"
    });
    await service.refresh();
    assert.equal(probeCount, 1);
});
