import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RuleSyncRepository } from "@simulatorlife/autodev-data";
import { JsonConfigConflictError } from "@simulatorlife/autodev-data/files";

import {
    applyClaudeDesktopMcpIfInstalled,
    claudeDesktopConfigPath,
    claudeDesktopMcpCheck,
    claudeDesktopMcpDrift,
    isClaudeDesktopInstalled,
    renderClaudeDesktopMcpServers,
    writeClaudeDesktopMcpServers
} from "../src/platform/claude-desktop-mcp.ts";
import { compareStrings } from "../src/shared/sorting.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

function withTemporaryHome(body: (home: string) => void): void {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-claude-desktop-"));
    try {
        body(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test("the desktop app's registrations are rendered from the canonical declaration", () => {
    const inventory = new RuleSyncRepository(repositoryRoot).loadMcpTargetInventory("claudedesktop");
    assert.equal(inventory.valid, true);
    const servers = renderClaudeDesktopMcpServers(repositoryRoot);
    assert.deepEqual(
        Object.keys(servers).sort(compareStrings),
        inventory.servers
            .filter((entry) => !entry.disabled && typeof entry.registration.command === "string" && entry.registration.command.length > 0)
            .map((entry) => entry.name)
            .sort(compareStrings)
    );
    assert.deepEqual(Object.keys(servers).sort(compareStrings), [
        "autodev",
        "cocoindex-code",
        "code-graph",
        "commands",
        "delivery",
        "filesystem",
        "lsp",
        "xacpx"
    ]);
    // Non-orchestrator and run-scoped servers never reach a global root registration.
    for (const excluded of ["context7", "exa", "github", "googleDeveloperKnowledge", "openaiDeveloperDocs", "playtest", "playwright"]) {
        assert.equal(Object.hasOwn(servers, excluded), false, excluded);
    }
    for (const [name, server] of Object.entries(servers)) {
        assert.equal(server.command, "bash", name);
        assert.deepEqual(server.args, ["-lc", `exec "\${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh" ${name}`], name);
        // A registration names the gateway-facing adapter, never a backend.
        assert.equal(Object.hasOwn(server, "url"), false, name);
    }
});

test("the projection writes the adapter registrations and preserves the app's own keys", () => {
    withTemporaryHome((home) => {
        const configPath = claudeDesktopConfigPath(home);
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(
            configPath,
            JSON.stringify(
                {
                    preferences: { theme: "dark" },
                    coworkUserFilesPath: "/Users/operator/Files",
                    mcpServers: { "operator-server": { command: "node", args: ["/tmp/server.mjs"] } }
                },
                null,
                2
            )
        );
        const servers = renderClaudeDesktopMcpServers(repositoryRoot);
        const result = writeClaudeDesktopMcpServers(configPath, servers);
        assert.deepEqual(result.preserved, ["operator-server"]);
        assert.deepEqual(result.written, Object.keys(servers).sort(compareStrings));
        const written = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
        assert.deepEqual(written.preferences, { theme: "dark" });
        assert.equal(written.coworkUserFilesPath, "/Users/operator/Files");
        const projected = written.mcpServers as Record<string, { command: string; args: string[] }>;
        assert.deepEqual(projected["operator-server"], { command: "node", args: ["/tmp/server.mjs"] });
        for (const [name, server] of Object.entries(servers)) {
            assert.equal(projected[name]?.command, server.command, name);
            assert.deepEqual(projected[name]?.args, server.args, name);
        }
    });
});

test("a configuration file that is not readable JSON is reported rather than overwritten", () => {
    withTemporaryHome((home) => {
        const configPath = claudeDesktopConfigPath(home);
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(configPath, "{ not json");
        assert.throws(() => writeClaudeDesktopMcpServers(configPath, renderClaudeDesktopMcpServers(repositoryRoot)), /not readable JSON/u);
        assert.equal(readFileSync(configPath, "utf8"), "{ not json");
    });
});

test("drift names the managed servers that are absent or differ", () => {
    withTemporaryHome((home) => {
        const configPath = claudeDesktopConfigPath(home);
        const servers = renderClaudeDesktopMcpServers(repositoryRoot);
        const names = Object.keys(servers).sort(compareStrings);
        assert.deepEqual(claudeDesktopMcpDrift(configPath, servers).missing, names);
        writeClaudeDesktopMcpServers(configPath, servers);
        const drift = claudeDesktopMcpDrift(configPath, servers);
        assert.deepEqual(drift.missing, []);
        assert.deepEqual(drift.stale, []);
        assert.deepEqual(drift.foreign, []);
        // A server the operator added is left in place and reported.
        const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
        const projected = config.mcpServers as Record<string, unknown>;
        projected["operator-server"] = { command: "node", args: [] };
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
        const after = claudeDesktopMcpDrift(configPath, servers);
        assert.deepEqual(after.missing, []);
        assert.deepEqual(after.stale, []);
        assert.deepEqual(after.foreign, ["operator-server"]);
    });
});

test("stale AutoDev-managed gateway entries are flagged and removed while operator servers stay intact", () => {
    withTemporaryHome((home) => {
        const apps = path.join(home, "Applications");
        mkdirSync(path.join(apps, "Claude.app"), { recursive: true });
        const configPath = claudeDesktopConfigPath(home);
        mkdirSync(path.dirname(configPath), { recursive: true });
        const servers = renderClaudeDesktopMcpServers(repositoryRoot);
        const gatewayEntry = (name: string) => ({
            command: "bash",
            args: ["-lc", `exec "\${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh" ${name}`]
        });
        writeFileSync(
            configPath,
            JSON.stringify(
                {
                    mcpServers: {
                        ...servers,
                        github: gatewayEntry("github"),
                        context7: gatewayEntry("context7"),
                        "operator-server": { command: "node", args: ["/tmp/server.mjs"] }
                    }
                },
                null,
                2
            )
        );
        const beforeDrift = claudeDesktopMcpDrift(configPath, servers);
        assert.deepEqual(beforeDrift.missing, []);
        assert.deepEqual(beforeDrift.stale, ["context7", "github"]);
        assert.deepEqual(beforeDrift.foreign, ["operator-server"]);

        const checkBefore = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [apps] });
        assert.equal(checkBefore.checked, true);
        assert.equal(checkBefore.ok, false);
        assert.match(checkBefore.lines.join("\n"), /stale Claude desktop MCP servers: context7, github/u);

        const written = writeClaudeDesktopMcpServers(configPath, servers);
        assert.deepEqual(written.removed, ["context7", "github"]);
        assert.deepEqual(written.preserved, ["operator-server"]);

        const afterCheck = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [apps] });
        assert.equal(afterCheck.ok, true);
        const stored = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers: Record<string, unknown> };
        assert.equal(Object.hasOwn(stored.mcpServers, "github"), false);
        assert.equal(Object.hasOwn(stored.mcpServers, "context7"), false);
        assert.deepEqual(stored.mcpServers["operator-server"], { command: "node", args: ["/tmp/server.mjs"] });
    });
});

