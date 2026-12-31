/**
The per-thread rollout analyzer.

A Codex rollout is a JSONL transcript of one thread: the root turn and every
subagent is its own file. This module turns one such file into the facts
the diagnostics report: the turns it ran, the silences longer than a minute
inside it, the tools it called, the calls that failed and why, how much it
investigated before it first edited a file, and what its tokens, compactions
and prompt overhead cost.

Quoted rollout evidence is redacted before it is shortened or leaves this
module, including failure inputs, outputs, turn details and optional items.
*/

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    classifyToolFailure,
    clientSurfaceFromOriginator,
    compareStrings,
    isRecord,
    type SessionInvestigation,
    type SessionObservedDelegation,
    type SessionThreadEfficiency,
    type SessionThreadTrace
} from "@simulatorlife/autodev-core";

import { type AppendedLinesCursor, fileIdentity, readAppendedLines } from "../files/appended-lines.ts";
import { isPathWithin } from "../files/path-containment.ts";
import {
    type CodexRolloutTurnState,
    createCodexRolloutTurnState,
    foldCodexRolloutBaselineRecord,
    foldCodexRolloutTurnRecord,
    summarizeCodexRolloutTurnState
} from "./codex-native-rollout.ts";
import { isMcpToolKey, mcpToolKey, observeXacpxCall } from "./delegation.ts";
import type { MutableFailure, MutableGap, MutableInvestigation, MutableItem, MutableTurn } from "./mutable-session-types.ts";
import { parseSessionMetaPayload, type SessionMetaPayload } from "./rollout-discovery.ts";

const RESPONSE_ITEM_PAYLOAD_TYPES = new Set([
    "message",
    "reasoning",
    "custom_tool_call",
    "function_call",
    "custom_tool_call_output",
    "function_call_output"
]);

/**
The `turn_context` record: carries the model the turn ran against.
*/
interface TurnContextPayload {
    model?: string;
    [key: string]: unknown;
}

/**
A single content part attached to a `response_item`.
*/
interface ResponseContentPart {
    type?: string;
    text?: string;
    [key: string]: unknown;
}

/**
The `response_item` variants the tracer cares about.
*/
type ResponseItemPayload =
    | {
          type: "message";
          role?: string;
          content?: ResponseContentPart[];
          [key: string]: unknown;
      }
    | {
          type: "reasoning";
          id?: string;
          summary?: unknown[];
          content?: ResponseContentPart[];
          [key: string]: unknown;
      }
    | {
          type: "custom_tool_call" | "function_call";
          name?: string;
          call_id?: string;
          id?: string;
          input?: unknown;
          arguments?: unknown;
          [key: string]: unknown;
      }
    | {
          type: "custom_tool_call_output" | "function_call_output";
          call_id?: string;
          output?: unknown;
          [key: string]: unknown;
      };

/**
The `event_msg` variants the tracer cares about.
*/
type EventMessagePayload =
    | { type: "task_started"; turn_id?: string; [key: string]: unknown }
    | {
          type: "task_complete";
          turn_id?: string;
          last_agent_message?: string;
          error?: unknown;
          [key: string]: unknown;
      }
    | {
          type: "turn_aborted";
          turn_id?: string;
          reason?: string;
          [key: string]: unknown;
      }
    | { type: string; [key: string]: unknown };

/**
A rollout JSONL line, discriminated by its `type` field.
*/
type RolloutPayload =
    | { type: "session_meta"; payload?: SessionMetaPayload; timestamp?: string }
    | { type: "turn_context"; payload?: TurnContextPayload; timestamp?: string }
    | { type: "response_item"; payload?: ResponseItemPayload; timestamp?: string }
    | { type: "event_msg"; payload?: EventMessagePayload; timestamp?: string }
    | { type: string; payload?: Record<string, unknown>; timestamp?: string };

const EXCERPT = 160;
const FAILURE_EXCERPT = 400;
const CACHE_DROP_MIN_INPUT = 10_000;
const CACHE_DROP_THRESHOLD = 0.5;
const GAP_SECONDS = 60;
/**
Codebase-context MCP servers, as the target state names them.
*/
const CONTEXT_SERVERS: Readonly<Record<string, keyof SessionInvestigation["context"]>> = {
    "cocoindex-code": "ccc",
    "code-graph": "graph",
    lsp: "lsp"
};
/**
The `filesystem` MCP server's tools, by what they do to the investigation:
it is the one file surface, so its calls are the file reads, searches and
edits a thread made.
*/
const FILESYSTEM_SERVER = "filesystem";
const FILESYSTEM_READ_TOOLS = new Set(["read_text_file", "read_file", "read_media_file", "read_multiple_files"]);
const FILESYSTEM_SEARCH_TOOLS = new Set(["search_files"]);
const FILESYSTEM_EDIT_TOOLS = new Set(["write_file", "edit_file", "append_file", "create_directory", "move_file", "copy_file"]);
/**
`item_completed` kinds that are not tool calls.
*/
const NON_TOOL_ITEMS = new Set(["UserMessage", "AgentMessage", "Reasoning", "FileChange"]);
const TASK_OR_TURN_REGEX = /task_|turn_/u;
const TAG_ONLY_ASSISTANT_MESSAGE_REGEX = /^<([a-z][a-z0-9_-]*)>\s*<\/([a-z][a-z0-9_-]*)>$/iu;
const SKILLS_INSTRUCTIONS_REGEX = /<skills_instructions>[\s\S]*?<\/skills_instructions>/u;
const SKILL_CATALOG_LINE_REGEX = /^- ([A-Za-z0-9_.-]+): [^\n]*\(file:[ \t]*(\S[^)\n]*\/SKILL\.md)\)[ \t]*$/gmu;
const SKILL_READ_FILE_REGEX = /([A-Za-z0-9_.-]+)\/SKILL\.md\b/gu;
const TOOL_FAILURE =
    /Encountered error in tool execution|Delegation is unavailable|tool call failed|Transport closed|Command blocked by PreToolUse hook|Script failed|Script error|^aborted|No such tool|not found in ALL_TOOLS/imu;
