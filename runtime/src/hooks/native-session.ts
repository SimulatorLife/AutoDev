/**
Observe enrolled native host sessions without granting execution authority.
*/
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";

import {
    isNativeSessionEvent,
    isRecord,
    type NativeInvocationMarker,
    type NativeOperationCategory,
    nativeSessionClientFromMarker
} from "@simulatorlife/autodev-core";

import { CODEX_HOST_ARGUMENT } from "../shared/codex-host-argument.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import {
    NATIVE_SESSION_EVENTS_PATH,
    type NativeCodexHookObservation,
    nativeCodexHookObservationSchema,
    type NativeSessionObservation,
    nativeSessionObservationSchema,
    observedLabel,
    observedProjectId
} from "../shared/native-session-observation.ts";
import { postRuntimeObservation } from "../shared/runtime-observation.ts";
import { normalizeToolName } from "../shared/tool-names.ts";
import { extractHookContext, parseHookPayload, stringOrNull } from "./hook-payload.ts";

/**
How much of the end of a host transcript a hook reads for the session's
latest model and provider. The newest entries are at the end, so a bounded
tail answers without reading a long session's whole history.
*/
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

function transcriptTail(transcriptPath: unknown): string | null {
    if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath) || !transcriptPath.endsWith(".jsonl")) return null;
    let descriptor: number | null = null;
    try {
        // A native hook must never wait on a FIFO or read through a redirected leaf.
        descriptor = openSync(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(descriptor);
        if (!stat.isFile()) return null;
        const { size } = stat;
        const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        const bytesRead = readSync(descriptor, buffer, 0, length, size - length);
        return buffer.toString("utf8", 0, bytesRead);
    } catch {
        return null;
    } finally {
        if (descriptor !== null) closeSync(descriptor);
    }
}

/**
The model and provider the host's own transcript last recorded for the
session: Claude Code writes the served model on each assistant entry and the
provider on each `api-request-route` entry. Only the hook payload's
`transcript_path` is read; nothing is inferred from the client.
*/
export function transcriptServing(transcriptPath: unknown): { readonly model: string | null; readonly provider: string | null } {
    const tail = transcriptTail(transcriptPath);
    let model: string | null = null;
    let provider: string | null = null;
    if (tail === null) return { model, provider };
    const lines = tail.split("\n");
    for (let index = lines.length - 1; index >= 0 && (model === null || provider === null); index -= 1) {
        let entry: unknown;
        try {
            entry = JSON.parse(lines[index] ?? "");
        } catch {
            continue;
        }
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        if (model === null && record.type === "assistant" && record.message && typeof record.message === "object") {
            const served = (record.message as Record<string, unknown>).model;
            model = typeof served === "string" ? observedLabel(served) : null;
        }
        if (provider === null && record.type === "api-request-route" && typeof record.provider === "string") {
            provider = observedLabel(record.provider);
        }
    }
    return { model, provider };
}

/**
The client a host's own hook projection declares with `--client=<marker>`.
*/
function declaredClient(arguments_: readonly string[]): ReturnType<typeof nativeSessionClientFromMarker> {
    for (const argument of arguments_) {
        if (!argument.startsWith("--client=")) continue;
        return nativeSessionClientFromMarker(argument.slice("--client=".length));
    }
    return null;
}

/**
Antigravity IDE's hook contract pairs its conversationId with an artifact path
under its own app-data directory. Other clients use their declared marker or
Claude Code's launch environment.
*/
const ARTIFACT_PATH_SEGMENT_PATTERN = /[\\/]/u;

const ANTIGRAVITY_IDE_HOOK_EVENTS: Readonly<Record<string, NativeSessionObservation["event"]>> = {
    SessionStart: "start",
    PreInvocation: "prompt",
    PostInvocation: "stop",
    PreToolUse: "tool_start",
    PostToolUse: "tool_stop",
    Stop: "end"
};