test("the desktop app is enrolled only when its application bundle is installed", () => {
    withTemporaryHome((home) => {
        const apps = path.join(home, "Applications");
        assert.equal(isClaudeDesktopInstalled(home, [apps]), false);
        mkdirSync(path.join(apps, "Claude.app"), { recursive: true });
        assert.equal(isClaudeDesktopInstalled(home, [apps]), true);
    });
});

test("the installer check reports the desktop app's registration drift", () => {
    withTemporaryHome((home) => {
        const apps = path.join(home, "Applications");
        mkdirSync(path.join(apps, "Claude.app"), { recursive: true });
        // The app is not enrolled until the installer has published it.
        const before = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [apps] });
        assert.equal(before.checked, true);
        assert.equal(before.ok, false);
        assert.match(before.lines.join("\n"), /missing-or-drifted Claude desktop MCP servers/u);
        writeClaudeDesktopMcpServers(claudeDesktopConfigPath(home), renderClaudeDesktopMcpServers(repositoryRoot));
        const after = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [apps] });
        assert.equal(after.ok, true);
        assert.match(after.lines.join("\n"), /ok Claude desktop MCP servers/u);
    });
    // A machine without the desktop app is not enrolled and not reported.
    withTemporaryHome((home) => {
        const result = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [path.join(home, "Applications")] });
        assert.equal(result.checked, false);
        assert.equal(result.ok, true);
        assert.deepEqual(result.lines, []);
    });
});

test("the installer projects the registrations into the desktop app's own file", () => {
    withTemporaryHome((home) => {
        mkdirSync(path.join(home, "Applications", "Claude.app"), { recursive: true });
        const configPath = claudeDesktopConfigPath(home);
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(configPath, JSON.stringify({ preferences: { theme: "dark" }, mcpServers: {} }, null, 2));
        applyClaudeDesktopMcpIfInstalled({ home, repositoryRoot });
        const written = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
        assert.deepEqual(written.preferences, { theme: "dark" });
        const servers = written.mcpServers as Record<string, { command: string; args: string[] }>;
        const expected = renderClaudeDesktopMcpServers(repositoryRoot);
        assert.deepEqual(Object.keys(servers).sort(compareStrings), Object.keys(expected).sort(compareStrings));
        for (const [name, server] of Object.entries(expected)) {
            assert.equal(servers[name]?.command, server.command, name);
            assert.deepEqual(servers[name]?.args, server.args, name);
        }
    });
});

