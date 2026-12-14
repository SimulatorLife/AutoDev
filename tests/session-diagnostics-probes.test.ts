import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    codexVersion,
    probeConfigParts,
    recordedToolOutput,
    runRecordedCodexCase
} from "../.rulesync/skills/autodev-session-diagnostics/scripts/codex-probe-support.ts";
import { writeAccessTurns } from "../.rulesync/skills/autodev-session-diagnostics/scripts/git-write-access-probe.ts";
import { probe } from "../.rulesync/skills/autodev-session-diagnostics/scripts/mcp-probe.ts";
import { probeRuleLoading, probeTurns, ruleEntryLoads } from "../.rulesync/skills/autodev-session-diagnostics/scripts/rule-loading-probe.ts";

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

test("shared probe support builds recorder configs, turns, and recorded Codex runs hermetically", async () => {
    const withSandbox = probeConfigParts({ port: 41_234 });
    assert.ok(withSandbox.scalars.includes('sandbox_mode = "workspace-write"'));
    assert.ok(withSandbox.tables.includes('base_url = "http://127.0.0.1:41234/v1"'));
    assert.equal(
        withSandbox.tables.some((line) => line.startsWith("[sandbox_workspace_write]")),
        false
    );

    const withRoots = probeConfigParts({ port: 41_235, writableRoots: ["/tmp/work"], sandboxMode: false });
    assert.equal(withRoots.scalars.includes('sandbox_mode = "workspace-write"'), false);
    assert.ok(withRoots.tables.includes("[sandbox_workspace_write]"));
    assert.ok(withRoots.tables.includes('writable_roots = ["/tmp/work"]'));

    const ruleTurnText = JSON.stringify(probeTurns("echo custom-rule-check"));
    assert.match(ruleTurnText, /echo custom-rule-check/u);
    const writeTurnText = JSON.stringify(writeAccessTurns({ cmd: "git add file.txt", shell: "/bin/sh" }));
    assert.match(writeTurnText, /git add file\.txt/u);
    assert.match(writeTurnText, /\/bin\/sh/u);

    const directory = mkdtempSync(join(tmpdir(), "autodev-codex-probe-support-"));
    try {
        const recordPath = join(directory, "record.jsonl");
        assert.equal(recordedToolOutput(recordPath), null);
        writeFileSync(
            recordPath,
            [
                "not-json",
                JSON.stringify({ body: { input: [{ type: "function_call_output", output: "first" }] } }),
                JSON.stringify({ body: { input: [{ type: "function_call_output", output: "latest" }] } })
            ].join("\n")
        );
        assert.equal(recordedToolOutput(recordPath), "latest");

        const home = join(directory, "home");
        const work = join(directory, "work");
        mkdirSync(home, { recursive: true });
        mkdirSync(work, { recursive: true });
        const fakeCodex = join(directory, "fake-codex");
        writeFileSync(
            fakeCodex,
            `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.0.0-test"
  exit 0
fi
cat <<EOF > /dev/null
EOF
process_line="stub"
node - <<'NODE'
const { readFileSync } = require("node:fs");
const path = require("node:path");
const config = readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8");
const match = config.match(/base_url = "([^"]+)"/);
if (!match) process.exit(2);
fetch(match[1] + "/responses", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ input: [{ type: "function_call_output", output: "probe recorded result" }] })
}).then(() => process.exit(0), () => process.exit(1));
NODE
`
        );
        chmodSync(fakeCodex, 0o755);

        assert.equal(await codexVersion(fakeCodex), "codex-cli 0.0.0-test");
        const run = await runRecordedCodexCase({
            codex: fakeCodex,
            root: directory,
            home,
            work,
            turns: probeTurns(),
            buildConfigToml: (port) => [...probeConfigParts({ port }).scalars, "", ...probeConfigParts({ port }).tables, ""].join("\n")
        });
        assert.equal(run.code, 0);
        assert.equal(run.detail, "probe recorded result");
        assert.match(readFileSync(join(home, "config.toml"), "utf8"), /base_url = "http:\/\/127\.0\.0\.1:\d+\/v1"/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
