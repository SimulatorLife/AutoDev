import { statSync } from "node:fs";

export { resolveWorkspaceIdentity, type WorkspaceIdentityOptions } from "@simulatorlife/autodev-data/workspaces";

export const WORKSPACE_KEYS = Object.freeze(["cwd", "project_root", "working_directory"]);

export type JsonObject = Record<string, unknown>;
export type RequestHeaders = Record<string, string | string[] | undefined>;

export class WorkspaceResolutionError extends Error {}

/**
More than one workspace in the turn metadata exists on this host.
*/
export class AmbiguousWorkspaceError extends WorkspaceResolutionError {
    candidates: string[];
    constructor(candidates: string[]) {
        super(
            `turn metadata lists ${candidates.length} workspaces that exist on this host ` +
                `(${candidates.join(", ")}) and does not say which is active; refusing to let key order ` +
                "decide which repository this turn edits. Set CODEX_PROJECT_ROOT to pin one."
        );
        this.candidates = candidates;
    }
}

export function isDirectory(path: unknown): path is string {
    try {
        return typeof path === "string" && Boolean(path) && statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/**
Parse turn metadata only when it contains a valid JSON object.
*/
export function parseTurnMetadataJson(value: unknown): JsonObject | null {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

// Canonical Codex transport carries turn metadata as the
// `x-codex-turn-metadata` request header; callers that cannot set custom
// headers may instead embed the same JSON under
// `client_metadata["x-codex-turn-metadata"]` in the body.
export function turnMetadataFrom(headerValue: unknown, clientMetadata: unknown): JsonObject | null {
    const fromHeader = parseTurnMetadataJson(Array.isArray(headerValue) ? headerValue[0] : headerValue);
    if (fromHeader) return fromHeader;
    const embedded = clientMetadata && typeof clientMetadata === "object" ? (clientMetadata as JsonObject)["x-codex-turn-metadata"] : undefined;
    if (embedded && typeof embedded === "object" && !Array.isArray(embedded)) return embedded as JsonObject;
    return parseTurnMetadataJson(embedded);
}

/**
The Codex session an MCP request's turn metadata names.

Codex attaches the same turn metadata it sends the Responses API to every MCP
request, under `_meta["x-codex-turn-metadata"]` (`session_id`, `thread_id`,
`turn_id`; codex-cli 0.175.0). A launcher Codex shares across its threads
carries no session of its own, so this is the only per-call evidence of which
session made the call. The session wins over the thread, as it does for the
Router, so a subagent thread's calls land on the session its tree belongs to.
*/
export function codexTurnSessionId(meta: JsonObject): string | null {
    const turnMetadata = turnMetadataFrom(undefined, meta);
    for (const value of [turnMetadata?.session_id, turnMetadata?.thread_id]) {
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
}

function workspacePathFromEntry(entry: unknown): string | null {
    if (typeof entry === "string") return entry;
    if (entry && typeof entry === "object") {
        const record = entry as JsonObject;
        for (const key of [...WORKSPACE_KEYS, "path"]) {
            if (typeof record[key] === "string") return record[key] as string;
        }
    }
    return null;
}

// Codex's canonical transport keys the `workspaces` map by the absolute
// repo/workspace path; each value normally carries only git metadata. Try
// valid map keys first, then structured path fields in each value.
//
// The caller does not identify which workspace is active, so two or more
// resolvable workspaces is an ambiguity, not a choice. Picking the first --
// which is what this used to do -- makes JSON key order decide which
// repository a coding agent edits, and key order carries no meaning and is
// not controlled by the caller. A turn from one repo could land in another,
// silently, and the only trace would be a working tree that changed under
// someone else's session. This resolver already refuses to guess when no
// workspace is resolvable; guessing between several is the same failure with
// worse consequences, so it refuses there too and the operator pins one with
// CODEX_PROJECT_ROOT if a multi-root turn is ever legitimate.
export function resolveWorkspaceFromTurnMetadata(turnMetadata: JsonObject | null): string | null {
    const workspaces = turnMetadata && typeof turnMetadata === "object" ? turnMetadata.workspaces : null;
    if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces)) return null;
    const fromKeys = Object.keys(workspaces).filter(isDirectory);
    if (fromKeys.length > 1) throw new AmbiguousWorkspaceError(fromKeys);
    if (fromKeys.length === 1) return fromKeys[0] ?? null;
    const fromValues = [...new Set(Object.values(workspaces).map(workspacePathFromEntry).filter(isDirectory))];
    if (fromValues.length > 1) throw new AmbiguousWorkspaceError(fromValues);
    return fromValues[0] ?? null;
}

function findDirectoryInObject(object: JsonObject | null | undefined): string | null {
    if (!object || typeof object !== "object") return null;
    for (const key of WORKSPACE_KEYS) {
        const value = object[key];
        if (isDirectory(value)) return value;
    }
    return null;
}

/**
Resolve a workspace from structured request fields only; task prose is
never consulted. The explicit operator override is provider-specific and is
passed by the caller after resolving its environment variable.
*/
export function resolveCwd(
    payload: JsonObject | null | undefined,
    headers: RequestHeaders | null | undefined,
    projectRoot: string | null = null
): string {
    const fromPayload = findDirectoryInObject(payload);
    if (fromPayload) return fromPayload;
    const meta = payload?.metadata as JsonObject | undefined;
    const fromMeta = findDirectoryInObject(meta);
    if (fromMeta) return fromMeta;

    const turnMetadata = turnMetadataFrom(headers?.["x-codex-turn-metadata"], payload?.client_metadata);
    let workspacePath: string | null;
    try {
        workspacePath = resolveWorkspaceFromTurnMetadata(turnMetadata);
    } catch (error) {
        if (!(error instanceof AmbiguousWorkspaceError)) throw error;
        // An explicit operator override is the documented way to pin one repo per
        // bridge, so it settles an ambiguity rather than being shadowed by it.
        if (projectRoot && isDirectory(projectRoot)) return projectRoot;
        throw error;
    }
    if (workspacePath) return workspacePath;
    if (projectRoot) {
        if (isDirectory(projectRoot)) return projectRoot;
        throw new WorkspaceResolutionError(`CODEX_PROJECT_ROOT=${JSON.stringify(projectRoot)} is set but is not a directory`);
    }
    throw new WorkspaceResolutionError(
        "request omitted a valid structured cwd/project_root/working_directory (top-level, metadata, or " +
            "x-codex-turn-metadata workspaces) and CODEX_PROJECT_ROOT is not set; refusing to guess a workspace " +
            "instead of silently landing an unrelated parent in this repository"
    );
}