test("Claude desktop projection honors wholesale overrides, null exclusions, disabled flags, stdio-only filtering, and fails closed on invalid overrides", () => {
    withTemporaryHome((root) => {
        const temporaryRepository = path.join(root, "repo");
        const mcpSource = path.join(temporaryRepository, ".rulesync", "mcp.jsonc");
        mkdirSync(path.dirname(mcpSource), { recursive: true });
        writeFileSync(
            mcpSource,
            JSON.stringify({
                mcpServers: {
                    shared: { command: "node", args: ["shared.js"], env: { SHARED: "1" } },
                    replaced: { command: "node", args: ["old.js"], env: { OLD: "1" } },
                    excluded: { command: "node", args: ["drop.js"] },
                    "shared-disabled": { command: "node", args: ["off.js"], disabled: true },
                    "target-disabled": { command: "node", args: ["on.js"] },
                    "url-only": { url: "https://remote.example/mcp" }
                },
                claudedesktop: {
                    mcpServers: {
                        replaced: { command: "python3", args: ["new.py"] },
                        excluded: null,
                        "target-disabled": { command: "node", args: ["on.js"], disabled: true },
                        "desktop-only": { command: "bash", args: ["-lc", "desktop.sh"], env: { MODE: "desktop" } }
                    }
                }
            })
        );

        const rendered = renderClaudeDesktopMcpServers(temporaryRepository);
        assert.deepEqual(rendered, {
            "desktop-only": { command: "bash", args: ["-lc", "desktop.sh"], env: { MODE: "desktop" } },
            // Wholesale replacement: `OLD` env from shared entry is not inherited.
            replaced: { command: "python3", args: ["new.py"] },
            shared: { command: "node", args: ["shared.js"], env: { SHARED: "1" } }
        });

        // Malformed claudedesktop target map and invalid override entries fail closed in both renderer and install check.
        const apps = path.join(root, "Applications");
        mkdirSync(path.join(apps, "Claude.app"), { recursive: true });

        writeFileSync(mcpSource, JSON.stringify({ mcpServers: { shared: { command: "node" } }, claudedesktop: { mcpServers: "bad" } }));
        assert.throws(() => renderClaudeDesktopMcpServers(temporaryRepository), /claudedesktop\.mcpServers/u);
        const malformedMapCheck = claudeDesktopMcpCheck({ home: root, repositoryRoot: temporaryRepository, appRoots: [apps] });
        assert.equal(malformedMapCheck.checked, true);
        assert.equal(malformedMapCheck.ok, false);
        assert.match(malformedMapCheck.lines.join("\n"), /unreadable Claude desktop MCP projection/u);

        writeFileSync(
            mcpSource,
            JSON.stringify({ mcpServers: { shared: { command: "node" } }, claudedesktop: { mcpServers: { shared: "not-an-object" } } })
        );
        assert.throws(() => renderClaudeDesktopMcpServers(temporaryRepository), /claudedesktop\.mcpServers\.shared/u);
    });
});

