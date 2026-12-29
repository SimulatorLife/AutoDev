/**
The one Runtime owner of structural code intelligence in a process.

The gateway creates one service and every role's `code-graph` backend calls
it, so a workspace is indexed once however many roles and clients query it.
The engine runs in a worker thread (see code-graph-worker.ts); this side owns
admission of the workspace, the persistent cache location, the cross-process
lease on that cache, deadlines and recovery when the engine stops.
*/
import { createHash } from "node:crypto";
import { closeSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { isPathWithin, resolveExistingPhysicalDirectory, tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";

import { autodevStateHome } from "../shared/autodev-home.ts";
import type { CodeGraphRequest, CodeGraphResponse, CodeGraphStatus, CodeGraphTool } from "./code-graph-protocol.ts";

/**
How long a call waits for the engine before answering with the workspace's
progress instead. The build keeps running; a later call reads its result.
*/
const DEFAULT_CALL_DEADLINE_MS = 30_000;
const STATUS_DEADLINE_MS = 3000;
const DEFAULT_MAX_WORKSPACES = 2;
const DEFAULT_HEAP_LIMIT_MB = 4096;

export interface CodeGraphServiceOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly callDeadlineMs?: number;
    readonly maxWorkspaces?: number;
    readonly heapLimitMb?: number;
}

export class CodeGraphCallError extends Error {
    readonly isInvalidArguments: boolean;

    constructor(message: string, isInvalidArguments = false) {
        super(message);
        this.isInvalidArguments = isInvalidArguments;
    }
}

/**
The graph cache root: AutoDev state, never a repository.
*/
export function codeGraphCacheRoot(environment: NodeJS.ProcessEnv = process.env): string {
    return path.join(autodevStateHome(environment), "code-graph");
}

/**
A workspace's cache directory, named by the digest of its physical path so
two spellings of one checkout share one index and two checkouts never do.
*/
function codeGraphCacheDirectory(workspace: string, environment: NodeJS.ProcessEnv = process.env): string {
    return path.join(codeGraphCacheRoot(environment), createHash("sha256").update(resolveExistingPhysicalDirectory(workspace)).digest("hex"));
}

interface Pending {
    readonly resolve: (response: CodeGraphResponse) => void;
    readonly reject: (error: Error) => void;
}

function describeIndexing(status: CodeGraphStatus | null): string {
    if (!status) return "The code graph is indexing this workspace and the engine is busy building it; retry shortly.";
    if (status.state === "failed")
        return `The code graph build failed: ${status.failure?.message ?? "unknown error"}. It is retried on a later call.`;
    const elapsed = status.buildElapsedMs === undefined ? "" : ` for ${Math.round(status.buildElapsedMs / 1000)} s`;
    const progress =
        status.progress && status.progress.total > 0
            ? ` (${status.progress.current}/${status.progress.total}${status.progress.activity ? `, ${status.progress.activity}` : ""})`
            : "";
    return `The code graph is indexing this workspace${elapsed}${progress}; retry shortly. Call graph_status for progress.`;
}

export class CodeGraphService {
    private worker: Worker | undefined;
    private nextId = 1;
    private readonly pending = new Map<number, Pending>();
    private readonly leases = new Map<string, number>();
    private readonly environment: NodeJS.ProcessEnv;
    private readonly callDeadlineMs: number;
    private readonly maxWorkspaces: number;
    private readonly heapLimitMb: number;
    private lastWorkerFailure: string | undefined;

    constructor(options: CodeGraphServiceOptions = {}) {
        this.environment = options.environment ?? process.env;
        this.callDeadlineMs = options.callDeadlineMs ?? DEFAULT_CALL_DEADLINE_MS;
        this.maxWorkspaces = options.maxWorkspaces ?? DEFAULT_MAX_WORKSPACES;
        this.heapLimitMb = options.heapLimitMb ?? DEFAULT_HEAP_LIMIT_MB;
    }

    private ensureWorker(): Worker {
        if (this.worker) return this.worker;
        const worker = new Worker(new URL("code-graph-worker.ts", import.meta.url), {
            resourceLimits: { maxOldGenerationSizeMb: this.heapLimitMb },
            // stdout is a stdio MCP server's protocol channel: engine output
            // goes to stderr only.
            stdout: true
        });
        worker.stdout.pipe(process.stderr);
        worker.on("message", (message: CodeGraphResponse) => this.onMessage(message));
        worker.on("error", (error: Error) => this.onWorkerStopped(worker, error.message));
        worker.on("exit", (code) => this.onWorkerStopped(worker, `exit code ${code}`));
        this.worker = worker;
        return worker;
    }

    private onMessage(message: CodeGraphResponse): void {
        if (message.type === "evicted") {
            this.releaseLease(message.root);
            return;
        }
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        entry.resolve(message);
    }

    /**
    A stopped engine (memory limit, crash) fails every waiting call with its
    cause and releases every lease; the next call starts a new engine, which
    reloads from the disk caches.
    */
    private onWorkerStopped(worker: Worker, reason: string): void {
        if (this.worker !== worker) return;
        this.worker = undefined;
        this.lastWorkerFailure = reason;
        for (const [id, entry] of this.pending) {
            this.pending.delete(id);
            entry.reject(new CodeGraphCallError(`The code graph engine stopped (${reason}); the next call restarts it.`));
        }
        for (const root of this.leases.keys()) this.releaseLease(root);
    }

    private request(message: CodeGraphRequest): Promise<CodeGraphResponse> {
        const worker = this.ensureWorker();
        return new Promise<CodeGraphResponse>((resolve, reject) => {
            this.pending.set(message.id, { resolve, reject });
            worker.postMessage(message);
        });
    }

    /**
    Hold the workspace cache exclusively for this process while the engine
    may write it. Another AutoDev process that owns it is reported, not raced.
    */
    private acquireLease(root: string, cacheDirectory: string): void {
        if (this.leases.has(root)) return;
        mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 });
        const descriptor = tryAcquireDirectoryLease(cacheDirectory, "exclusive");
        if (descriptor === null)
            throw new CodeGraphCallError("Another AutoDev process owns this workspace's code graph; query it through the shared MCP gateway.");
        this.leases.set(root, descriptor);
    }

    private releaseLease(root: string): void {
        const descriptor = this.leases.get(root);
        if (descriptor === undefined) return;
        this.leases.delete(root);
        closeSync(descriptor);
    }

    /**
    The home directory, its ancestors and the filesystem root are never a
    workspace graph: indexing one would read everything beneath it.
    */
    private admittedRoot(workspace: string): string {
        let root: string;
        let home: string;
        try {
            root = resolveExistingPhysicalDirectory(workspace);
            home = resolveExistingPhysicalDirectory(this.environment.HOME?.trim() || homedir());
        } catch {
            throw new CodeGraphCallError("The code graph requires an existing, accessible project workspace directory.");
        }
        if (isPathWithin(root, home) || path.dirname(root) === root)
            throw new CodeGraphCallError(
                "The code graph serves project workspaces, not the home directory, one of its ancestors or the filesystem root."
            );
        return root;
    }

    /**
    The status, or null when the engine thread is too busy to answer
    within a few seconds (it is then inside a synchronous build step).
    */
    private async boundedStatus(root: string): Promise<CodeGraphStatus | null> {
        let timer: NodeJS.Timeout | undefined;
        const busy = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), STATUS_DEADLINE_MS);
        });
        try {
            return await Promise.race([this.status(root), busy]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
    Run one structural query for an admitted workspace. Resolves with the
    engine's JSON result, or rejects with an actionable error: arguments,
    indexing still in progress, a failed build or a stopped engine.
    */
    async call(workspace: string, tool: CodeGraphTool, arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
        const root = this.admittedRoot(workspace);
        const cacheDirectory = codeGraphCacheDirectory(root, this.environment);
        this.acquireLease(root, cacheDirectory);
        const id = this.nextId++;
        const response = this.request({ type: "call", id, root, cacheDirectory, maxWorkspaces: this.maxWorkspaces, tool, arguments: arguments_ });
        let timer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        const interrupted = new Promise<"deadline" | "aborted">((resolve) => {
            timer = setTimeout(() => resolve("deadline"), this.callDeadlineMs);
            onAbort = () => resolve("aborted");
            signal?.addEventListener("abort", onAbort, { once: true });
        });
        try {
            const outcome = await Promise.race([response, interrupted]);
            if (outcome === "aborted") throw new CodeGraphCallError("The code graph call was cancelled.");
            if (outcome === "deadline") {
                // The engine keeps building; this call reports how far it got.
                this.pending.delete(id);
                throw new CodeGraphCallError(describeIndexing(await this.boundedStatus(root)));
            }
            if (outcome.type === "error") throw new CodeGraphCallError(outcome.message, outcome.isInvalidArguments);
            if (outcome.type !== "result") throw new CodeGraphCallError("The code graph engine returned an unexpected reply.");
            return outcome.result;
        } finally {
            clearTimeout(timer);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
        }
    }

    /**
    The engine's view of one workspace, or null when it has not loaded it.
    */
    async status(workspace: string): Promise<CodeGraphStatus | null> {
        if (!this.worker) return null;
        let root: string;
        try {
            root = resolveExistingPhysicalDirectory(workspace);
        } catch {
            return null;
        }
        const reply = await this.request({ type: "status", id: this.nextId++, root });
        return reply.type === "status" ? reply.status : null;
    }

    /**
    Why the engine last stopped, for diagnostics.
    */
    workerFailure(): string | undefined {
        return this.lastWorkerFailure;
    }

    async close(): Promise<void> {
        const worker = this.worker;
        this.worker = undefined;
        for (const root of this.leases.keys()) this.releaseLease(root);
        if (worker) await worker.terminate();
    }
}
