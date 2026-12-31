/**
Counts how much a Codex thread investigated before it first changed a file.

The operator's session report and the content-free scoped task report fold
the same records here, so the two never count the same call differently. The
paths and queries stay in the working state; only `counts` is published.
*/

import path from "node:path";

import { isRecord, type SessionInvestigation } from "@simulatorlife/autodev-core";

import type { MutableInvestigation } from "./mutable-session-types.ts";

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

export interface InvestigationState {
    readonly cwd: string;
    readonly counts: MutableInvestigation;
    readonly reads: Set<string>;
    readonly searchKeys: Set<string>;
}

export function createInvestigationState(cwd: string): InvestigationState {
    return {
        cwd,
        counts: {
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
        reads: new Set(),
        searchKeys: new Set()
    };
}

function recordReadInvestigation(cwd: string, sourcePath: string, state: InvestigationState): void {
    const file = path.resolve(cwd, sourcePath);
    if (state.reads.has(file)) state.counts.repeatedReads += 1;
    state.reads.add(file);
    state.counts.filesRead = state.reads.size;
}

function recordSearchInvestigation(cwd: string, query: string, sourcePath: string, state: InvestigationState): void {
    const key = `${query}\0${path.resolve(cwd, sourcePath)}`;
    state.counts.searches += 1;
    if (state.searchKeys.has(key)) state.counts.repeatedSearches += 1;
    state.searchKeys.add(key);
}

function recordCommandInvestigation(item: Record<string, unknown>, state: InvestigationState): void {
    const cwd = typeof item.cwd === "string" ? item.cwd : state.cwd;
    const parsed = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [];
    for (const entry of parsed) {
        if (!isRecord(entry)) continue;
        if (entry.type === "read" && typeof entry.path === "string") {
            recordReadInvestigation(cwd, entry.path, state);
        } else if (entry.type === "search") {
            const query = typeof entry.query === "string" ? entry.query : "";
            const searchPath = typeof entry.path === "string" ? entry.path : ".";
            recordSearchInvestigation(cwd, query, searchPath, state);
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

/**
Fold one rollout record, in order. Nothing after the first edit counts.
*/
export function foldInvestigationRecord(
    state: InvestigationState,
    type: string | undefined,
    at: string | null,
    payload: Record<string, unknown>
): void {
    if (type !== "event_msg") return;
    const investigation = state.counts;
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
    if (kind === "CommandExecution") recordCommandInvestigation(item, state);
    else if (kind === "McpToolCall" && typeof item.server === "string") {
        if (item.server === FILESYSTEM_SERVER) recordFilesystemInvestigation(item, state);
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
function recordFilesystemInvestigation(item: Record<string, unknown>, state: InvestigationState): void {
    const tool = typeof item.tool === "string" ? item.tool : "";
    const arguments_ = isRecord(item.arguments) ? item.arguments : {};
    if (FILESYSTEM_READ_TOOLS.has(tool)) {
        const paths = Array.isArray(arguments_.paths) ? arguments_.paths : [arguments_.path];
        for (const file of paths) if (typeof file === "string") recordReadInvestigation(state.cwd, file, state);
    } else if (FILESYSTEM_SEARCH_TOOLS.has(tool)) {
        const query = typeof arguments_.pattern === "string" ? arguments_.pattern : "";
        const searchPath = typeof arguments_.path === "string" ? arguments_.path : ".";
        recordSearchInvestigation(state.cwd, query, searchPath, state);
    }
}
