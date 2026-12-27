/**
Opens game sessions, and removes what an earlier Runtime left behind.

This is the Runtime side of launch discovery only. It offers what a snapshot
declares and runs the candidate it is given; choosing one is the player
agent's work.
*/
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { asRecord, isBoundedText, type WorkspacePlaytestingGrant, type WorkspacePlaytestingLimits } from "@simulatorlife/autodev-core";

import { readProcessStartIdentitySync } from "../../mcp/command-process-tree.ts";
import { autodevRunDirectory } from "../../shared/autodev-home.ts";
import { ensurePrivateDirectory, privateRead, privateWrite } from "../../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../../shared/runtime-directory-lease.ts";
import type { GameSandboxAvailability } from "./availability.ts";
import { createGameSessionDirectories, createGameToolResolver, gameSandboxAvailability, type ResolveGameTools } from "./game-sandbox.ts";
import { GameSession, type GameSessionBounds } from "./game-session.ts";
import { readGameLaunchDeclarations } from "./launch-declarations.ts";
import { writeListenLoopbackPreload } from "./listen-preload.ts";
import { removePrivateTree } from "./private-tree.ts";
import { SessionProcesses, type SessionProcessIdentity } from "./session-processes.ts";
import { type GameSnapshotRequest, materializeGameSnapshot, pruneGameSnapshots } from "./snapshot.ts";

const SESSION_RECORD_SCHEMA = "autodev-game-session-v1";
const SESSION_RECORD_FILE = "session.json";
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const GIBIBYTE = 1024 * 1024 * 1024;

export const GAME_SESSION_BOUNDS: GameSessionBounds = {
    memoryBytes: 6 * GIBIBYTE,
    cpuMs: 2 * 60 * 60 * 1000,
    processCount: 256,
    diskBytes: 6 * GIBIBYTE,
    installMs: 10 * 60 * 1000,
    buildMs: 10 * 60 * 1000,
    readinessMs: 2 * 60 * 1000,
    logBytes: 64 * 1024
};

export interface GameSessionSandboxOptions {
    /**
  The Runtime-owned private root; below the AutoDev run directory by default.
  */
    readonly root?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly registry?: string;
    readonly bounds?: Partial<GameSessionBounds>;
    readonly resolveTools?: ResolveGameTools;
    readonly availability?: () => GameSandboxAvailability;
}

export interface OpenGameSessionRequest extends Pick<GameSnapshotRequest, "workspace" | "source"> {
    readonly grant: Pick<WorkspacePlaytestingGrant, "limits" | "allowRegistryInstall" | "revokedAt">;
    /**
  The launch request's limits. The lower of these and the grant's applies.
  */
    readonly limits: Pick<WorkspacePlaytestingLimits, "wallTimeMs" | "launchAttemptsPerEpisode">;
    /**
  Aborted when the episode is cancelled or its grant is revoked.
  */
    readonly signal: AbortSignal;
}

export type OpenGameSessionResult =
    | Extract<GameSandboxAvailability, { readonly status: "unavailable" }>
    | { readonly status: "open"; readonly session: GameSession }
    | { readonly status: "refused"; readonly code: "grant-revoked"; readonly reason: string };

interface SessionRecord {
    readonly schema: typeof SESSION_RECORD_SCHEMA;
    readonly marker: string;
    readonly startedAtMs: number;
    readonly supervisors: readonly SessionProcessIdentity[];
    readonly processes: readonly SessionProcessIdentity[];
}

function parseIdentities(value: unknown): readonly SessionProcessIdentity[] | null {
    if (!Array.isArray(value)) return null;
    const identities: SessionProcessIdentity[] = [];
    for (const entry of value) {
        const identity = asRecord(entry);
        const pid = identity?.pid;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || !isBoundedText(identity!.started, 64)) return null;
        identities.push({ pid, started: identity!.started });
    }
    return identities;
}

function readSessionRecord(directory: string): SessionRecord | null {
    let value: Record<string, unknown> | null;
    try {
        const text = privateRead(path.join(directory, SESSION_RECORD_FILE), MAX_RECORD_BYTES);
        value = asRecord(JSON.parse(text));
    } catch {
        return null;
    }
    const supervisors = parseIdentities(value?.supervisors);
    const processes = parseIdentities(value?.processes);
    return supervisors !== null &&
        processes !== null &&
        value?.schema === SESSION_RECORD_SCHEMA &&
        isBoundedText(value.marker, 128) &&
        Number.isSafeInteger(value.startedAtMs)
        ? { schema: SESSION_RECORD_SCHEMA, marker: value.marker, startedAtMs: value.startedAtMs as number, supervisors, processes }
        : null;
}

