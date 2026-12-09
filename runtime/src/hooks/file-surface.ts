/**
Codex's native file tools, refused where Codex runs them.

AutoDev has one file-interaction surface: the `filesystem` MCP server
(`@modelcontextprotocol/server-filesystem`), offered to every provider the
same way and confined to the workspace. A provider-native file tool next to
it would be a second surface with its own confinement, its own failure
modes and its own trace, so every provider runs without its own.

Codex runs on its own bundled model catalog, which offers `apply_patch`, and
Codex 0.171 offers `view_image` whatever `[tools]` or the input modalities
say; configuration removes neither. Codex runs a `PreToolUse` hook for both,
so this hook refuses them and names the tool to use instead;
the model reads the refusal as the call's output and makes the call again
through `filesystem`.

The refusal is AutoDev's file-surface policy, so it applies only to an
AutoDev session (`HookSessionOrigin`). An unrelated native chat that shares
the repository's projected hooks keeps its host's own file tools: it was
never offered AutoDev's `filesystem` server to use instead.
*/

import { readFileSync } from "node:fs";

import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { MCP_SERVER_FILESYSTEM, normalizeToolName } from "@simulatorlife/autodev-runtime/shared/tool-names";

import { logPreToolUseDenial } from "./hook-log.ts";
import { extractHookContext, extractHookToolCall, formatPreToolUseDenyResponse, parseHookPayload } from "./hook-payload.ts";

/**
The `filesystem` tool each native file tool is replaced by.
*/
const EDIT_FILE = "`edit_file`";
const REPLACEMENTS: ReadonlyMap<string, string> = new Map([
    ["apply_patch", `${EDIT_FILE} (line-based edits with a diff preview) or \`write_file\` (new or rewritten files)`],
    ["view_image", "`read_media_file`"],
    ["view", "`read_text_file`"],
    ["view_file", "`read_text_file`"],
    ["read", "`read_text_file`"],
    ["edit", EDIT_FILE],
    ["multi_edit", EDIT_FILE],
    ["notebook_edit", EDIT_FILE],
    ["create", "`write_file`"],
    ["write", "`write_file`"],
    ["glob", "`search_files`"],
    ["grep", "`search_files` or `cocoindex-code`"],
    ["write_to_file", "`write_file`"],
    ["replace_file_content", EDIT_FILE],
    ["multi_replace_file_content", EDIT_FILE]
]);

/**
Whether `toolName` is a provider-native file tool superseded by the `filesystem` MCP server.
*/
export function isDisabledNativeFileTool(toolName: string): boolean {
    return REPLACEMENTS.has(normalizeToolName(toolName));
}

export interface FileSurfaceDecision {
    readonly denied: boolean;
    readonly reason: string | null;
}

/**
Whether a `PreToolUse` payload is a native file tool, and why it is refused.
*/
export function evaluateFileSurfaceHook(
    rawInput: string,
    environment: NodeJS.ProcessEnv = process.env,
    arguments_: readonly string[] = process.argv.slice(2)
): FileSurfaceDecision {
    const payload = parseHookPayload(rawInput);
    if (!payload || extractHookContext(payload, environment, arguments_).origin === "unmanaged") return { denied: false, reason: null };
    const call = extractHookToolCall(payload, environment);
    if (!call) return { denied: false, reason: null };
    const replacement = REPLACEMENTS.get(normalizeToolName(call.toolName));
    if (replacement === undefined) return { denied: false, reason: null };
    return {
        denied: true,
        reason: `\`${call.toolName}\` is disabled: every file read and edit goes through the \`${MCP_SERVER_FILESYSTEM}\` MCP server. Use its ${replacement} tool instead.`
    };
}

export function runFileSurfaceHook(
    raw = readFileSync(0, "utf8"),
    environment: NodeJS.ProcessEnv = process.env,
    arguments_: readonly string[] = process.argv.slice(2)
): number {
    const decision = evaluateFileSurfaceHook(raw, environment, arguments_);
    if (!decision.denied || decision.reason === null) return 0;
    const payload = parseHookPayload(raw);
    const call = payload ? extractHookToolCall(payload, environment) : null;
    const context = extractHookContext(payload, environment, arguments_);
    logPreToolUseDenial({
        hook: "file-surface",
        policy: "file-surface",
        origin: context.origin,
        role: context.role,
        model: context.model,
        session: context.sessionId,
        turn: context.turnId,
        tool: call?.toolName ?? null,
        reason: decision.reason
    });
    process.stdout.write(`${formatPreToolUseDenyResponse(decision.reason)}\n`);
    return 0;
}

function setExitCode(exitCode: number): void {
    process.exitCode = exitCode;
}

if (isEntryPoint(import.meta.url)) {
    try {
        setExitCode(runFileSurfaceHook());
    } catch (error) {
        writeErrorLine(`The file-surface hook could not run: ${errorMessage(error)}`);
        setExitCode(0);
    }
}
