import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";

import { ndJsonStream } from "@agentclientprotocol/sdk";

import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { connectLiveAcpSession } from "../src/xacpx/acp-session-connect.ts";

ensureLocalAdmission(process.env.CODEX_HOME!);

interface NativeCliLaunch {
    readonly args: readonly string[];
    readonly model: string | null;
    readonly initialize: {
        readonly request: { readonly systemPrompt?: readonly string[]; readonly mcpServers?: Readonly<Record<string, unknown>> };
    };
}

/**
A stand-in for the native Claude CLI. It records how the adapter started it and
the adapter's first control request, then exits: no account or network is used.
*/
function writeRecordingClaudeCli(file: string, recording: string): void {
    writeFileSync(
        file,
        String.raw`#!${process.execPath}
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") {
    process.stdout.write("{}");
    process.exit(0);
}
let input = "";
process.stdin.on("data", (chunk) => {
    input += chunk;
    const end = input.indexOf("\n");
    if (end === -1) return;
    const initialize = JSON.parse(input.slice(0, end));
    writeFileSync(${JSON.stringify(recording)}, JSON.stringify({ args, model: process.env.ANTHROPIC_MODEL ?? null, initialize }));
    process.exit(1);
});
`,
        { mode: 0o755 }
    );
}

test(
    "the pinned Claude ACP adapter starts the native CLI with the role's prompt, tool boundary, model and effort",
    {
        timeout: 60_000,
        skip: process.platform === "win32" && "the recording CLI is a POSIX executable script"
    },
    async () => {
        const temporaryRoot = realpathSync(tmpdir());
        const directory = mkdtempSync(path.join(temporaryRoot, "autodev-claude-acp-launch-"));
        const recording = path.join(directory, "launch.json");
        const cli = path.join(directory, "claude.cjs");
        const cwd = path.join(directory, "workspace");
        mkdirSync(cwd);
        writeRecordingClaudeCli(cli, recording);
        const systemPrompt = "You are the read-only explorer role.";
        try {
            const launch = buildAcpProviderLaunchSpec({
                provider: "claude",
                role: "explorer",
                model: "claude-opus-4-8",
                reasoningEffort: "high",
                cwd,
                systemPrompt,
                sessionId: "claude-acp-launch",
                env: { ...process.env, HOME: directory, CLAUDE_BIN: cli, CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-fixture-token" }
            });
            assert.equal(launch.env.CLAUDE_CODE_EXECUTABLE, cli);
            const turn = connectLiveAcpSession(
                { sessionId: "claude-acp-launch", role: "explorer", cwd, systemPrompt, promptOrTask: "unused" },
                launch,
                () => {
                    const child = spawn(launch.program, [...launch.programArgs, ...launch.args], {
                        cwd,
                        env: launch.env,
                        stdio: ["pipe", "pipe", "ignore"]
                    });
                    const exited = once(child, "exit");
                    return {
                        target: ndJsonStream(
                            Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
                            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
                        ),
                        close: async () => {
                            child.kill("SIGKILL");
                            await exited;
                        }
                    };
                }
            );
            // The recording CLI serves no session, so startup itself must fail.
            await assert.rejects(turn);
            assert.ok(existsSync(recording), "the adapter never started the native CLI");
            const started = JSON.parse(readFileSync(recording, "utf8")) as NativeCliLaunch;

            assert.ok(started.args.includes("--tools="), "native tools must be disabled");
            assert.ok(started.args.includes("--strict-mcp-config"));
            assert.ok(started.args.includes("--setting-sources=user"));
            assert.ok(started.args.includes("--disable-slash-commands"));
            assert.ok(started.args.includes("--effort=high"));
            assert.equal(started.model, "claude-opus-4-8");
            assert.deepEqual(started.initialize.request.systemPrompt, [systemPrompt]);
            assert.deepEqual(new Set(Object.keys(started.initialize.request.mcpServers ?? {})), new Set(roleContract("explorer").mcp));
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }
);