/**
The credentials that must never reach a report.

A failing tool call's excerpt carries the command that failed, and that
command carries whatever the caller passed it. These three patterns cover
the three ways a credential gets there: a bearer header, a provider's key
prefix, and an environment or flag assignment.
*/
const BEARER_TOKEN_REGEX = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
const PROVIDER_KEY_REGEX =
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{20,})\b/gu;
const SECRET_ASSIGNMENT_REGEX =
    /\b([A-Za-z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*["']?\s*[=:]\s*)("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\S+)/giu;
const REDACTED = "[redacted]";

/**
Remove the credentials from an excerpt.

The assignment form keeps the variable's name -- the name is the diagnostic
-- and replaces only its value.
*/
export function redactSecrets(text: string): string {
    return text
        .replaceAll(BEARER_TOKEN_REGEX, (_match, prefix: string) => `${prefix}${REDACTED}`)
        .replaceAll(SECRET_ASSIGNMENT_REGEX, (_match, prefix: string) => `${prefix}${REDACTED}`)
        .replaceAll(PROVIDER_KEY_REGEX, () => REDACTED);
}

/**
Shorten only already-redacted text. Cutting the raw text can remove the
credential prefix or leave too few characters for a redaction pattern.
*/
function boundedExcerpt(text: string, maxLength: number): string {
    const flat = text.replaceAll(/\s+/gu, " ").trim();
    return flat.length > maxLength ? `${flat.slice(0, maxLength)}…` : flat;
}

function excerpt(value: unknown, maxLength = EXCERPT): string {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
    return boundedExcerpt(redactSecrets(text), maxLength);
}

function parseTurnContextPayload(raw: unknown): TurnContextPayload {
    if (!isRecord(raw)) return {};
    const context: TurnContextPayload = { ...raw };
    if (typeof raw.model === "string") context.model = raw.model;
    return context;
}

function parseContentParts(raw: unknown): ResponseContentPart[] | null {
    if (!Array.isArray(raw)) return null;
    const parts: ResponseContentPart[] = [];
    for (const item of raw) {
        if (!isRecord(item)) {
            continue;
        }

        const part: ResponseContentPart = { ...item };
        if (typeof item.type === "string") part.type = item.type;
        if (typeof item.text === "string") part.text = item.text;
        parts.push(part);
    }
    return parts;
}

function parseResponseItemPayload(raw: unknown): ResponseItemPayload | null {
    if (!isRecord(raw) || typeof raw.type !== "string") return null;
    switch (raw.type) {
        case "message": {
            const payload: ResponseItemPayload = { ...raw, type: "message" };
            if (typeof raw.role === "string") payload.role = raw.role;
            const content = parseContentParts(raw.content);
            if (content !== null) payload.content = content;
            return payload;
        }
        case "reasoning": {
            const payload: ResponseItemPayload = { ...raw, type: "reasoning" };
            if (typeof raw.id === "string") payload.id = raw.id;
            if (Array.isArray(raw.summary)) payload.summary = raw.summary;
            const content = parseContentParts(raw.content);
            if (content !== null) payload.content = content;
            return payload;
        }
        case "custom_tool_call":
        case "function_call": {
            const payload: ResponseItemPayload = { ...raw, type: raw.type };
            if (typeof raw.name === "string") payload.name = raw.name;
            if (typeof raw.call_id === "string") payload.call_id = raw.call_id;
            if (typeof raw.id === "string") payload.id = raw.id;
            return payload;
        }
        case "custom_tool_call_output":
        case "function_call_output": {
            const payload: ResponseItemPayload = { ...raw, type: raw.type };
            if (typeof raw.call_id === "string") payload.call_id = raw.call_id;
            return payload;
        }
        default: {
            return null;
        }
    }
}

function parseEventMessagePayload(raw: unknown): EventMessagePayload | null {
    if (!isRecord(raw) || typeof raw.type !== "string") return null;
    switch (raw.type) {
        case "task_started": {
            const payload: EventMessagePayload = { ...raw, type: "task_started" };
            if (typeof raw.turn_id === "string") payload.turn_id = raw.turn_id;
            return payload;
        }
        case "task_complete": {
            const payload: EventMessagePayload = { ...raw, type: "task_complete" };
            if (typeof raw.turn_id === "string") payload.turn_id = raw.turn_id;
            if (typeof raw.last_agent_message === "string") payload.last_agent_message = raw.last_agent_message;
            return payload;
        }
        case "turn_aborted": {
            const payload: EventMessagePayload = { ...raw, type: "turn_aborted" };
            if (typeof raw.turn_id === "string") payload.turn_id = raw.turn_id;
            if (typeof raw.reason === "string") payload.reason = raw.reason;
            return payload;
        }
        default: {
            return { ...raw, type: raw.type };
        }
    }
}

function isResponseItemPayload(payload: unknown): payload is ResponseItemPayload {
    if (!isRecord(payload) || typeof payload.type !== "string") return false;
    return RESPONSE_ITEM_PAYLOAD_TYPES.has(payload.type);
}

function isEventMessagePayload(payload: unknown): payload is EventMessagePayload {
    return isRecord(payload) && typeof payload.type === "string";
}

function withTimestamp<T extends { type: string }>(record: T, timestamp: string | undefined): T | (T & { timestamp: string }) {
    return timestamp === undefined ? record : { ...record, timestamp };
}

function parseRolloutPayload(raw: unknown): RolloutPayload | null {
    if (!isRecord(raw) || typeof raw.type !== "string") return null;
    const timestamp = typeof raw.timestamp === "string" ? raw.timestamp : undefined;
    switch (raw.type) {
        case "session_meta": {
            const payload = isRecord(raw.payload) ? parseSessionMetaPayload(raw.payload) : undefined;
            return withTimestamp(
                {
                    type: "session_meta",
                    ...(payload !== undefined && { payload })
                },
                timestamp
            );
        }
        case "turn_context": {
            const payload = isRecord(raw.payload) ? parseTurnContextPayload(raw.payload) : undefined;
            return withTimestamp(
                {
                    type: "turn_context",
                    ...(payload !== undefined && { payload })
                },
                timestamp
            );
        }
        case "response_item": {
            const payload = parseResponseItemPayload(raw.payload);
            return withTimestamp(
                {
                    type: "response_item",
                    ...(payload !== null && { payload })
                },
                timestamp
            );
        }
        case "event_msg": {
            const payload = parseEventMessagePayload(raw.payload);
            return withTimestamp(
                {
                    type: "event_msg",
                    ...(payload !== null && { payload })
                },
                timestamp
            );
        }
        default: {
            const payload = isRecord(raw.payload) ? raw.payload : undefined;
            return withTimestamp(
                {
                    type: raw.type,
                    ...(payload !== undefined && { payload })
                },
                timestamp
            );
        }
    }
}

/**
One rollout line as a record, or null when it is malformed.
*/
function parseRolloutLine(line: string): RolloutPayload | null {
    try {
        return parseRolloutPayload(JSON.parse(line));
    } catch {
        return null;
    }
}

function itemDetail(payload: ResponseItemPayload | Record<string, unknown>): string {
    switch (payload.type) {
        case "message": {
            const content = Array.isArray(payload.content) ? payload.content : [];
            const text = content
                .map((part) => (typeof part === "string" ? part : isRecord(part) && typeof part.text === "string" ? part.text : ""))
                .join(" ");
            const role = typeof payload.role === "string" ? payload.role : "";
            return `${role}: ${excerpt(text)}`;
        }
        case "reasoning": {
            const summary = Array.isArray(payload.summary) ? payload.summary : [];
            const content = Array.isArray(payload.content) ? payload.content : [];
            const text = [...summary, ...content]
                .map((part) => (typeof part === "string" ? part : isRecord(part) && typeof part.text === "string" ? part.text : ""))
                .join(" ");
            const id = typeof payload.id === "string" ? payload.id : "-";
            return `id=${id} ${excerpt(text)}`;
        }
        case "custom_tool_call":
        case "function_call": {
            const name = typeof payload.name === "string" ? payload.name : "";
            const callId = typeof payload.call_id === "string" ? payload.call_id : "";
            const id = typeof payload.id === "string" ? payload.id : "-";
            return `${name} call=${callId} id=${id} ${excerpt(payload.input ?? payload.arguments)}`;
        }
        case "custom_tool_call_output":
        case "function_call_output": {
            const callId = typeof payload.call_id === "string" ? payload.call_id : "";
            return `call=${callId} ${excerpt(payload.output)}`;
        }
        default: {
            return excerpt(payload);
        }
    }
}

/**
The tools a call reached: its own name, plus every `tools.<name>(` it calls.
*/
function toolsOfCall(payload: ResponseItemPayload): string[] {
    if (payload.type !== "custom_tool_call" && payload.type !== "function_call") {
        return [];
    }
    const name = typeof payload.name === "string" ? payload.name : "?";
    if (name === "exec" && payload.type === "custom_tool_call" && typeof payload.input === "string") {
        const nested: string[] = [];
        for (const match of payload.input.matchAll(/tools\.([A-Za-z0-9_]+)\s*\(/gu)) {
            if (match[1]) nested.push(match[1]);
        }
        return nested.length > 0 ? nested : ["exec"];
    }
    return [name];
}

function outputText(output: unknown): string {
    if (typeof output === "string") return output;
    if (Array.isArray(output))
        return output
            .map((part: unknown) => (typeof part === "string" ? part : isRecord(part) && typeof part.text === "string" ? part.text : ""))
            .join("\n");
    return JSON.stringify(output ?? "");
}

interface TokenAccumulatorState {
    observed: boolean;
    samples: number;
    offsetIn: number;
    offsetCached: number;
    offsetOut: number;
    offsetReas: number;
    offsetTotal: number;
    prevRawIn: number | null;
    prevRawCached: number;
    prevRawOut: number;
    prevRawReas: number;
    prevRawTotal: number | null;
    peakInputTokens: number;
    prevLastInput: number;
    cacheDrops: number;
    /**
    The cumulative usage as of the last snapshot at or before the window's
    start. The window's own totals are the difference between the cumulative
    usage at the window's end and this one.
    */
    windowStartCumulative: TokenCumulative | null;
    /**
    The cumulative usage as of the last snapshot inside the window.
    */
    windowEndCumulative: TokenCumulative | null;
    /**
    How many snapshots fell inside the window.
    */
    windowSamples: number;
}

/**
The cumulative token usage of a thread at one point of its history.
*/
interface TokenCumulative {
    readonly input: number;
    readonly cached: number;
    readonly output: number;
    readonly reasoning: number;
    readonly total: number;
}

interface CompactionAccumulatorState {
    compactedRecords: number;
    contextCompactedEvents: number;
    maxReplacementItems: number;
    maxReplacementBytes: number;
    maxReplacementImages: number;
    responseImageItems: number;
}

interface PromptAccumulatorState {
    seenAgentOutput: boolean;
    initialDeveloperBytes: number;
    initialDeveloperChars: number;
    skillsCatalogBytes: number;
    loadedSkills: Set<string>;
    skillsByRoot: Record<string, number>;
    /**
  SKILL.md reads per skill name: one per tool call that names it.
  */
    skillReadCounts: Map<string, number>;
}

interface ThreadTraceAccumulator {
    counts: Record<string, number>;
    turns: MutableTurn[];
    open: Map<string, MutableTurn>;
    items: MutableItem[];
    gaps: MutableGap[];
    /**
    Calls the response items name: direct calls, and the tools a plaintext
    code-mode `exec` cell's source calls. MCP calls named there are kept apart
    in `responseMcpTools`, because the `McpToolCall` items supersede them.
    */
    responseTools: Record<string, number>;
    responseMcpTools: Record<string, number>;
    /**
    MCP calls from `item_completed` `McpToolCall` events: one per completed
    call, whether or not the cell that made it was encrypted.
    */
    itemMcpTools: Record<string, number>;
    observedDelegations: Map<string, SessionObservedDelegation>;
    toolFailures: MutableFailure[];
    callTools: Map<string, string>;
    callInputs: Map<string, string>;
    tagOnlyMessages: number;
    tagOnlySamples: string[];
    previous: { at: string; label: string } | null;
    investigation: MutableInvestigation;
    tokenState: TokenAccumulatorState;
    compaction: CompactionAccumulatorState;
    prompt: PromptAccumulatorState;
    cwd: string;
    reads: Set<string>;
    searchKeys: Set<string>;
}

function createTraceAccumulator(meta: SessionMetaPayload): ThreadTraceAccumulator {
    return {
        counts: {},
        turns: [],
        open: new Map(),
        items: [],
        gaps: [],
        responseTools: {},
        responseMcpTools: {},
        itemMcpTools: {},
        observedDelegations: new Map(),
        toolFailures: [],
        callTools: new Map(),
        callInputs: new Map(),
        tagOnlyMessages: 0,
        tagOnlySamples: [],
        previous: null,
        investigation: {
            observed: false,
            firstEditAt: null,
            toolCalls: 0,
            tokens: null,
            filesRead: 0,
            repeatedReads: 0,
            searches: 0,
            repeatedSearches: 0,
            context: { ccc: 0, graph: 0, lsp: 0 }
        },
        tokenState: {
            observed: false,
            samples: 0,
            offsetIn: 0,
            offsetCached: 0,
            offsetOut: 0,
            offsetReas: 0,
            offsetTotal: 0,
            prevRawIn: null,
            prevRawCached: 0,
            prevRawOut: 0,
            prevRawReas: 0,
            prevRawTotal: null,
            peakInputTokens: 0,
            prevLastInput: 0,
            cacheDrops: 0,
            windowStartCumulative: null,
            windowEndCumulative: null,
            windowSamples: 0
        },
        compaction: {
            compactedRecords: 0,
            contextCompactedEvents: 0,
            maxReplacementItems: 0,
            maxReplacementBytes: 0,
            maxReplacementImages: 0,
            responseImageItems: 0
        },
        prompt: {
            seenAgentOutput: false,
            initialDeveloperBytes: 0,
            initialDeveloperChars: 0,
            skillsCatalogBytes: 0,
            loadedSkills: new Set(),
            skillsByRoot: {},
            skillReadCounts: new Map()
        },
        cwd: typeof meta.cwd === "string" ? meta.cwd : "/",
        reads: new Set(),
        searchKeys: new Set()
    };
}

function traceItemLabel(payload: ResponseItemPayload | EventMessagePayload | undefined, isResponse: boolean): string {
    if (!payload) return "";
    if (isResponse && (payload.type === "custom_tool_call" || payload.type === "function_call"))
        return `${payload.type}(${typeof payload.name === "string" ? payload.name : ""})`;
    return payload.type;
}

function recordTraceGap(at: string | null, label: string, accumulator: ThreadTraceAccumulator): void {
    if (!at) return;
    if (accumulator.previous && accumulator.open.size > 0) {
        const seconds = (Date.parse(at) - Date.parse(accumulator.previous.at)) / 1000;
        if (seconds >= GAP_SECONDS)
            accumulator.gaps.push({
                seconds: Math.round(seconds),
                after: accumulator.previous.label,
                before: label,
                at: accumulator.previous.at
            });
    }
    accumulator.previous = { at, label };
}

function recordGapAndItems(
    record: RolloutPayload,
    at: string | null,
    payload: ResponseItemPayload | EventMessagePayload | undefined,
    shouldIncludeItems: boolean,
    accumulator: ThreadTraceAccumulator
): void {
    const isResponse = record.type === "response_item";
    const isTurnishEvent = record.type === "event_msg" && payload !== undefined && TASK_OR_TURN_REGEX.test(payload.type);
    if (!isResponse && !isTurnishEvent) return;
    const label = traceItemLabel(payload, isResponse);
    recordTraceGap(at, label, accumulator);
    if (shouldIncludeItems && isResponse && at && payload)
        accumulator.items.push({
            at,
            kind: payload.type,
            detail: itemDetail(payload),
            threadId: ""
        });
}

function callInputText(payload: ResponseItemPayload): string | null {
    if (payload.type !== "custom_tool_call" && payload.type !== "function_call") return null;
    const raw = payload.input ?? payload.arguments;
    if (raw === undefined || raw === null) return null;
    return excerpt(raw, FAILURE_EXCERPT);
}

function recordTagOnlyAssistantMessage(payload: ResponseItemPayload, accumulator: ThreadTraceAccumulator): void {
    if (payload.type !== "message" || payload.role !== "assistant") return;
    const text = (payload.content ?? [])
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("")
        .trim();
    const match = TAG_ONLY_ASSISTANT_MESSAGE_REGEX.exec(text);
    if (!match || match[1]?.toLowerCase() !== match[2]?.toLowerCase()) return;
    accumulator.tagOnlyMessages += 1;
    if (accumulator.tagOnlySamples.length < 3 && !accumulator.tagOnlySamples.includes(text)) {
        accumulator.tagOnlySamples.push(text);
    }
}

function recordToolCallOutput(
    at: string | null,
    payload: Extract<ResponseItemPayload, { type: "custom_tool_call_output" | "function_call_output" }>,
    accumulator: ThreadTraceAccumulator
): void {
    const text = outputText(payload.output);
    const failure = TOOL_FAILURE.exec(text);
    if (!failure) return;
    const callId = typeof payload.call_id === "string" ? payload.call_id : "";
    const input = callId ? accumulator.callInputs.get(callId) : undefined;
    const redacted = redactSecrets(text);
    const redactedFailure = TOOL_FAILURE.exec(redacted);
    const start = Math.max(0, (redactedFailure?.index ?? 0) - 40);
    const detail = boundedExcerpt(redacted.slice(start), EXCERPT);
    accumulator.toolFailures.push({
        at: at ?? "",
        tool: (callId && accumulator.callTools.get(callId)) || "?",
        callId,
        detail,
        category: classifyToolFailure(detail, input),
        ...(input && { input })
    });
}

function rawCallArgumentText(payload: Extract<ResponseItemPayload, { type: "custom_tool_call" | "function_call" }>): string {
    const raw = payload.input ?? payload.arguments;
    if (typeof raw === "string") return raw;
    return raw === undefined || raw === null ? "" : JSON.stringify(raw);
}

function recordPromptSkillReads(
    payload: Extract<ResponseItemPayload, { type: "custom_tool_call" | "function_call" }>,
    accumulator: ThreadTraceAccumulator
): void {
    const raw = rawCallArgumentText(payload);
    if (!raw.includes("SKILL.md")) return;
    // One call that names a SKILL.md twice (a cat, then a sed of the same file)
    // read it once; a later call that names it again read it again.
    const skillsInCall = new Set<string>();
    for (const match of raw.matchAll(SKILL_READ_FILE_REGEX)) {
        if (match[1]) skillsInCall.add(match[1]);
    }
    const counts = accumulator.prompt.skillReadCounts;
    for (const skill of skillsInCall) counts.set(skill, (counts.get(skill) ?? 0) + 1);
}

/**
A string's length in Unicode code points.

A surrogate pair is one code point and an unpaired surrogate is one; this
is the length `Array.from(text)` reports, without building the array.
*/
export function countCodePoints(text: string): number {
    let pairs = 0;
    for (let index = 0; index < text.length - 1; index += 1) {
        const high = text.charCodeAt(index);
        if (high < 0xd8_00 || high > 0xdb_ff) continue;
        const low = text.charCodeAt(index + 1);
        if (low < 0xdc_00 || low > 0xdf_ff) {
            continue;
        }

        pairs += 1;
        index += 1;
    }
    return text.length - pairs;
}

function countImageObjects(root: unknown): number {
    let count = 0;
    const stack: unknown[] = [root];
    while (stack.length > 0) {
        const current = stack.pop();
        if (Array.isArray(current)) {
            for (const item of current) stack.push(item);
            continue;
        }
        if (!isRecord(current)) continue;
        if (current.type === "input_image" || ("image_url" in current && current.image_url !== null && current.image_url !== undefined)) {
            count += 1;
        }
        for (const value of Object.values(current)) {
            if (typeof value === "object" && value !== null) stack.push(value);
        }
    }
    return count;
}

function normalizeSkillRoot(skillFilePath: string, cwd: string): string {
    const rootDirectory = path.dirname(path.dirname(skillFilePath));
    if (cwd !== "/" && isPathWithin(cwd, rootDirectory)) return `<repo>${rootDirectory.slice(cwd.length)}`;
    const home = homedir();
    if (home && isPathWithin(home, rootDirectory)) return `~${rootDirectory.slice(home.length)}`;
    return rootDirectory;
}

function recordInitialDeveloperPrompt(payload: Extract<ResponseItemPayload, { type: "message" }>, accumulator: ThreadTraceAccumulator): void {
    if (accumulator.prompt.seenAgentOutput || payload.role !== "developer") return;
    const text = (payload.content ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
    if (!text) return;
    accumulator.prompt.initialDeveloperBytes += Buffer.byteLength(text, "utf8");
    accumulator.prompt.initialDeveloperChars += countCodePoints(text);
    const skillsBlock = SKILLS_INSTRUCTIONS_REGEX.exec(text);
    if (skillsBlock) {
        accumulator.prompt.skillsCatalogBytes += Buffer.byteLength(skillsBlock[0], "utf8");
    }
    for (const match of text.matchAll(SKILL_CATALOG_LINE_REGEX)) {
        const name = match[1];
        const skillPath = match[2];
        if (!name || !skillPath || accumulator.prompt.loadedSkills.has(name)) continue;
        accumulator.prompt.loadedSkills.add(name);
        const root = normalizeSkillRoot(skillPath, accumulator.cwd);
        accumulator.prompt.skillsByRoot[root] = (accumulator.prompt.skillsByRoot[root] ?? 0) + 1;
    }
}

function recordToolUsage(
    record: RolloutPayload,
    at: string | null,
    payload: ResponseItemPayload | undefined,
    accumulator: ThreadTraceAccumulator
): void {
    if (record.type !== "response_item") return;
    if (record.payload && countImageObjects(record.payload) > 0) {
        accumulator.compaction.responseImageItems += 1;
    }
    if (!payload) return;
    if (payload.type === "message") {
        recordInitialDeveloperPrompt(payload, accumulator);
        if (payload.role === "assistant") accumulator.prompt.seenAgentOutput = true;
        recordTagOnlyAssistantMessage(payload, accumulator);
        return;
    }
    if (payload.type === "custom_tool_call" || payload.type === "function_call") {
        accumulator.prompt.seenAgentOutput = true;
        recordPromptSkillReads(payload, accumulator);
        const reached = toolsOfCall(payload);
        for (const tool of reached) {
            const counts = isMcpToolKey(tool) ? accumulator.responseMcpTools : accumulator.responseTools;
            counts[tool] = (counts[tool] ?? 0) + 1;
        }
        if (typeof payload.call_id !== "string") return;
        accumulator.callTools.set(payload.call_id, reached.join("+"));
        const rawInput = callInputText(payload);
        if (rawInput) accumulator.callInputs.set(payload.call_id, rawInput);
        return;
    }
    if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
        recordToolCallOutput(at, payload, accumulator);
    }
}

function recordReadInvestigation(cwd: string, sourcePath: string, accumulator: ThreadTraceAccumulator): void {
    const file = path.resolve(cwd, sourcePath);
    if (accumulator.reads.has(file)) accumulator.investigation.repeatedReads += 1;
    accumulator.reads.add(file);
    accumulator.investigation.filesRead = accumulator.reads.size;
}

function recordSearchInvestigation(cwd: string, query: string, sourcePath: string, accumulator: ThreadTraceAccumulator): void {
    const key = `${query}\0${path.resolve(cwd, sourcePath)}`;
    accumulator.investigation.searches += 1;
    if (accumulator.searchKeys.has(key)) accumulator.investigation.repeatedSearches += 1;
    accumulator.searchKeys.add(key);
}

function recordCommandInvestigation(item: Record<string, unknown>, accumulator: ThreadTraceAccumulator): void {
    const cwd = typeof item.cwd === "string" ? item.cwd : accumulator.cwd;
    const parsed = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [];
    for (const entry of parsed) {
        if (!isRecord(entry)) continue;
        if (entry.type === "read" && typeof entry.path === "string") {
            recordReadInvestigation(cwd, entry.path, accumulator);
        } else if (entry.type === "search") {
            const query = typeof entry.query === "string" ? entry.query : "";
            const searchPath = typeof entry.path === "string" ? entry.path : ".";
            recordSearchInvestigation(cwd, query, searchPath, accumulator);
        }
    }
}

/**
The tokens a provider reported, when it reported any.
*/
function recordTokenUsage(payload: Record<string, unknown>, investigation: MutableInvestigation): void {
    const info = isRecord(payload.info) ? payload.info : undefined;
    const usage = isRecord(info?.total_token_usage) ? info.total_token_usage : undefined;
    // A provider that reports no usage leaves every total at 0: unknown, not zero.
    if (typeof usage?.total_tokens === "number" && usage.total_tokens > 0) investigation.tokens = usage.total_tokens;
}

function recordInvestigation(record: RolloutPayload, at: string | null, payload: Record<string, unknown>, accumulator: ThreadTraceAccumulator): void {
    if (record.type !== "event_msg") return;
    const investigation = accumulator.investigation;
    if (investigation.firstEditAt !== null) return;
    if (payload.type === "token_count") {
        recordTokenUsage(payload, investigation);
        return;
    }
    if (payload.type !== "item_completed") return;
    const item = isRecord(payload.item) ? payload.item : {};
    const kind = typeof item.type === "string" ? item.type : "";
    investigation.observed = true;
    if (kind === "FileChange" || isFilesystemEdit(kind, item)) {
        investigation.firstEditAt = at ?? "";
        return;
    }
    if (NON_TOOL_ITEMS.has(kind)) return;
    investigation.toolCalls += 1;
    if (kind === "CommandExecution") recordCommandInvestigation(item, accumulator);
    else if (kind === "McpToolCall" && typeof item.server === "string") {
        if (item.server === FILESYSTEM_SERVER) recordFilesystemInvestigation(item, accumulator);
        const server = CONTEXT_SERVERS[item.server];
        if (server) investigation.context[server] += 1;
    }
}

function isFilesystemEdit(kind: string, item: Record<string, unknown>): boolean {
    return kind === "McpToolCall" && item.server === FILESYSTEM_SERVER && typeof item.tool === "string" && FILESYSTEM_EDIT_TOOLS.has(item.tool);
}

/**
A `filesystem` read or search, counted like the shell's own.
*/
function recordFilesystemInvestigation(item: Record<string, unknown>, accumulator: ThreadTraceAccumulator): void {
    const tool = typeof item.tool === "string" ? item.tool : "";
    const arguments_ = isRecord(item.arguments) ? item.arguments : {};
    if (FILESYSTEM_READ_TOOLS.has(tool)) {
        const paths = Array.isArray(arguments_.paths) ? arguments_.paths : [arguments_.path];
        for (const file of paths) if (typeof file === "string") recordReadInvestigation(accumulator.cwd, file, accumulator);
    } else if (FILESYSTEM_SEARCH_TOOLS.has(tool)) {
        const query = typeof arguments_.pattern === "string" ? arguments_.pattern : "";
        const searchPath = typeof arguments_.path === "string" ? arguments_.path : ".";
        recordSearchInvestigation(accumulator.cwd, query, searchPath, accumulator);
    }
}

function turnOutcome(payload: EventMessagePayload): string {
    if (payload.type === "turn_aborted") return `aborted:${typeof payload.reason === "string" ? excerpt(payload.reason) : "?"}`;
    return payload.error === undefined ? "completed" : "failed";
}

function turnDetail(payload: EventMessagePayload): string | null {
    if (payload.error !== undefined) {
        const message = isRecord(payload.error) && typeof payload.error.message === "string" ? payload.error.message : payload.error;
        return excerpt(message);
    }
    return typeof payload.last_agent_message === "string" ? excerpt(payload.last_agent_message) : null;
}

function recordStartedTurn(at: string | null, payload: EventMessagePayload, accumulator: ThreadTraceAccumulator): void {
    if (payload.type !== "task_started") return;
    const turnId = typeof payload.turn_id === "string" ? payload.turn_id : "";
    const turn = {
        turnId,
        started: at,
        ended: null,
        outcome: "running",
        detail: null
    };
    accumulator.open.set(turnId, turn);
    accumulator.turns.push(turn);
}

function recordCompletedTurn(at: string | null, payload: EventMessagePayload, accumulator: ThreadTraceAccumulator): void {
    if (payload.type !== "task_complete" && payload.type !== "turn_aborted") return;
    const turnId = typeof payload.turn_id === "string" ? payload.turn_id : "";
    const turn = accumulator.open.get(turnId);
    if (!turn) return;
    turn.ended = at;
    turn.outcome = turnOutcome(payload);
    turn.detail = turnDetail(payload);
    accumulator.open.delete(turnId);
}

function recordTurnEvent(
    record: RolloutPayload,
    at: string | null,
    payload: EventMessagePayload | undefined,
    accumulator: ThreadTraceAccumulator
): void {
    if (!payload || record.type !== "event_msg") return;
    recordStartedTurn(at, payload, accumulator);
    recordCompletedTurn(at, payload, accumulator);
}

function finiteNonNegative(record: unknown, key: string): number {
    if (!isRecord(record)) return 0;
    const value = record[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

/**
The cumulative usage the accumulator holds right now.

The accumulator keeps its totals as an offset plus the latest raw snapshot,
because a provider's cumulative total can reset. The sum is the thread's
cumulative usage at this point of its history.
*/
function tokenCumulative(state: TokenAccumulatorState): TokenCumulative {
    return {
        input: state.offsetIn + (state.prevRawIn ?? 0),
        cached: state.offsetCached + state.prevRawCached,
        output: state.offsetOut + state.prevRawOut,
        reasoning: state.offsetReas + state.prevRawReas,
        total: state.offsetTotal + (state.prevRawTotal ?? 0)
    };
}

function recordTokenEfficiency(
    payload: Record<string, unknown>,
    accumulator: ThreadTraceAccumulator,
    at: string | null,
    window: TraceWindow | undefined
): void {
    if (payload.type !== "token_count" || !isRecord(payload.info)) return;
    const total = isRecord(payload.info.total_token_usage) ? payload.info.total_token_usage : null;
    const rawTotal = finiteNonNegative(total, "total_tokens");
    if (rawTotal <= 0) return;

    const rawIn = finiteNonNegative(total, "input_tokens");
    const rawCached = finiteNonNegative(total, "cached_input_tokens");
    const rawOut = finiteNonNegative(total, "output_tokens");
    const rawReas = finiteNonNegative(total, "reasoning_output_tokens");
    const state = accumulator.tokenState;
    if (state.prevRawTotal === rawTotal && state.prevRawIn === rawIn) return;
    if (state.prevRawTotal !== null && rawTotal < state.prevRawTotal) {
        state.offsetIn += state.prevRawIn ?? 0;
        state.offsetCached += state.prevRawCached;
        state.offsetOut += state.prevRawOut;
        state.offsetReas += state.prevRawReas;
        state.offsetTotal += state.prevRawTotal;
        state.prevLastInput = 0;
    }
    state.prevRawIn = rawIn;
    state.prevRawCached = rawCached;
    state.prevRawOut = rawOut;
    state.prevRawReas = rawReas;
    state.prevRawTotal = rawTotal;
    state.observed = true;
    state.samples += 1;

    // The window's totals are the difference between the cumulative usage at
    // the window's end and the cumulative usage at its start, so a snapshot
    // before the window fixes the baseline and a snapshot inside it moves the
    // end. A snapshot after a closed window changes neither.
    if (window !== undefined) {
        const position = recordPosition(at, window);
        if (position === "before") {
            // The baseline is the cumulative usage as of the window's start, so
            // a snapshot that arrives after an in-window one does not move it.
            if (state.windowEndCumulative === null) state.windowStartCumulative = tokenCumulative(state);
        } else if (position === "inside") {
            state.windowEndCumulative = tokenCumulative(state);
            state.windowSamples += 1;
        }
    }

    const last = isRecord(payload.info.last_token_usage) ? payload.info.last_token_usage : null;
    const lastIn = finiteNonNegative(last, "input_tokens");
    const lastCached = finiteNonNegative(last, "cached_input_tokens");
    if (lastIn > state.peakInputTokens) state.peakInputTokens = lastIn;
    if (
        state.prevLastInput >= CACHE_DROP_MIN_INPUT &&
        lastIn >= CACHE_DROP_MIN_INPUT &&
        lastCached < Math.min(state.prevLastInput, lastIn) * CACHE_DROP_THRESHOLD
    ) {
        state.cacheDrops += 1;
    }
    if (lastIn > 0) state.prevLastInput = lastIn;
}

function recordCompactionRecord(record: RolloutPayload, accumulator: ThreadTraceAccumulator): void {
    if (record.type === "compacted") {
        accumulator.compaction.compactedRecords += 1;
        const replacementHistory =
            isRecord(record.payload) && Array.isArray(record.payload.replacement_history) ? record.payload.replacement_history : null;
        if (!replacementHistory) return;
        const serializedBytes = Buffer.byteLength(JSON.stringify(replacementHistory), "utf8");
        const imageCount = countImageObjects(replacementHistory);
        accumulator.compaction.maxReplacementItems = Math.max(accumulator.compaction.maxReplacementItems, replacementHistory.length);
        accumulator.compaction.maxReplacementBytes = Math.max(accumulator.compaction.maxReplacementBytes, serializedBytes);
        accumulator.compaction.maxReplacementImages = Math.max(accumulator.compaction.maxReplacementImages, imageCount);
        return;
    }
    if (record.type === "event_msg" && isRecord(record.payload) && record.payload.type === "context_compacted") {
        accumulator.compaction.contextCompactedEvents += 1;
    }
}

function incrementCount(accumulator: ThreadTraceAccumulator, key: string): void {
    accumulator.counts[key] = (accumulator.counts[key] ?? 0) + 1;
}

function accumulateTraceRecord(
    record: RolloutPayload,
    shouldIncludeItems: boolean,
    accumulator: ThreadTraceAccumulator,
    window: TraceWindow | undefined
): void {
    const at = typeof record.timestamp === "string" ? record.timestamp : null;
    recordCompactionRecord(record, accumulator);
    if (record.type === "response_item") {
        const payload = isResponseItemPayload(record.payload) ? record.payload : undefined;
        incrementCount(accumulator, `response_item:${payload?.type ?? ""}`);
        recordGapAndItems(record, at, payload, shouldIncludeItems, accumulator);
        recordToolUsage(record, at, payload, accumulator);
        return;
    }
    if (record.type === "event_msg") {
        const payload = isEventMessagePayload(record.payload) ? record.payload : undefined;
        incrementCount(accumulator, `event_msg:${payload?.type ?? ""}`);
        recordGapAndItems(record, at, payload, shouldIncludeItems, accumulator);
        recordTurnEvent(record, at, payload, accumulator);
        recordMcpToolCall(payload, accumulator);
        if (payload) {
            recordTokenEfficiency(payload, accumulator, at, window);
            recordInvestigation(record, at, payload, accumulator);
        }
        return;
    }
    incrementCount(accumulator, record.type);
}

/**
Count one completed MCP call and fold what an `xacpx` call's result names.
*/
function recordMcpToolCall(payload: EventMessagePayload | undefined, accumulator: ThreadTraceAccumulator): void {
    if (payload?.type !== "item_completed" || !isRecord(payload.item)) return;
    const item = payload.item;
    if (item.type !== "McpToolCall" || typeof item.server !== "string" || typeof item.tool !== "string") return;
    const key = mcpToolKey(item.server, item.tool);
    accumulator.itemMcpTools[key] = (accumulator.itemMcpTools[key] ?? 0) + 1;
    observeXacpxCall(accumulator.observedDelegations, item);
}

/**
The thread's calls by tool. A rollout that records `McpToolCall` items counts
its MCP calls from them; an older rollout without them counts the MCP calls
its plaintext `exec` sources name.
*/
function threadToolCounts(accumulator: ThreadTraceAccumulator): Record<string, number> {
    const hasMcpItems = Object.keys(accumulator.itemMcpTools).length > 0;
    return { ...accumulator.responseTools, ...(hasMcpItems ? accumulator.itemMcpTools : accumulator.responseMcpTools) };
}

function skillReadSummary(counts: ReadonlyMap<string, number>): {
    skillsRead: string[];
    skillReadCounts: Record<string, number>;
} {
    const skillsRead = counts.keys().toArray().sort(compareStrings);
    const skillReadCounts: Record<string, number> = {};
    for (const skill of skillsRead) skillReadCounts[skill] = counts.get(skill) ?? 0;
    return { skillsRead, skillReadCounts };
}

function buildThreadEfficiency(accumulator: ThreadTraceAccumulator, window: TraceWindow | undefined): SessionThreadEfficiency {
    const state = accumulator.tokenState;
    // A windowed trace answers for the window: its token usage is the
    // difference between the cumulative usage at the window's end and the
    // cumulative usage at its start, so the work a reused worker session did
    // for an earlier task is not counted as this task's.
    const cumulative = tokenCumulative(state);
    const baseline = state.windowStartCumulative;
    const end = state.windowEndCumulative;
    const isWindowed = window !== undefined;
    const observed = isWindowed ? end !== null : state.observed;
    const inputTokens = isWindowed ? (end === null ? 0 : end.input - (baseline?.input ?? 0)) : cumulative.input;
    const cachedInputTokens = isWindowed ? (end === null ? 0 : end.cached - (baseline?.cached ?? 0)) : cumulative.cached;
    const outputTokens = isWindowed ? (end === null ? 0 : end.output - (baseline?.output ?? 0)) : cumulative.output;
    const reasoningOutputTokens = isWindowed ? (end === null ? 0 : end.reasoning - (baseline?.reasoning ?? 0)) : cumulative.reasoning;
    const totalTokens = isWindowed ? (end === null ? 0 : end.total - (baseline?.total ?? 0)) : cumulative.total;
    const compaction = accumulator.compaction;
    const prompt = accumulator.prompt;
    return {
        tokens: {
            observed,
            samples: isWindowed ? state.windowSamples : state.samples,
            inputTokens,
            cachedInputTokens,
            outputTokens,
            reasoningOutputTokens,
            totalTokens,
            cacheHitPct: inputTokens > 0 ? round1((cachedInputTokens / inputTokens) * 100) : null,
            reasoningPct: outputTokens > 0 ? round1((reasoningOutputTokens / outputTokens) * 100) : null,
            peakInputTokens: state.peakInputTokens,
            cacheDrops: state.cacheDrops
        },
        compaction: {
            count: Math.max(compaction.compactedRecords, compaction.contextCompactedEvents),
            contextCompactedEvents: compaction.contextCompactedEvents,
            maxReplacementItems: compaction.maxReplacementItems,
            maxReplacementBytes: compaction.maxReplacementBytes,
            maxReplacementImages: compaction.maxReplacementImages,
            responseImageItems: compaction.responseImageItems
        },
        prompt: {
            initialDeveloperBytes: prompt.initialDeveloperBytes,
            initialDeveloperChars: prompt.initialDeveloperChars,
            // No tokenizer for the thread's provider model ships with the engine,
            // and a rollout's token usage is per request, not per message.
            initialDeveloperTokens: null,
            skillsCatalogBytes: prompt.skillsCatalogBytes,
            skillsLoaded: prompt.loadedSkills.size,
            skillsByRoot: prompt.skillsByRoot,
            ...skillReadSummary(prompt.skillReadCounts)
        }
    };
}

function summarizeThreadTurnEvidence(state: ThreadTraceState, meta: SessionMetaPayload, sessionId: string | null) {
    if (!state.metaSeen || typeof meta.id !== "string") return null;
    return summarizeCodexRolloutTurnState(state.codexTurns, { threadId: meta.id, ...(sessionId !== null && { sessionId }) });
}

function buildThreadTrace(
    file: string,
    state: ThreadTraceState,
    options: { shouldIncludeItems: boolean; window?: TraceWindow | undefined }
): SessionThreadTrace {
    const { meta, accumulator } = state;
    // A windowed trace answers for the window, so it reports the turn context
    // that was in effect inside it.
    const context = options.window !== undefined && state.windowContextSeen ? state.windowContext : state.context;
    const efficiency = buildThreadEfficiency(accumulator, options.window);
    // The investigation's token count is the same measurement the efficiency
    // reports, so a windowed trace reports the window's count rather than the
    // thread's whole history.
    const investigation =
        options.window !== undefined && efficiency.tokens.observed
            ? { ...accumulator.investigation, tokens: efficiency.tokens.totalTokens }
            : accumulator.investigation;
    const id = typeof meta.id === "string" ? meta.id : file;
    const sessionId = typeof meta.session_id === "string" ? meta.session_id : null;
    const turnEvidence = summarizeThreadTurnEvidence(state, meta, sessionId);
    return {
        id,
        sessionId,
        parentId: typeof meta.parent_thread_id === "string" ? meta.parent_thread_id : null,
        nickname: typeof meta.agent_nickname === "string" ? meta.agent_nickname : null,
        // A root thread carries no agent_role; it is the orchestrator.
        role: typeof meta.agent_role === "string" ? meta.agent_role : meta.thread_source === "subagent" ? null : "orchestrator",
        model: typeof context.model === "string" ? context.model : null,
        modelProvider: typeof meta.model_provider === "string" ? meta.model_provider : null,
        cliVersion: typeof meta.cli_version === "string" ? meta.cli_version : null,
        clientSurface: clientSurfaceFromOriginator(typeof meta.originator === "string" ? meta.originator : null),
        cwd: typeof meta.cwd === "string" ? meta.cwd : null,
        file,
        start: state.start,
        end: state.end,
        counts: accumulator.counts,
        turns: accumulator.turns,
        gaps: [...accumulator.gaps].sort((a, b) => b.seconds - a.seconds).slice(0, 5),
        tools: threadToolCounts(accumulator),
        ...(accumulator.observedDelegations.size > 0 && { observedDelegations: accumulator.observedDelegations.values().toArray() }),
        toolFailures: accumulator.toolFailures,
        ...(accumulator.tagOnlyMessages > 0 && {
            anomalies: {
                tagOnlyMessages: accumulator.tagOnlyMessages,
                samples: accumulator.tagOnlySamples
            }
        }),
        efficiency: efficiency,
        investigation: investigation,
        ...(turnEvidence !== null && { turnEvidence }),
        ...(options.shouldIncludeItems && {
            items: accumulator.items.map((item) => ({ ...item, threadId: id }))
        })
    };
}

/**
Everything one rollout's records have added up to so far.

The trace is a fold over the records in file order, so a rollout that has
grown since the last read only needs its new records folded in. The
thread's metadata is the first `session_meta` and the first `turn_context`
record anywhere in the file, and the accumulator is seeded from the
`session_meta` (its `cwd` resolves the paths the thread read), so the
metadata is fixed before any record is folded.
*/
interface ThreadTraceState {
    meta: SessionMetaPayload;
    /**
    Whether a `session_meta` record has been seen, which fixes `meta`.
    */
    metaSeen: boolean;
    context: TurnContextPayload;
    contextSeen: boolean;
    /**
    The turn context that was in effect inside the window, when one was read.
    */
    windowContext: TurnContextPayload;
    windowContextSeen: boolean;
    start: string | null;
    end: string | null;
    accumulator: ThreadTraceAccumulator;
    codexTurns: CodexRolloutTurnState;
}

/**
The cumulative usage a record outside the window still moves.

A token snapshot outside the window is not the window's usage, but it is the
baseline that usage is measured from: the window's totals are the difference
between the cumulative usage at the window's end and the cumulative usage at
its start.
*/
function recordWindowBaseline(record: RolloutPayload, accumulator: ThreadTraceAccumulator, at: string | null, window: TraceWindow | undefined): void {
    if (record.type !== "event_msg" || !isRecord(record.payload)) return;
    recordTokenEfficiency(record.payload, accumulator, at, window);
}

function shouldSkipUnplacedWindowRecord(state: ThreadTraceState, position: RecordPosition, window: TraceWindow | undefined): boolean {
    if (position !== "unplaced" || window === undefined) return false;
    state.codexTurns.isComplete = false;
    return true;
}

function foldTraceContextRecord(state: ThreadTraceState, record: RolloutPayload, position: RecordPosition): void {
    // The turn context is metadata: it says which model the thread was on.
    // A windowed trace prefers the context that was in effect inside the
    // window, and falls back to the one that was in effect when it opened.
    const payload = (record.payload as TurnContextPayload | undefined) ?? {};
    if (!state.contextSeen) {
        state.contextSeen = true;
        state.context = payload;
    }
    if (position === "inside" && !state.windowContextSeen) {
        state.windowContextSeen = true;
        state.windowContext = payload;
    }
    if (position === "before") foldCodexRolloutBaselineRecord(state.codexTurns, record);
    else if (position !== "after") foldCodexRolloutTurnRecord(state.codexTurns, record);
    incrementCount(state.accumulator, record.type);
}

function foldTraceRecord(state: ThreadTraceState, record: RolloutPayload, shouldIncludeItems: boolean, window: TraceWindow | undefined): void {
    const at = record.timestamp;
    const position = recordPosition(typeof at === "string" ? at : null, window);
    if (shouldSkipUnplacedWindowRecord(state, position, window)) return;
    if (record.type === "turn_context") {
        foldTraceContextRecord(state, record, position);
        return;
    }
    if (position === "before" || position === "after") {
        // The record is not the window's activity, but a token snapshot's
        // cumulative usage is still the baseline the window's usage is
        // measured from.
        recordWindowBaseline(record, state.accumulator, typeof at === "string" ? at : null, window);
        if (position === "before") foldCodexRolloutBaselineRecord(state.codexTurns, record);
        return;
    }
    if (typeof at === "string") {
        if (state.start === null || compareStrings(at, state.start) < 0) state.start = at;
        if (state.end === null || compareStrings(at, state.end) > 0) state.end = at;
    }
    foldCodexRolloutTurnRecord(state.codexTurns, record);
    accumulateTraceRecord(record, shouldIncludeItems, state.accumulator, window);
}

/**
Fold a whole rollout's records, with the metadata found first.
*/
function traceStateOf(
    records: readonly RolloutPayload[],
    shouldIncludeItems: boolean,
    window: TraceWindow | undefined,
    hasMalformedLines = false
): ThreadTraceState {
    const metaRecord = records.find((record) => record.type === "session_meta");
    const meta = (metaRecord?.payload as SessionMetaPayload | undefined) ?? {};
    const codexTurns = createCodexRolloutTurnState();
    if (hasMalformedLines) codexTurns.isComplete = false;
    const state: ThreadTraceState = {
        meta,
        metaSeen: metaRecord !== undefined,
        context: {},
        contextSeen: false,
        windowContext: {},
        windowContextSeen: false,
        start: null,
        end: null,
        accumulator: createTraceAccumulator(meta),
        codexTurns
    };
    for (const record of records) foldTraceRecord(state, record, shouldIncludeItems, window);
    return state;
}

/**
Whether a record could change a state's metadata, which the records already
folded were read against.
*/
function doesChangeMetadata(state: ThreadTraceState, record: RolloutPayload): boolean {
    return !state.metaSeen && record.type === "session_meta";
}

/**
The window of a rollout a trace answers for.

A rollout file is a session's whole history, and one session may have run
more than one delegated task. The window is what separates one task's
activity from the session's other activity: a record before the window
belongs to earlier work, and a record after it belongs to later work.

`end` is null while the work it describes is still open, so the window has
no upper bound yet.
*/
export interface TraceWindow {
    readonly start: string;
    readonly end: string | null;
}

/**
Where a record sits relative to the window.
*/
type RecordPosition = "before" | "inside" | "after" | "unplaced";

/**
A record's position in the window.

A record without a timestamp cannot be placed in a task window. Windowed
traces omit it so activity from a reused worker session is not attributed to
the wrong task. Unwindowed session traces retain it.
*/
function recordPosition(at: string | null, window: TraceWindow | undefined): RecordPosition {
    if (window === undefined) return "inside";
    if (at === null) return "unplaced";
    if (at < window.start) return "before";
    if (window.end !== null && at > window.end) return "after";
    return "inside";
}

/**
How a thread's rollout should be read.
*/
export interface TraceThreadOptions {
    /**
  Collect the truncated rollout items as well as the summary.
  */
    readonly items: boolean;
    /**
  Answer only for the activity inside this window.

  Absent, the whole rollout is the answer, which is what a session's own
  report asks for.
  */
    readonly window?: TraceWindow | undefined;
}

interface CachedThreadTrace {
    cursor: AppendedLinesCursor;
    state: ThreadTraceState;
}

/**
The most rollouts whose summary state is kept between reads.

A fleet scan reads every thread of up to `SESSION_FLEET_SCAN_LIMIT` sessions;
the bound only stops a long-lived process from keeping every rollout it was
ever asked about.
*/
export const THREAD_TRACE_CACHE_LIMIT = 1024;

const summaryTraceCache = new Map<string, CachedThreadTrace>();

function rememberTrace(identity: string, entry: CachedThreadTrace): void {
    summaryTraceCache.delete(identity);
    summaryTraceCache.set(identity, entry);
    while (summaryTraceCache.size > THREAD_TRACE_CACHE_LIMIT) {
        const oldest = summaryTraceCache.keys().next();
        if (oldest.done) break;
        summaryTraceCache.delete(oldest.value);
    }
}

/**
Forget every cached rollout summary.

The cache only ever saves work: a dropped entry is rebuilt from the file on
the next read.
*/
export function clearThreadTraceCache(): void {
    summaryTraceCache.clear();
}

function readRolloutRecords(file: string, cursor: AppendedLinesCursor | null) {
    const records: RolloutPayload[] = [];
    let hasMalformedLines = false;
    const read = readAppendedLines(file, cursor, (line) => {
        const record = parseRolloutLine(line);
        if (record) records.push(record);
        else hasMalformedLines = true;
    });
    if (!read) return null;
    const tail = read.tail === null ? null : parseRolloutLine(read.tail);
    const hasMalformedTail = read.tail !== null && tail === null;
    return { read, records, tail, hasMalformedLines, hasMalformedTail };
}

/**
A whole-file trace, read without the cache.
*/
function traceWholeRollout(file: string, shouldIncludeItems: boolean, window?: TraceWindow | undefined): SessionThreadTrace {
    const whole = readRolloutRecords(file, null);
    const records = whole ? [...whole.records, ...(whole.tail ? [whole.tail] : [])] : [];
    const hasMalformed = whole ? whole.hasMalformedLines || whole.hasMalformedTail : false;
    return buildThreadTrace(file, traceStateOf(records, shouldIncludeItems, window, hasMalformed), { shouldIncludeItems, window });
}

/**
The summary trace of a rollout, folding in only the records appended since
the last read of the same file.

The state is cached by the file's identity, so a rollout the Codex app
moved into `archived_sessions/` keeps its state. A file that was replaced
or rewritten, or that gains the `session_meta` its folded records were read
without, is folded again from its first record. The unterminated last line
a writer may still be writing is folded into a copy, never into the cache,
so the result is exactly what a whole-file read returns.
*/
function traceSummary(file: string): SessionThreadTrace {
    let cached: CachedThreadTrace | undefined;
    try {
        cached = summaryTraceCache.get(fileIdentity(statSync(file)));
    } catch {
        return traceWholeRollout(file, false);
    }
    let next = readRolloutRecords(file, cached?.cursor ?? null);
    if (!next) return traceWholeRollout(file, false);
    let state: ThreadTraceState;
    if (cached && next.read.wasResumed && next.records.every((record) => !doesChangeMetadata(cached.state, record))) {
        state = cached.state;
        if (next.hasMalformedLines) state.codexTurns.isComplete = false;
        for (const record of next.records) foldTraceRecord(state, record, false, undefined);
    } else {
        if (cached && next.read.wasResumed) next = readRolloutRecords(file, null) ?? next;
        state = traceStateOf(next.records, false, undefined, next.hasMalformedLines);
    }
    rememberTrace(next.read.cursor.identity, { cursor: next.read.cursor, state });
    const tail = next.tail;
    if (!tail && !next.hasMalformedTail) return structuredClone(buildThreadTrace(file, state, { shouldIncludeItems: false }));
    if (tail && doesChangeMetadata(state, tail)) return traceWholeRollout(file, false);
    const withTail = structuredClone(state);
    if (next.hasMalformedTail) withTail.codexTurns.isComplete = false;
    if (tail) foldTraceRecord(withTail, tail, false, undefined);
    return buildThreadTrace(file, withTail, { shouldIncludeItems: false });
}

/**
Read one rollout into the thread's facts.

The rollout is untrusted JSON: every record is parsed defensively and a
malformed line is skipped rather than aborting the read. A summary read
(`items: false`) reuses the records already folded from earlier reads of
the same file; an items read always reads the whole file, because the items
are a page of the transcript rather than a running total.
*/
export function traceThread(file: string, options: TraceThreadOptions): SessionThreadTrace {
    // A windowed trace answers a different question from the thread's own
    // summary, so it never reads the cached summary: the cache holds the
    // thread's whole history, and a window needs the file.
    if (options.window !== undefined) return traceWholeRollout(file, options.items, options.window);
    return options.items ? traceWholeRollout(file, true) : traceSummary(file);
}

/**
The SHA-256 of a file's bytes, used for the deployment-drift comparison.
*/
export function fileDigest(filePath: string): string {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}
