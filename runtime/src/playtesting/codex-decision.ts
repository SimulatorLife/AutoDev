/**
One bounded, tool-less Codex turn that answers a single structured question.

Smart-direct asks the operator's Codex account to choose one game action. The
turn runs as `codex exec` in a private `CODEX_HOME` that holds only a link to
the operator's login and a one-model catalogue, so it loads none of the
operator's configuration, hooks, instructions, skills or MCP servers. The
catalogue entry replaces Codex's built-in agent prompt with the caller's
instructions and offers no shell, so a decision costs its own prompt and
screenshot rather than a coding agent's preamble: measured on Codex 0.171,
about 2.4k input tokens with a screenshot against about 14.7k for the stock
prompt.
*/
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import { hasCodexLogin, linkCodexLogin, operatorCodexHome } from "@simulatorlife/autodev-runtime/shared/codex-login";
import { resolveCodexBinary, runtimeNodePath } from "@simulatorlife/autodev-runtime/shared/executables";

const CATALOG_FILE = "decision-model-catalog.json";
const KILL_GRACE_MS = 2000;
/**
Codex settings that would otherwise put tools, connectors or memory into the
decision turn. The catalogue entry already omits the shell and the agent
prompt; these switch off what Codex adds on top of the model's own entry.
*/
const TOOL_LESS_OVERRIDES = [
    "features.shell_tool=false",
    'web_search="disabled"',
    "features.apps=false",
    "features.browser_use=false",
    "features.computer_use=false",
    "features.code_mode_host=false",
    "features.memories=false",
    "features.goals=false",
    "features.multi_agent=false",
    "features.view_image=false",
    "skills.include_instructions=false",
    "skills.bundled.enabled=false"
] as const;
/**
The process environment a decision turn needs: where the binary lives and
which home it reads. No Runtime credential reaches it.
*/
const INHERITED_ENVIRONMENT = ["PATH", "LANG", "LC_ALL", "TMPDIR"] as const;

export interface CodexDecisionRequest {
    /**
  The Codex model slug that answers.
  */
    readonly model: string;
    /**
  The reasoning effort the turn runs with, or `null` when the Router left the
  native default unspecified.

  A null effort is not a missing value to fill in: the Router declined to name
  an effort, so the executor runs with whatever the model defaults to rather
  than with a value chosen outside the policy.
  */
    readonly reasoningEffort: "low" | "medium" | "high" | null;
    /**
  The whole system prompt the model sees.
  */
    readonly instructions: string;
    readonly prompt: string;
    /**
  One PNG the model sees alongside the prompt.
  */
    readonly image: Uint8Array;
    /**
  Strict JSON Schema the final answer must satisfy.
  */
    readonly outputSchema: Record<string, unknown>;
    /**
  The turn's working directory: a private, source-empty root.
  */
    readonly workspacePath: string;
    /**
  Bound on the event stream the turn writes; a turn that writes more is
  stopped and reported as too large.
  */
    readonly maxOutputBytes: number;
    readonly signal: AbortSignal;
}

export interface CodexDecisionUsage {
    readonly inputTokens: number;
    readonly outputTokens: number;
}

export interface CodexDecisionResult {
    /**
  The final answer's text, or null when the turn answered nothing.
  */
    readonly text: string | null;
    /**
  Null when the turn reported no usage.
  */
    readonly usage: CodexDecisionUsage | null;
}

export type CodexDecisionFailure = "unavailable" | "failed" | "too-large" | "aborted";

export class CodexDecisionError extends Error {
    readonly failure: CodexDecisionFailure;

    constructor(failure: CodexDecisionFailure, message: string) {
        super(message);
        this.name = "CodexDecisionError";
        this.failure = failure;
    }
}

export type CodexDecisionRunner = (request: CodexDecisionRequest) => Promise<CodexDecisionResult>;

/**
The one-model catalogue entry a decision turn runs on: the caller's
instructions in place of Codex's agent prompt, and no shell.
*/
function decisionModelEntry(model: string, instructions: string): Record<string, unknown> {
    return {
        slug: model,
        display_name: model,
        description: "AutoDev single-answer decision turn.",
        base_instructions: instructions,
        model_messages: { instructions_template: instructions },
        default_reasoning_level: "medium",
        supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({
            effort,
            description: `${effort} reasoning`
        })),
        shell_type: "disabled",
        visibility: "list",
        supported_in_api: true,
        priority: 0,
        context_window: 400_000,
        max_context_window: 400_000,
        supports_parallel_tool_calls: false,
        supports_reasoning_summaries: false,
        support_verbosity: true,
        supports_search_tool: false,
        include_apps_usage_instructions: false,
        include_plugin_usage_instructions: false,
        include_skills_usage_instructions: false,
        truncation_policy: { mode: "tokens", limit: 10_000 },
        experimental_supported_tools: [],
        use_responses_lite: true,
        input_modalities: ["text", "image"]
    };
}

function tomlString(value: string): string {
    return JSON.stringify(value);
}

/**
The `codex exec` arguments for one decision turn.
*/
function codexDecisionArguments(
    request: CodexDecisionRequest,
    files: {
        readonly catalog: string;
        readonly image: string;
        readonly schema: string;
    }
): string[] {
    return [
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
        "--sandbox",
        "read-only",
        "--cd",
        request.workspacePath,
        "--model",
        request.model,
        "-c",
        `model_catalog_json=${tomlString(files.catalog)}`,
        // An unspecified effort is left to the model: the Router declined to name
        // one, and inventing `model_reasoning_effort` here would be a decision
        // made outside the policy that owns it.
        ...(request.reasoningEffort === null ? [] : ["-c", `model_reasoning_effort=${tomlString(request.reasoningEffort)}`]),
        ...TOOL_LESS_OVERRIDES.flatMap((override) => ["-c", override]),
        "--image",
        files.image,
        "--output-schema",
        files.schema,
        "-"
    ];
}

