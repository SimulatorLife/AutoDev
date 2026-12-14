import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseTurnsFile, type SseEvent, startRecorder } from "../../autodev-request-capture/scripts/responses-recorder.ts";

const EXAMPLE_TURNS = new URL("../../autodev-request-capture/examples/exec-command.turns.json", import.meta.url);
const MODEL_CATALOG = fileURLToPath(new URL("../../../../config/catalogs/minimax-model-catalog.json", import.meta.url));

export interface ProbeConfigOptions {
    readonly port: number;
    readonly writableRoots?: readonly string[];
    readonly sandboxMode?: boolean;
}

export interface RecordedCodexRunOptions {
    readonly codex: string;
    readonly root: string;
    readonly home: string;
    readonly work: string;
    readonly turns: readonly SseEvent[][];
    readonly buildConfigToml: (port: number) => string;
}

export interface RecordedCodexRunResult {
    readonly code: number | null;
    readonly stderr: string;
    readonly detail: string;
}

/**
Build the probe recorder `config.toml` scalars and tables for an isolated `CODEX_HOME`.
*/
export function probeConfigParts({ port, writableRoots, sandboxMode = true }: ProbeConfigOptions): {
    readonly scalars: readonly string[];
    readonly tables: readonly string[];
} {
    const scalars = [
        'model = "MiniMax-M3"',
        'model_provider = "probe"',
        "model_catalog_json = " + JSON.stringify(MODEL_CATALOG),
        sandboxMode ? 'sandbox_mode = "workspace-write"' : "",
        'approval_policy = "never"'
    ].filter((line) => line !== "");
    const tables = [
        ...(writableRoots === undefined
            ? []
            : ["[sandbox_workspace_write]", "writable_roots = [" + writableRoots.map((root) => JSON.stringify(root)).join(", ") + "]"]),
        "[model_providers.probe]",
        'name = "probe recorder"',
        'base_url = "http://127.0.0.1:' + port + '/v1"',
        'env_key = "PROBE_API_KEY"',
        'wire_api = "responses"',
        "requires_openai_auth = false"
    ];
    return { scalars, tables };
}

/**
Read and transform the canonical `exec-command.turns.json` fixture into scripted SSE turns.
*/
export function readExampleProbeTurns(transform: (raw: string) => string): SseEvent[][] {
    const raw = readFileSync(EXAMPLE_TURNS, "utf8");
    return parseTurnsFile(JSON.parse(transform(raw)) as unknown);
}

/**
The tool result the model saw, which is where a policy or sandbox rejection shows up.
*/
export function recordedToolOutput(record: string): string | null {
    if (!existsSync(record)) return null;
    const lines = readFileSync(record, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "");
    for (const line of lines.reverse()) {
        let body: { input?: unknown };
        try {
            body = (JSON.parse(line) as { body?: { input?: unknown } }).body ?? {};
        } catch {
            continue;
        }
        const input = body.input;
        if (!Array.isArray(input)) continue;
        for (const item of input) {
            const entry = item as { type?: unknown; output?: unknown } | null;
            if (entry?.type === "function_call_output" && typeof entry.output === "string") return entry.output;
        }
    }
    return null;
}

async function closeServer(server: Server): Promise<void> {
    await new Promise<void>((resolve) => {
        server.close(() => {
            resolve();
        });
    });
}

async function runCodex(codex: string, home: string, work: string): Promise<{ code: number | null; stderr: string }> {
    const child = spawn(codex, ["exec", "--skip-git-repo-check", "go"], {
        cwd: work,
        env: { ...process.env, CODEX_HOME: home, PROBE_API_KEY: "probe" },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
    });
    child.stdout.resume();
    const code = await new Promise<number | null>((resolve) => {
        child.on("close", (value) => resolve(value));
    });
    return { code, stderr };
}

/**
Start the local probe recorder, write `config.toml`, run Codex once, and return the recorded tool output.
*/
export async function runRecordedCodexCase(options: RecordedCodexRunOptions): Promise<RecordedCodexRunResult> {
    const record = path.join(options.root, "record.jsonl");
    const server = await startRecorder({
        port: 0,
        record,
        turns: [...options.turns]
    });
    let run: { code: number | null; stderr: string };
    try {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        writeFileSync(path.join(options.home, "config.toml"), options.buildConfigToml(port));
        run = await runCodex(options.codex, options.home, options.work);
    } finally {
        await closeServer(server);
    }
    return {
        code: run.code,
        stderr: run.stderr,
        detail: recordedToolOutput(record) ?? run.stderr.trim()
    };
}

/**
Read the probed Codex binary's reported version string.
*/
export function codexVersion(binary: string): Promise<string> {
    return new Promise((resolve) => {
        const child = spawn(binary, ["--version"], {
            stdio: ["ignore", "pipe", "pipe"]
        });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
        });
        child.stderr.resume();
        child.on("close", () => resolve(output.trim() || binary + " (version unavailable)"));
    });
}