/**
End one abandoned session. Its owner is gone, because its lease is free. A
session without a readable record never started a process: the record is
written before the first one can.
*/
async function reapSession(directory: string): Promise<void> {
    const lease = tryAcquireRuntimeDirectoryLease(directory, "exclusive");
    if (lease === null) return;
    try {
        const record = readSessionRecord(directory);
        if (record !== null) {
            const processes = new SessionProcesses({
                marker: record.marker,
                directory: path.join(directory, "box"),
                startedAtMs: record.startedAtMs,
                known: record.processes
            });
            for (const { pid, started } of record.supervisors) if (readProcessStartIdentitySync(pid) === started) processes.addSupervisor(pid);
            if (!(await processes.killAll())) return;
        }
        await removePrivateTree(directory);
    } finally {
        closeSync(lease);
    }
}

export class GameSessionSandbox {
    private readonly options: GameSessionSandboxOptions;
    private readonly environment: NodeJS.ProcessEnv;
    private readonly root: string;
    private recovering: Promise<void> | null = null;

    constructor(options: GameSessionSandboxOptions = {}) {
        this.options = options;
        this.environment = options.environment ?? process.env;
        this.root = options.root ?? path.join(autodevRunDirectory(this.environment), "playtest");
    }

    private async removeAbandoned(): Promise<void> {
        const sessions = path.join(this.root, "s");
        for (const directory of [this.root, sessions]) ensurePrivateDirectory(directory);
        const names = await readdir(sessions);
        /* eslint-disable no-await-in-loop -- killing and removing is bulk I/O; one session at a time */
        for (const name of names) {
            try {
                await reapSession(path.join(sessions, name));
            } catch {
                // One session that cannot be removed must not keep the others.
                // It stays on disk, so the next start tries it again.
            }
        }
        /* eslint-enable no-await-in-loop */
        await pruneGameSnapshots(this.root);
    }

    availability(): GameSandboxAvailability {
        return (this.options.availability ?? gameSandboxAvailability)();
    }

    /**
    Remove the processes and files of sessions whose Runtime is gone, and
    snapshots nobody uses. Runs once, before the first session at the latest.
    */
    recover(): Promise<void> {
        this.recovering ??= this.removeAbandoned();
        return this.recovering;
    }

    async open(request: OpenGameSessionRequest): Promise<OpenGameSessionResult> {
        const availability = this.availability();
        if (availability.status === "unavailable") return availability;
        const { grant, limits, signal } = request;
        if (grant.revokedAt !== null) return { status: "refused", code: "grant-revoked", reason: "The workspace's Playtesting grant is revoked." };
        await this.recover();
        const snapshot = await materializeGameSnapshot({
            workspace: request.workspace,
            source: request.source,
            root: this.root,
            signal,
            environment: this.environment
        });
        try {
            const declarations = await readGameLaunchDeclarations(snapshot);
            signal.throwIfAborted();
            const directory = path.join(this.root, "s", randomBytes(4).toString("hex"));
            mkdirSync(directory, { mode: 0o700 });
            const lease = tryAcquireRuntimeDirectoryLease(directory, "exclusive");
            if (lease === null) throw new Error("The game session directory could not be claimed.");
            const directories = createGameSessionDirectories(path.join(directory, "box"));
            const preload = writeListenLoopbackPreload(directory);
            const marker = randomBytes(16).toString("hex");
            const startedAtMs = Date.now();
            const supervisors: SessionProcessIdentity[] = [];
            let known: readonly SessionProcessIdentity[] = [];
            const writeRecord = (): void => {
                const record: SessionRecord = { schema: SESSION_RECORD_SCHEMA, marker, startedAtMs, supervisors, processes: known };
                privateWrite(path.join(directory, SESSION_RECORD_FILE), JSON.stringify(record));
            };
            writeRecord();
            const processes = new SessionProcesses({
                marker,
                directory: directories.box,
                startedAtMs,
                onJoined(identities) {
                    known = identities;
                    writeRecord();
                }
            });
            const session = new GameSession({
                snapshot,
                declarations,
                directory,
                directories,
                lease,
                marker,
                preload,
                processes,
                onSupervisor(pid) {
                    const started = readProcessStartIdentitySync(pid);
                    if (started !== null) supervisors.push({ pid, started });
                    writeRecord();
                },
                resolveTools: this.options.resolveTools ?? createGameToolResolver(this.environment),
                registry: this.options.registry ?? "https://registry.npmjs.org",
                allowRegistryInstall: grant.allowRegistryInstall,
                attemptLimit: Math.min(grant.limits.launchAttemptsPerEpisode, limits.launchAttemptsPerEpisode),
                wallTimeMs: Math.min(grant.limits.wallTimeMs, limits.wallTimeMs),
                bounds: { ...GAME_SESSION_BOUNDS, ...this.options.bounds },
                signal
            });
            return { status: "open", session };
        } catch (error) {
            snapshot.release();
            throw error;
        }
    }
}