/**
Read the turn's answer and usage from its `--json` event stream.
*/
export function parseCodexDecisionEvents(stream: string): CodexDecisionResult {
    let text: string | null = null;
    let usage: CodexDecisionUsage | null = null;
    for (const line of stream.split("\n")) {
        if (!line.trim()) continue;
        let event: unknown;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (!isRecord(event)) continue;
        if (event.type === "turn.failed") {
            throw new CodexDecisionError("failed", "The Codex decision turn failed.");
        }
        if (event.type === "item.completed" && isRecord(event.item) && event.item.type === "agent_message" && typeof event.item.text === "string") {
            text = event.item.text;
        }
        if (event.type !== "turn.completed" || !isRecord(event.usage)) continue;
        const { input_tokens: input, output_tokens: output } = event.usage;
        if (Number.isSafeInteger(input) && (input as number) >= 0 && Number.isSafeInteger(output) && (output as number) >= 0) {
            usage = {
                inputTokens: input as number,
                outputTokens: output as number
            };
        }
    }
    return { text, usage };
}

function decisionEnvironment(home: string, codexHome: string): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = { HOME: home, CODEX_HOME: codexHome };
    for (const name of INHERITED_ENVIRONMENT) {
        const value = process.env[name];
        if (value !== undefined) environment[name] = value;
    }
    return environment;
}

function runCodexProcess(
    binary: string,
    arguments_: readonly string[],
    environment: NodeJS.ProcessEnv,
    request: CodexDecisionRequest
): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        if (request.signal.aborted) {
            reject(new CodexDecisionError("aborted", "The decision was aborted."));
            return;
        }
        const child = spawn(binary, arguments_, {
            cwd: request.workspacePath,
            env: { ...environment, PATH: runtimeNodePath(environment) },
            stdio: ["pipe", "pipe", "ignore"]
        });
        const chunks: Buffer[] = [];
        let outputBytes = 0;
        let stopReason: CodexDecisionFailure | null = null;
        let forceKill: NodeJS.Timeout | undefined;
        const stop = (reason: CodexDecisionFailure): void => {
            if (stopReason !== null) return;
            stopReason = reason;
            child.kill("SIGTERM");
            forceKill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
            forceKill.unref();
        };
        const onAbort = (): void => stop("aborted");
        request.signal.addEventListener("abort", onAbort, { once: true });
        child.stdout.on("data", (chunk: Buffer) => {
            outputBytes += chunk.byteLength;
            if (outputBytes > request.maxOutputBytes) {
                stop("too-large");
                return;
            }
            chunks.push(chunk);
        });
        child.stdin.on("error", () => undefined);
        child.stdin.end(request.prompt);
        const settle = (error: CodexDecisionError | null): void => {
            request.signal.removeEventListener("abort", onAbort);
            if (forceKill) clearTimeout(forceKill);
            if (error) reject(error);
            else resolve(Buffer.concat(chunks).toString("utf8"));
        };
        child.once("error", () => settle(new CodexDecisionError("unavailable", "The Codex CLI could not be started.")));
        child.once("close", (exitCode) => {
            if (stopReason === "aborted") {
                settle(new CodexDecisionError("aborted", "The decision was aborted."));
            } else if (stopReason === "too-large") {
                settle(new CodexDecisionError("too-large", "The Codex decision turn exceeded its output bound."));
            } else if (exitCode === 0) {
                settle(null);
            } else {
                settle(new CodexDecisionError("failed", "The Codex decision turn failed."));
            }
        });
    });
}

/**
Run one decision turn on the operator's Codex account.
*/
export async function runCodexDecision(request: CodexDecisionRequest): Promise<CodexDecisionResult> {
    let binary: string;
    try {
        binary = resolveCodexBinary();
    } catch {
        throw new CodexDecisionError("unavailable", "The Codex CLI is not installed.");
    }
    const scratch = mkdtempSync(path.join(tmpdir(), "autodev-codex-decision-"));
    try {
        const home = path.join(scratch, "home");
        const codexHome = path.join(home, ".codex");
        mkdirSync(codexHome, { recursive: true, mode: 0o700 });
        try {
            linkCodexLogin(operatorCodexHome(), codexHome);
        } catch (error) {
            throw new CodexDecisionError("unavailable", error instanceof Error ? error.message : "The Codex login is missing.");
        }
        const files = {
            catalog: path.join(codexHome, CATALOG_FILE),
            image: path.join(scratch, "frame.png"),
            schema: path.join(scratch, "output-schema.json")
        };
        writeFileSync(
            files.catalog,
            JSON.stringify({
                models: [decisionModelEntry(request.model, request.instructions)]
            }),
            { mode: 0o600 }
        );
        writeFileSync(files.image, request.image, { mode: 0o600 });
        writeFileSync(files.schema, JSON.stringify(request.outputSchema), {
            mode: 0o600
        });
        const stream = await runCodexProcess(binary, codexDecisionArguments(request, files), decisionEnvironment(home, codexHome), request);
        return parseCodexDecisionEvents(stream);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

/**
Whether a decision turn can start: the Codex CLI is installed and the
operator is logged in. Reads only the local filesystem.
*/
export function isCodexDecisionAvailable(): boolean {
    try {
        resolveCodexBinary();
    } catch {
        return false;
    }
    return hasCodexLogin(operatorCodexHome());
}
