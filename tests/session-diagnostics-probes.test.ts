import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { probe } from "../.rulesync/skills/autodev-session-diagnostics/scripts/mcp-probe.ts";
import { probeRuleLoading, ruleEntryLoads } from "../.rulesync/skills/autodev-session-diagnostics/scripts/rule-loading-probe.ts";

test("the MCP probe reports the tools, each call, and the stderr of a server that dies", async () => {
    const directory = mkdtempSync(join(tmpdir(), "autodev-mcp-probe-"));
    try {
        // A tiny MCP server: one tool that works, one that makes it exit like lsp-mcp-server did.
        const server = join(directory, "server.mjs");
        writeFileSync(
            server,
            String.raw`import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [ { name: "ok_tool" }, { name: "crash_tool" } ] } });
  else if (m.method === "tools/call" && m.params.name === "ok_tool") send({ jsonrpc: "2.0", id: m.id, result: { content: [ { type: "text", text: "fine" } ] } });
  else if (m.method === "tools/call") { process.stderr.write("spawn typescript-language-server ENOENT\n"); process.exit(1); }
});
`
        );
        const launcher = join(directory, "launcher.sh");
        writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${server}"\n`);
        chmodSync(launcher, 0o755);
        const result = await probe({
            server: "fake",
            cwd: directory,
            launcher,
            calls: [
                { tool: "ok_tool", args: {} },
                { tool: "crash_tool", args: {} }
            ],
            timeoutMs: 5000
        });
        assert.deepEqual(result.tools, ["ok_tool", "crash_tool"]);
        assert.deepEqual(
            result.calls.map((call) => [call.tool, call.ok]),
            [
                ["ok_tool", true],
                ["crash_tool", false]
            ]
        );
        assert.match(result.calls[1]?.text ?? "", /server exited/);
        assert.equal(result.exited?.code, 1);
        assert.match(result.stderrTail, /ENOENT/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a rules entry loads only when it resolves to a file directly in the rules directory", () => {
    const directory = mkdtempSync(join(tmpdir(), "autodev-rules-"));
    try {
        const rulesDirectory = join(directory, "rules");
        const outside = join(directory, "outside.rules");
        mkdirSync(rulesDirectory, { recursive: true });
        mkdirSync(join(rulesDirectory, "nested"), { recursive: true });
        writeFileSync(join(rulesDirectory, "default.rules"), "allow git\n");
        writeFileSync(outside, "allow git\n");
        symlinkSync(outside, join(rulesDirectory, "linked.rules"));
        writeFileSync(join(rulesDirectory, "nested", "default.rules"), "allow git\n");

        assert.equal(
            ruleEntryLoads(rulesDirectory, join(rulesDirectory, "default.rules")).loads,
            true,
            "a regular file directly in the rules directory is loaded"
        );
        assert.equal(
            ruleEntryLoads(rulesDirectory, join(rulesDirectory, "linked.rules")).loads,
            false,
            "a symlink is skipped by Codex, so the entry never lifts the sandbox"
        );
        assert.equal(
            ruleEntryLoads(rulesDirectory, join(rulesDirectory, "nested", "default.rules")).loads,
            false,
            "a file below the rules directory is not an entry Codex resolves"
        );
        assert.equal(typeof probeRuleLoading, "function");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
