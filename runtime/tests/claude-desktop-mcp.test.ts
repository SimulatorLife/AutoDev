import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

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
    const servers = renderClaudeDesktopMcpServers(repositoryRoot);
    assert.deepEqual(Object.keys(servers).sort(compareStrings), [
        "autodev",
        "cocoindex-code",
        "codegraphcontext",
        "commands",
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
