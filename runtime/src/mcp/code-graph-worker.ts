/**
The code-graph engine process. It owns every `@lzehrung/codegraph-core`
session of its service, so index builds -- seconds to minutes of CPU on a
large checkout -- never block the gateway's event loop, its heap limit and
crashes are its own, and all its memory returns to the host when it ends.

Each workspace has one live session and one published snapshot. Queries read
the published snapshot; a query that finds the working tree changed starts a
refresh on the live session and answers from the previous snapshot, labelled
stale, until the refresh publishes. Readiness is a loaded snapshot, never the
existence of a cache directory.
*/
import { rmSync } from "node:fs";
import path from "node:path";

import {
    type AgentFreshnessResult,
    type AgentProjectSnapshot,
    type AgentSession,
    createAgentSession,
    findCalleesWithSession,
    findCallersWithSession,
    tool_getDependencies,
    tool_getReverseDependencies,
    workspaceSymbolsWithSession
} from "@lzehrung/codegraph-core/agent";
import { isPathWithin } from "@simulatorlife/autodev-data/files";

import { errorMessage } from "../shared/error-message.ts";
import type { CodeGraphRequest, CodeGraphResponse, CodeGraphStatus, CodeGraphTool } from "./code-graph-protocol.ts";

/**
A failed build is retried by the next query after this long, so a broken
checkout does not rebuild on every call.
*/
const FAILED_BUILD_RETRY_MS = 30_000;
/**
How long a query waits for an in-flight refresh before answering from the
previous snapshot.
*/
const REFRESH_WAIT_MS = 5000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_DEPTH = 10;

interface PublishedSnapshot {
    readonly snapshot: AgentProjectSnapshot;
    readonly builtAt: number;
    readonly buildMs: number;
}

class CodeGraphUserError extends Error {}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds).unref();
    });
}

/**
Wait for a build without failing: its failure is recorded on the workspace
graph and reported by status and by the next query.
*/
async function settled(promise: Promise<void>): Promise<void> {
    try {
        await promise;
    } catch {
        // Recorded on the graph.
    }
}

function boundedInteger(value: unknown, fallback: number, maximum: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new CodeGraphUserError("Expected a positive integer.");
    return Math.min(value, maximum);
}

function requiredString(arguments_: Record<string, unknown>, name: string): string {
    const value = arguments_[name];
    if (typeof value !== "string" || value.trim() === "") throw new CodeGraphUserError(`Argument "${name}" must be a non-empty string.`);
    return value;
}

class WorkspaceGraph {
    private live: AgentSession;
    private published: PublishedSnapshot | undefined;
    private building: Promise<void> | undefined;
    private buildStartedAt: number | undefined;
    private progress: { current: number; total: number; activity: string | undefined } | undefined;
    private failure: { message: string; at: number } | undefined;
    private pendingChanges: string[] = [];
    private recoveredCache = false;
    private readonly cacheDirectory: string;
    lastUsed = Date.now();
    readonly root: string;

    constructor(root: string, cacheDirectory: string) {
        this.root = root;
        this.cacheDirectory = cacheDirectory;
        this.live = this.createSession();
    }

    private createSession(): AgentSession {
        return createAgentSession({
            root: this.root,
            // A repository-local codegraph config could widen discovery or
            // fail every load; AutoDev's own policy governs discovery.
            useConfig: false,
            freshness: { policy: "check" },
            buildOptions: {
                cache: "disk",
                cacheDir: this.cacheDirectory,
                logLevel: "silent",
                onProgress: (update) => {
                    this.progress = { current: update.current, total: update.total, activity: update.activity };
                }
            }
        });
    }

    private build(): Promise<void> {
        if (this.building) return this.building;
        if (this.failure && Date.now() - this.failure.at < FAILED_BUILD_RETRY_MS)
            return Promise.reject(new Error(`Code graph build failed: ${this.failure.message}`));
        this.buildStartedAt = Date.now();
        this.progress = undefined;
        const building = (async () => {
            try {
                let snapshot: AgentProjectSnapshot;
                try {
                    snapshot = await this.live.loadProject();
                } catch (error) {
                    // A cache that cannot be read is rebuilt once from the
                    // sources; the cache directory belongs to AutoDev alone.
                    if (this.recoveredCache) throw error;
                    this.recoveredCache = true;
                    this.live.invalidate();
                    rmSync(this.cacheDirectory, { recursive: true, force: true });
                    this.live = this.createSession();
                    snapshot = await this.live.loadProject();
                }
                const builtAt = Date.now();
                this.published = { snapshot, builtAt, buildMs: builtAt - (this.buildStartedAt ?? builtAt) };
                this.failure = undefined;
                this.pendingChanges = [];
            } catch (error) {
                this.failure = { message: errorMessage(error), at: Date.now() };
                throw error;
            } finally {
                this.building = undefined;
                this.buildStartedAt = undefined;
            }
        })();
        this.building = building;
        return building;
    }

    isBuilding(): boolean {
        return this.building !== undefined;
    }

    /**
    A session over the published snapshot, so library queries never trigger
    a rebuild of their own and always see the freshness AutoDev reports.
    */
    async readSession(): Promise<{ session: AgentSession; snapshot: AgentProjectSnapshot }> {
        this.lastUsed = Date.now();
        if (!this.published) {
            await this.build();
        } else if (!this.building) {
            const freshness = await this.live.checkFreshness?.();
            if (freshness?.state === "stale") {
                this.pendingChanges = freshness.changedFiles;
                this.live.invalidate();
                void settled(this.build());
            }
        }
        if (this.building && this.published) await Promise.race([settled(this.building), delay(REFRESH_WAIT_MS)]);
        const published = this.published;
        if (!published) throw new Error("Code graph build produced no snapshot.");
        const freshness: AgentFreshnessResult = this.building
            ? {
                  state: "stale",
                  changedFiles: this.pendingChanges.slice(0, 20),
                  changedFileCount: this.pendingChanges.length,
                  omittedChangedFileCount: Math.max(0, this.pendingChanges.length - 20),
                  reason: "the working tree changed; a refresh is in progress and this answer comes from the previous snapshot"
              }
            : { state: "fresh" };
        const session: AgentSession = {
            root: this.root,
            loadProject: () => Promise.resolve(published.snapshot),
            checkFreshness: () => Promise.resolve(freshness),
            invalidate: () => {}
        };
        return { session, snapshot: published.snapshot };
    }