const ANTIGRAVITY_TOOL_CATEGORY_BY_NAME: ReadonlyMap<string, NativeOperationCategory> = new Map([
    ["view_file", "file_read"],
    ["view_file_outline", "file_read"],
    ["view_code_item", "file_read"],
    ["view_image", "file_read"],
    ["list_dir", "file_read"],
    ["read_file", "file_read"],
    ["read_text_file", "file_read"],
    ["read_multiple_files", "file_read"],
    ["read_media_file", "file_read"],
    ["list_directory", "file_read"],
    ["directory_tree", "file_read"],
    ["get_file_info", "file_read"],
    ["write_to_file", "file_write"],
    ["replace_file_content", "file_write"],
    ["multi_replace_file_content", "file_write"],
    ["write_file", "file_write"],
    ["edit_file", "file_write"],
    ["apply_patch", "file_write"],
    ["delete_file", "file_write"],
    ["move_file", "file_write"],
    ["copy_file", "file_write"],
    ["create_directory", "file_write"],
    ["append_file", "file_write"],
    ["delete_directory", "file_write"],
    ["run_command", "shell"],
    ["command_status", "shell"],
    ["send_command_input", "shell"],
    ["read_terminal", "shell"],
    ["bash", "shell"],
    ["shell", "shell"],
    ["exec_command", "shell"],
    ["execute_command", "shell"],
    ["write_stdin", "shell"],
    ["grep_search", "search"],
    ["find_by_name", "search"],
    ["codebase_search", "search"],
    ["search_files", "search"],
    ["grep", "search"],
    ["glob", "search"],
    ["find_files", "search"],
    ["search_web", "web"],
    ["read_url_content", "web"],
    ["view_content_chunk", "web"],
    ["browser_subagent", "web"],
    ["web_search", "web"],
    ["web_fetch", "web"],
    ["call_mcp_tool", "mcp"],
    ["list_resources", "mcp"],
    ["read_resource", "mcp"],
    ["list_mcp_resources", "mcp"],
    ["read_mcp_resource", "mcp"],
    ["invoke_subagent", "agent"],
    ["define_subagent", "agent"],
    ["manage_subagents", "agent"],
    ["send_message", "agent"],
    ["swarm", "agent"],
    ["run_workflow", "agent"],
    ["manage_task", "agent"],
    ["spawn_agent", "agent"],
    ["wait_agent", "agent"],
    ["close_agent", "agent"],
    ["resume_agent", "agent"],
    ["task_boundary", "planning"],
    ["notify_user", "planning"],
    ["update_steps", "planning"],
    ["ask_question", "planning"],
    ["schedule", "planning"],
    ["update_plan", "planning"]
]);

export function classifyAntigravityOperationCategory(toolName: unknown): NativeOperationCategory | null {
    const raw = stringOrNull(toolName);
    if (raw === null) return null;
    const normalized = normalizeToolName(raw);
    if (normalized.length === 0) return null;
    if (normalized === "call_mcp_tool" || normalized.startsWith("mcp__")) return "mcp";
    return ANTIGRAVITY_TOOL_CATEGORY_BY_NAME.get(normalized) ?? "other";
}

interface AntigravityIdeHookMetadata {
    readonly sessionId: string;
    readonly event: NativeSessionObservation["event"];
    readonly turnBoundary?: NativeInvocationMarker;
    readonly operationCategory?: NativeOperationCategory;
}

function parseAntigravityIdeHook(
    payload: Readonly<Record<string, unknown>>,
    explicitEvent?: NativeSessionObservation["event"]
): AntigravityIdeHookMetadata | null {
    const hookEventName = typeof payload.hookEventName === "string" ? payload.hookEventName : null;
    const mappedEvent =
        hookEventName !== null && Object.hasOwn(ANTIGRAVITY_IDE_HOOK_EVENTS, hookEventName) ? ANTIGRAVITY_IDE_HOOK_EVENTS[hookEventName]! : null;
    const artifactDirectoryPath = payload.artifactDirectoryPath;
    const conversationId = stringOrNull(payload.conversationId);
    if (mappedEvent === null || conversationId === null || typeof artifactDirectoryPath !== "string") {
        return null;
    }
    if (explicitEvent !== undefined && explicitEvent !== mappedEvent) {
        return null;
    }
    const pathSegments = artifactDirectoryPath.split(ARTIFACT_PATH_SEGMENT_PATTERN);
    const hasAntigravityIdeDirectory = pathSegments.some((segment, index) => segment === ".gemini" && pathSegments[index + 1] === "antigravity-ide");
    if (!hasAntigravityIdeDirectory) {
        return null;
    }
    if (mappedEvent === "prompt") {
        return { sessionId: conversationId, event: mappedEvent, turnBoundary: "invocation_start" };
    }
    if (mappedEvent === "stop") {
        return { sessionId: conversationId, event: mappedEvent, turnBoundary: "invocation_end" };
    }
    if (mappedEvent === "tool_start" || mappedEvent === "tool_stop") {
        const toolCall = isRecord(payload.toolCall) ? payload.toolCall : null;
        const operationCategory = classifyAntigravityOperationCategory(toolCall?.name);
        if (operationCategory === null) return null;
        return { sessionId: conversationId, event: mappedEvent, operationCategory };
    }
    return { sessionId: conversationId, event: mappedEvent };
}

