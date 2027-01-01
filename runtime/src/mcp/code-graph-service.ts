/**
The one Runtime owner of structural code intelligence in a process.

The gateway creates one service and every role's `code-graph` backend calls
it, so a workspace is indexed once however many roles and clients query it.
The engine runs in a child process (see code-graph-worker.ts), because the
parser's native memory goes back to the host only when its process ends. This
side owns admission of the workspace, the persistent cache location, the
cross-process lease on that cache, deadlines, recovery when the engine stops
and stopping an engine nobody uses.
*/
import { type ChildProcess, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isPathWithin, resolveExistingPhysicalDirectory, tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";

import { autodevStateHome } from "../shared/autodev-home.ts";
import { didStopChild, type StopChildOptions } from "../shared/bounded-wait.ts";
import type { CodeGraphRequest, CodeGraphResponse, CodeGraphStatus, CodeGraphTool } from "./code-graph-protocol.ts";

/**
How long a call waits for the engine before answering with the workspace's
progress instead. The build keeps running; a later call reads its result.
*/
const DEFAULT_CALL_DEADLINE_MS = 30_000;
const STATUS_DEADLINE_MS = 3000;
const CANCELLED_CALL = "The code graph call was cancelled.";
const DEFAULT_MAX_WORKSPACES = 2;
const DEFAULT_HEAP_LIMIT_MB = 4096;
/**
How long the engine stays loaded after its last call. A graph of this
repository holds about a gigabyte and reloads from its disk cache in one to
two seconds.
*/
const DEFAULT_IDLE_RELEASE_MS = 10 * 60_000;
const DEFAULT_STOP_GRACE: StopChildOptions = { termGraceMs: 2000, killGraceMs: 2000 };

export interface CodeGraphServiceOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly callDeadlineMs?: number;
    readonly maxWorkspaces?: number;
    readonly heapLimitMb?: number;
    readonly idleReleaseMs?: number;
    readonly stopGrace?: StopChildOptions;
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
    /**
    The one engine process; it stays here until its exit is observed.
    */
    private worker: ChildProcess | undefined;
    private isRetiring = false;
    private stopping: Promise<void> | undefined;
    private idleTimer: NodeJS.Timeout | undefined;
    private activeCalls = 0;
    private nextId = 1;
    private readonly pending = new Map<number, Pending>();
    private readonly leases = new Map<string, number>();
    private readonly environment: NodeJS.ProcessEnv;
    private readonly callDeadlineMs: number;
    private readonly maxWorkspaces: number;
    private readonly heapLimitMb: number;
    private readonly idleReleaseMs: number;
    private readonly stopGrace: StopChildOptions;
    private lastWorkerFailure: string | undefined;

    constructor(options: CodeGraphServiceOptions = {}) {
        this.environment = options.environment ?? process.env;
        this.callDeadlineMs = options.callDeadlineMs ?? DEFAULT_CALL_DEADLINE_MS;
        this.maxWorkspaces = options.maxWorkspaces ?? DEFAULT_MAX_WORKSPACES;
        this.heapLimitMb = options.heapLimitMb ?? DEFAULT_HEAP_LIMIT_MB;
        this.idleReleaseMs = options.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS;
        this.stopGrace = options.stopGrace ?? DEFAULT_STOP_GRACE;
    }

    /**
    The child gets what Node and `git` need and none of the gateway's
    credentials. Its stdout goes to stderr, because a stdio MCP server's
    stdout is its protocol channel.
    */
    private ensureWorker(): ChildProcess {
        if (this.worker) return this.worker;
        const { PATH, HOME, TMPDIR, SystemRoot } = this.environment;
        const worker = fork(fileURLToPath(new URL("code-graph-worker.ts", import.meta.url)), [], {
            execArgv: [`--max-old-space-size=${this.heapLimitMb}`],
            env: { PATH, HOME, TMPDIR, SystemRoot },
            serialization: "advanced",
            stdio: ["ignore", 2, 2, "ipc"]
        });
        worker.on("message", (message: CodeGraphResponse) => this.onMessage(worker, message));
        worker.on("error", (error: Error) => {
            // A failed signal is reported here too, while the engine still
            // runs. Only an engine that never started ends without an exit.
            if (worker.pid === undefined) this.onWorkerStopped(worker, error.message);
        });
        worker.on("exit", (code, signal) => this.onWorkerStopped(worker, signal ? `signal ${signal}` : `exit code ${code}`));
        this.worker = worker;
        return worker;
    }

    private onMessage(worker: ChildProcess, message: CodeGraphResponse): void {
        if (this.worker !== worker) return;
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
    The engine's process has ended (idle, closed, memory limit, crash): fail
    every waiting call with its cause and release every cache lease. The next
    call starts a new engine, which reloads from the disk caches.
    */
    private onWorkerStopped(worker: ChildProcess, reason: string): void {
        if (this.worker !== worker) return;
        if (!this.isRetiring) this.lastWorkerFailure = reason;
        this.worker = undefined;
        this.isRetiring = false;
        for (const [id, entry] of this.pending) {
            this.pending.delete(id);
            entry.reject(new CodeGraphCallError(`The code graph engine stopped (${reason}); the next call restarts it.`));
        }
        for (const root of this.leases.keys()) this.releaseLease(root);
    }

    /**
    Ask the engine to end. Its exit, not this request, releases the caches it
    can write, so an engine that does not end keeps them from a second writer.
    */
    private stopEngine(): Promise<void> {
        clearTimeout(this.idleTimer);
        const worker = this.worker;
        if (!worker) return Promise.resolve();
        this.isRetiring = true;
        this.stopping ??= (async () => {
            try {
                await didStopChild(worker, this.stopGrace);
            } finally {
                this.stopping = undefined;
            }
        })();
        return this.stopping;
    }

    private armIdleRelease(): void {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => void this.releaseIfIdle(), this.idleReleaseMs);
        this.idleTimer.unref();
    }

    /**
    Stop the engine unless a call is waiting or a build is still running: a
    build outlives the call that started it.
    */
    private async releaseIfIdle(): Promise<void> {
        const worker = this.worker;
        if (!worker || this.isRetiring) return;
        const timer = this.idleTimer;
        const statuses = await Promise.allSettled(Array.from(this.leases.keys(), (root) => this.status(root)));
        // A call that came in meanwhile armed its own timer when it ended.
        if (this.activeCalls > 0 || this.idleTimer !== timer || this.worker !== worker || this.isRetiring) return;
        // Missing or rejected status is not proof that the engine finished writing its cache.
        const isBusy = statuses.some(
            (status) => status.status === "rejected" || !status.value || status.value.state === "indexing" || status.value.state === "refreshing"
        );
        if (isBusy) this.armIdleRelease();
        else await this.stopEngine();
    }

    private request(message: CodeGraphRequest): Promise<CodeGraphResponse> {
        const worker = this.ensureWorker();
        return new Promise<CodeGraphResponse>((resolve, reject) => {
            this.pending.set(message.id, { resolve, reject });
            worker.send(message, (error) => {
                if (!error) return;
                this.pending.delete(message.id);
                reject(new CodeGraphCallError(`The code graph engine could not be reached (${error.message}); retry shortly.`));
            });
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

    private async query(root: string, tool: CodeGraphTool, arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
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
            if (outcome === "aborted") throw new CodeGraphCallError(CANCELLED_CALL);
            if (outcome === "deadline") {
                // The engine keeps building; this call reports how far it got.
                throw new CodeGraphCallError(describeIndexing(await this.status(root)));
            }
            if (outcome.type === "error") throw new CodeGraphCallError(outcome.message, outcome.isInvalidArguments);
            if (outcome.type !== "result") throw new CodeGraphCallError("The code graph engine returned an unexpected reply.");
            return outcome.result;
        } finally {
            clearTimeout(timer);
            this.pending.delete(id);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
        }
    }

    /**
    Run one structural query for an admitted workspace. Resolves with the
    engine's JSON result, or rejects with an actionable error: arguments,
    indexing still in progress, a failed build or a stopped engine.
    */
    async call(workspace: string, tool: CodeGraphTool, arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
        const root = this.admittedRoot(workspace);
        this.activeCalls += 1;
        try {
            if (this.isRetiring) await this.stopEngine();
            if (this.isRetiring) throw new CodeGraphCallError("The previous code graph engine has not ended yet; retry shortly.");
            if (signal?.aborted) throw new CodeGraphCallError(CANCELLED_CALL);
            return await this.query(root, tool, arguments_, signal);
        } finally {
            this.activeCalls -= 1;
            if (this.worker && !this.isRetiring) this.armIdleRelease();
        }
    }

    /**
    The engine's view of one workspace. Null when it has not loaded it, or is
    too busy to answer within a few seconds (inside a synchronous build step).
    */
    async status(workspace: string): Promise<CodeGraphStatus | null> {
        if (!this.worker) return null;
        let root: string;
        try {
            root = resolveExistingPhysicalDirectory(workspace);
        } catch {
            return null;
        }
        const id = this.nextId++;
        let timer: NodeJS.Timeout | undefined;
        const busy = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), STATUS_DEADLINE_MS);
        });
        try {
            const reply = await Promise.race([this.request({ type: "status", id, root }), busy]);
            return reply?.type === "status" ? reply.status : null;
        } finally {
            clearTimeout(timer);
            this.pending.delete(id);
        }
    }

    /**
    Why the engine last stopped, for diagnostics.
    */
    workerFailure(): string | undefined {
        return this.lastWorkerFailure;
    }

    close(): Promise<void> {
        return this.stopEngine();
    }
}