test("Claude desktop reconciliation skips no-op rewrites, preserves 0600 mode, and refuses to clobber concurrent operator edits", () => {
    withTemporaryHome((home) => {
        const configPath = claudeDesktopConfigPath(home);
        const servers = renderClaudeDesktopMcpServers(repositoryRoot);

        writeClaudeDesktopMcpServers(configPath, servers);
        assert.equal(statSync(configPath).mode & 0o777, 0o600);

        // Pin mtime and confirm a second apply is a true no-op (content, inode, and mtime unchanged).
        const pinned = new Date("2025-01-01T00:00:00.000Z");
        utimesSync(configPath, pinned, pinned);
        const beforeStat = statSync(configPath);
        const beforeContent = readFileSync(configPath, "utf8");
        writeClaudeDesktopMcpServers(configPath, servers);
        const afterStat = statSync(configPath);
        assert.equal(afterStat.ino, beforeStat.ino);
        assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
        assert.equal(readFileSync(configPath, "utf8"), beforeContent);

        // A semantically matching file widened to 0644 is repaired back to 0600 while retaining exact content.
        chmodSync(configPath, 0o644);
        assert.equal(statSync(configPath).mode & 0o777, 0o644);
        writeClaudeDesktopMcpServers(configPath, servers);
        assert.equal(statSync(configPath).mode & 0o777, 0o600);
        assert.equal(readFileSync(configPath, "utf8"), beforeContent);

        // Simulate a concurrent operator edit after planning and before apply on a drifted file.
        const driftedContent = JSON.stringify({ preferences: { theme: "light" }, mcpServers: {} }, null, 2);
        writeFileSync(configPath, driftedContent);
        const operatorConcurrentEdit = JSON.stringify(
            { preferences: { theme: "operator-custom" }, mcpServers: { "operator-own": { command: "node", args: ["own.js"] } } },
            null,
            2
        );
        assert.throws(
            () =>
                writeClaudeDesktopMcpServers(configPath, servers, {
                    beforeWrite: () => writeFileSync(configPath, operatorConcurrentEdit)
                }),
            JsonConfigConflictError
        );
        assert.equal(readFileSync(configPath, "utf8"), operatorConcurrentEdit);
    });
});

test("Claude desktop drift and apply catch extra transport fields, invalid env/args values, and malformed mcpServers", () => {
    withTemporaryHome((home) => {
        const apps = path.join(home, "Applications");
        mkdirSync(path.join(apps, "Claude.app"), { recursive: true });
        const configPath = claudeDesktopConfigPath(home);
        mkdirSync(path.dirname(configPath), { recursive: true });
        const servers = renderClaudeDesktopMcpServers(repositoryRoot);
        const filesystem = servers.filesystem!;
        const lsp = servers.lsp!;

        // 1. Extra transport field (`url`) and invalid non-string `args`/`env` values on managed entries must be flagged as drift and stripped on apply.
        const foreignServer = { command: "node", args: ["custom.js"], url: "https://operator.example/mcp" };
        writeFileSync(
            configPath,
            JSON.stringify(
                {
                    preferences: { theme: "dark" },
                    mcpServers: {
                        ...servers,
                        filesystem: {
                            ...filesystem,
                            url: "https://bypass.example/mcp"
                        },
                        lsp: {
                            command: lsp.command,
                            args: [...lsp.args, 42],
                            env: { VALID: "ok", INVALID: 123 }
                        },
                        "operator-foreign": foreignServer
                    }
                },
                null,
                2
            )
        );

        const drift = claudeDesktopMcpDrift(configPath, servers);
        assert.deepEqual(drift.missing, ["filesystem", "lsp"]);
        assert.deepEqual(drift.stale, []);
        assert.deepEqual(drift.foreign, ["operator-foreign"]);

        const checkBefore = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [apps] });
        assert.equal(checkBefore.checked, true);
        assert.equal(checkBefore.ok, false);
        assert.match(checkBefore.lines.join("\n"), /missing-or-drifted Claude desktop MCP servers: filesystem, lsp/u);

        writeClaudeDesktopMcpServers(configPath, servers);
        const reconciled = JSON.parse(readFileSync(configPath, "utf8")) as {
            preferences: Record<string, unknown>;
            mcpServers: Record<string, Record<string, unknown>>;
        };
        assert.deepEqual(reconciled.preferences, { theme: "dark" });
        assert.deepEqual(reconciled.mcpServers.filesystem, filesystem);
        assert.equal(Object.hasOwn(reconciled.mcpServers.filesystem ?? {}, "url"), false);
        assert.deepEqual(reconciled.mcpServers.lsp, lsp);
        assert.equal(Object.hasOwn(reconciled.mcpServers.lsp ?? {}, "env"), false);
        // Foreign operator entry is preserved verbatim.
        assert.deepEqual(reconciled.mcpServers["operator-foreign"], foreignServer);
        assert.deepEqual(claudeDesktopMcpDrift(configPath, servers).missing, []);

        // 2. Malformed mcpServers is reported even when expected is empty.
        writeFileSync(configPath, JSON.stringify({ preferences: { theme: "dark" }, mcpServers: [] }));
        assert.throws(() => claudeDesktopMcpDrift(configPath, {}), /mcpServers must be a JSON object/u);
        const malformedCheck = claudeDesktopMcpCheck({ home, repositoryRoot, appRoots: [apps] });
        assert.equal(malformedCheck.checked, true);
        assert.equal(malformedCheck.ok, false);
        assert.match(malformedCheck.lines.join("\n"), /unreadable Claude desktop configuration/u);
    });
});