/**
A host's own hook identifies its client through a declared marker, its
documented hook contract, or its launch environment. Never infer a client from
the model or from a UUID's shape.
*/
export function nativeHookObservation(
    input: string,
    event?: NativeSessionObservation["event"],
    environment: NodeJS.ProcessEnv = process.env,
    arguments_: readonly string[] = process.argv.slice(2)
): NativeSessionObservation | null {
    const payload = parseHookPayload(input);
    if (!payload) return null;
    const context = extractHookContext(payload, environment, arguments_);
    if (context.origin !== "unmanaged" || environment.AUTODEV_SESSION_ID?.trim() || environment.AUTODEV_AGENT_ROLE?.trim() || !context.sessionId) {
        return null;
    }
    const declared = declaredClient(arguments_);
    if (declared === null || declared === "antigravity_ide") {
        const antigravity = parseAntigravityIdeHook(payload, event);
        if (antigravity !== null) {
            const parsed = nativeSessionObservationSchema.safeParse({
                client: "antigravity_ide",
                sessionId: antigravity.sessionId,
                event: antigravity.event,
                model: observedLabel(context.model),
                provider: null,
                workspace: observedProjectId(context.cwd),
                ...(antigravity.turnBoundary && { turnBoundary: antigravity.turnBoundary }),
                ...(antigravity.operationCategory && { operationCategory: antigravity.operationCategory })
            });
            return parsed.success ? parsed.data : null;
        }
        if (declared === "antigravity_ide") return null;
    }
    if (event === undefined) return null;
    const client = declared ?? (environment.CLAUDECODE === "1" || environment.CLAUDE_CODE_ENTRYPOINT ? "claude_code" : null);
    if (!client) return null;
    // A payload names the model only on some events (Claude Code: session
    // start), so the host's transcript supplies it on the others.
    const served = transcriptServing(payload.transcript_path);
    const parsed = nativeSessionObservationSchema.safeParse({
        client,
        sessionId: context.sessionId,
        event,
        model: observedLabel(context.model) ?? served.model,
        provider: served.provider,
        workspace: observedProjectId(context.cwd)
    });
    return parsed.success ? parsed.data : null;
}

const CODEX_ROOT_HOOK_EVENT = { start: "SessionStart", prompt: "UserPromptSubmit", stop: "Stop", end: "SessionEnd" } as const;

export function nativeCodexHookObservation(
    input: string,
    event: NativeSessionObservation["event"] | undefined,
    environment: NodeJS.ProcessEnv,
    arguments_: readonly string[],
    observedAt: number
): NativeCodexHookObservation | null {
    if (!arguments_.includes(CODEX_HOST_ARGUMENT) || environment.AUTODEV_SESSION_ID?.trim() || environment.AUTODEV_AGENT_ROLE?.trim()) return null;
    const payload = parseHookPayload(input);
    if (
        !payload ||
        event === undefined ||
        event === "tool_start" ||
        event === "tool_stop" ||
        payload.hook_event_name !== CODEX_ROOT_HOOK_EVENT[event] ||
        payload.agent_id !== undefined ||
        payload.agent_type !== undefined ||
        (event === "start" && payload.source === "compact")
    )
        return null;
    const parsed = nativeCodexHookObservationSchema.safeParse({
        kind: "codex_root_hook",
        event,
        sessionId: payload.session_id,
        transcriptPath: payload.transcript_path,
        observedAt,
        ...((event === "prompt" || event === "stop") && { turnId: payload.turn_id }),
        workspace: observedProjectId(stringOrNull(payload.cwd))
    });
    return parsed.success ? parsed.data : null;
}

export async function reportNativeSession(input: string, event?: NativeSessionObservation["event"], observedAt = Date.now()): Promise<void> {
    try {
        const arguments_ = process.argv.slice(2);
        const observation = arguments_.includes(CODEX_HOST_ARGUMENT)
            ? nativeCodexHookObservation(input, event, process.env, arguments_, observedAt)
            : nativeHookObservation(input, event, process.env, arguments_);
        if (observation) await postRuntimeObservation(NATIVE_SESSION_EVENTS_PATH, observation);
    } catch {
        // Observation is best effort and must not block native host work.
    }
}

if (isEntryPoint(import.meta.url)) {
    const firstArgument = process.argv[2];
    if (firstArgument === undefined || firstArgument.startsWith("--")) {
        await reportNativeSession(readFileSync(0, "utf8"));
    } else if (isNativeSessionEvent(firstArgument)) {
        await reportNativeSession(readFileSync(0, "utf8"), firstArgument);
    }
}