    status(): CodeGraphStatus {
        const published = this.published;
        const state = this.building ? (published ? "refreshing" : "indexing") : published ? "ready" : this.failure ? "failed" : "not_built";
        return {
            root: this.root,
            state,
            ...(published && {
                files: published.snapshot.files.length,
                analysis: published.snapshot.analysis,
                builtAt: new Date(published.builtAt).toISOString(),
                buildMs: published.buildMs
            }),
            ...(this.buildStartedAt !== undefined && { buildElapsedMs: Date.now() - this.buildStartedAt }),
            ...(this.building && this.progress && { progress: this.progress }),
            ...(this.pendingChanges.length > 0 && { pendingChangedFiles: this.pendingChanges.length }),
            ...(this.failure && { failure: { message: this.failure.message, at: new Date(this.failure.at).toISOString() } })
        };
    }

    /**
    Start the first build without waiting, for a status probe that should
    make the workspace ready rather than only report it.
    */
    prepare(): void {
        if (!this.published && !this.building) void settled(this.build());
    }

    dispose(): void {
        this.live.invalidate();
    }
}

function workspaceFile(root: string, value: string): string {
    const resolved = path.resolve(root, value);
    if (!isPathWithin(root, resolved)) throw new CodeGraphUserError("The file is outside the admitted workspace.");
    return path.relative(root, resolved).split(path.sep).join("/");
}

async function runTool(graph: WorkspaceGraph, tool: CodeGraphTool, arguments_: Record<string, unknown>): Promise<unknown> {
    if (tool === "graph_status") {
        graph.prepare();
        return graph.status();
    }
    const { session, snapshot } = await graph.readSession();
    const root = graph.root;
    switch (tool) {
        case "find_symbols": {
            return workspaceSymbolsWithSession(session, {
                root,
                query: requiredString(arguments_, "query"),
                limit: boundedInteger(arguments_.limit, DEFAULT_LIMIT, MAX_LIMIT),
                ...(arguments_.exported_only === true && { exportedOnly: true })
            });
        }
        case "find_callers":
        case "find_callees": {
            const request = {
                root,
                handle: requiredString(arguments_, "symbol"),
                depth: boundedInteger(arguments_.depth, 1, MAX_DEPTH),
                limit: boundedInteger(arguments_.limit, DEFAULT_LIMIT, MAX_LIMIT)
            };
            return tool === "find_callers" ? findCallersWithSession(session, request) : findCalleesWithSession(session, request);
        }
        case "file_dependencies": {
            const file = workspaceFile(root, requiredString(arguments_, "file"));
            const options = {
                index: snapshot.index,
                depth: boundedInteger(arguments_.depth, 1, MAX_DEPTH),
                limit: boundedInteger(arguments_.limit, DEFAULT_LIMIT * 4, MAX_LIMIT)
            };
            const direction = arguments_.direction ?? "imports";
            if (direction === "imports") return tool_getDependencies(root, file, options);
            if (direction === "importers") return tool_getReverseDependencies(root, file, options);
            throw new CodeGraphUserError('Argument "direction" must be "imports" or "importers".');
        }
        default: {
            const unknown: never = tool;
            throw new CodeGraphUserError(`Unknown code graph tool: ${String(unknown)}`);
        }
    }
}

const graphs = new Map<string, WorkspaceGraph>();

function graphFor(request: Extract<CodeGraphRequest, { type: "call" }>): WorkspaceGraph {
    let graph = graphs.get(request.root);
    if (!graph) {
        graph = new WorkspaceGraph(request.root, request.cacheDirectory);
        graphs.set(request.root, graph);
        evictBeyond(request.maxWorkspaces, graph);
    }
    return graph;
}

/**
Keep at most `maximum` loaded workspaces: drop the least recently used one
that is not building. Its disk cache stays, so it reloads warm.
*/
function evictBeyond(maximum: number, keep: WorkspaceGraph): void {
    const idle = graphs
        .values()
        .filter((graph) => graph !== keep && !graph.isBuilding())
        .toArray()
        .sort((left, right) => left.lastUsed - right.lastUsed);
    while (graphs.size > maximum && idle.length > 0) {
        const evicted = idle.shift()!;
        evicted.dispose();
        graphs.delete(evicted.root);
        post({ type: "evicted", root: evicted.root });
    }
}

function post(message: CodeGraphResponse): void {
    process.send?.(message);
}

async function answer(request: Extract<CodeGraphRequest, { type: "call" }>): Promise<void> {
    try {
        post({ type: "result", id: request.id, result: await runTool(graphFor(request), request.tool, request.arguments) });
    } catch (error) {
        post({
            type: "error",
            id: request.id,
            message: errorMessage(error),
            isInvalidArguments: error instanceof CodeGraphUserError
        });
    }
}

// The engine never outlives the service that started it.
process.once("disconnect", () => process.exit());

process.on("message", (request: CodeGraphRequest) => {
    if (request.type === "status") {
        post({ type: "status", id: request.id, status: graphs.get(request.root)?.status() ?? null });
        return;
    }
    void answer(request);
});
