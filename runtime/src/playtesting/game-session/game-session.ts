/**
One episode's game session: a snapshot, a writable copy of it, and the bounded
attempts to start the game the snapshot declares.

The caller chooses every candidate. This module only checks that the snapshot
declares it, runs it confined and records what happened.
*/
import { createHash } from "node:crypto";
import { closeSync, existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
    PLAYTEST_LAUNCH_RECEIPT_SCHEMA,
    type PlaytestConsideredLaunchCandidate,
    playtestConsideredLaunchCandidateSchema,
    type PlaytestLaunchAttempt,
    type PlaytestLaunchAttemptResult,
    type PlaytestLaunchCandidate,
    type PlaytestLaunchConclusion,
    playtestLaunchConclusionSchema,
    type PlaytestLaunchFailureReason,
    type PlaytestLaunchLogReference,
    type PlaytestLaunchReceipt,
    playtestLaunchReceiptSchema,
    playtestLaunchResult,
    type PlaytestLaunchStep,
    type PlaytestLaunchStepKind,
    type PlaytestLaunchStepOutcome,
    type PlaytestLaunchTimeoutPhase,
    type PlaytestPackageManager
} from "@simulatorlife/autodev-core";
import { redactSecrets } from "@simulatorlife/autodev-data/diagnostics";
import { isPathWithin } from "@simulatorlife/autodev-data/files";

import type { TrustedExecutables } from "../../mcp/commands-execution.ts";
import { startRegistryProxy } from "../../mcp/commands-registry-proxy.ts";
import { GameProcess, type GameProcessSettlement, type GameResourceBounds } from "./game-process.ts";
import { type GameSessionDirectories, prepareGameCommand, type ResolveGameTools } from "./game-sandbox.ts";
import type { GameLaunchDeclarations, GamePackageDeclaration } from "./launch-declarations.ts";
import { GAME_LISTEN_CONSTRAINT } from "./listen-preload.ts";
import { cloneWritableTree, removePrivateTree } from "./private-tree.ts";
import { announcedAddresses, type GameAddress, gameAddressCandidates, probeHtml } from "./readiness.ts";
import type { SessionListener, SessionProcesses } from "./session-processes.ts";
import { type GameSnapshot, readSnapshotFile, readSnapshotText, type SnapshotTextRead } from "./snapshot.ts";
import { type GameFileServer, openContainedFile, openGameFileServer } from "./static-server.ts";

export interface GameSessionBounds extends GameResourceBounds {
    readonly installMs: number;
    readonly buildMs: number;
    readonly readinessMs: number;
    /**
  How much of one process's redacted output is kept.
  */
    readonly logBytes: number;
}

export type GameLaunchRefusal =
    "session-ended" | "launch-in-progress" | "launch-concluded" | "attempts-exhausted" | "invalid-candidate" | "not-declared" | "evidence-missing";

/**
A request that was not admitted. Nothing ran and no attempt was used.
*/
export class GameLaunchRefusedError extends Error {
    readonly code: GameLaunchRefusal;

    constructor(code: GameLaunchRefusal, message: string) {
        super(message);
        this.name = "GameLaunchRefusedError";
        this.code = code;
    }
}

export interface GameSessionParts {
    readonly snapshot: GameSnapshot;
    readonly declarations: GameLaunchDeclarations;
    /**
  The session's own directory, which holds its record and its `box`.
  */
    readonly directory: string;
    readonly directories: GameSessionDirectories;
    readonly lease: number;
    readonly marker: string;
    /**
  The read-only directory of the listen preloads, outside the box.
  */
    readonly preloads: string;
    readonly processes: SessionProcesses;
    readonly onSupervisor: (pid: number) => void;
    readonly resolveTools: ResolveGameTools;
    readonly registry: string;
    readonly allowRegistryInstall: boolean;
    readonly attemptLimit: number;
    readonly wallTimeMs: number;
    readonly bounds: GameSessionBounds;
    readonly signal: AbortSignal;
}

interface StepRecord {
    readonly kind: PlaytestLaunchStepKind;
    readonly packagePath: string;
    readonly script: string | null;
    readonly logId: string;
    readonly process: GameProcess;
}

interface AttemptRecord {
    readonly ordinal: number;
    readonly considered: PlaytestConsideredLaunchCandidate;
    readonly steps: StepRecord[];
    readonly startedAt: string;
    readonly started: number;
    packageManager: PlaytestLaunchAttempt["packageManager"];
    outcome: { readonly result: PlaytestLaunchAttemptResult; readonly durationMs: number } | null;
}

interface PreparedPackage {
    readonly declaration: GamePackageDeclaration;
    readonly manager: PlaytestPackageManager;
    readonly root: string;
    readonly lockfile: string | null;
    readonly tools: TrustedExecutables;
}

interface PackageUse {
    readonly packagePath: string;
    readonly install: boolean;
    readonly buildScript: string | null;
}

/**
How an attempt ends early.
*/
class AttemptEnded extends Error {
    readonly result: PlaytestLaunchAttemptResult;

    constructor(result: PlaytestLaunchAttemptResult) {
        super(result.status);
        this.name = "AttemptEnded";
        this.result = result;
    }
}

const READINESS_POLL_MS = 250;
const RESOURCE_LIMIT = "resource-limit";
const SANDBOX_FAILED = "sandbox-failed";
const MAX_RULED_OUT = 20;
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;
const YARN_CLASSIC_LOCKFILE = /^# yarn lockfile v1$/mu;

function failed(reason: PlaytestLaunchFailureReason, message: string, exitStatus: number | null = null): AttemptEnded {
    return new AttemptEnded({ status: "launch-failed", reason, message, exitStatus });
}

function timedOut(phase: PlaytestLaunchTimeoutPhase, message: string): AttemptEnded {
    return new AttemptEnded({ status: "timeout", phase, message });
}

function stepOutcome(settlement: GameProcessSettlement | null): PlaytestLaunchStepOutcome {
    if (settlement === null) return "running";
    if (settlement.violation?.kind === RESOURCE_LIMIT || settlement.status === "output_limit") return RESOURCE_LIMIT;
    if (settlement.violation !== null) return "stopped";
    if (settlement.status === "succeeded") return "succeeded";
    if (settlement.status === "timed_out") return "timeout";
    return settlement.status === "cancelled" ? "stopped" : "failed";
}

/**
Why a settled process ends the attempt whatever step it was.
*/
function sharedFailure(settlement: GameProcessSettlement): AttemptEnded | null {
    if (!settlement.isTreeGone) return failed(SANDBOX_FAILED, "Runtime could not verify that every process of this step ended.");
    if (settlement.violation?.kind === "listens-beyond-loopback") {
        return failed(
            "listens-beyond-loopback",
            `The game listens on every network interface (${settlement.violation.detail}), where other machines could reach it. It must listen on 127.0.0.1.`
        );
    }
    if (settlement.violation?.kind === RESOURCE_LIMIT) {
        return failed(RESOURCE_LIMIT, `The step exceeded its ${settlement.violation.detail} limit and was ended.`);
    }
    if (settlement.status === "output_limit") return failed(RESOURCE_LIMIT, "The step exceeded its log output limit and was ended.");
    if (settlement.violation !== null) return failed(SANDBOX_FAILED, settlement.violation.detail);
    if (settlement.status === "cancelled") return failed("cancelled", "The launch was stopped.");
    if (settlement.status === "startup_failure" || settlement.status === "infrastructure_error") {
        return failed(SANDBOX_FAILED, "The confined process could not be started.");
    }
    return null;
}

/**
A loopback port nothing listens on right now.
*/
async function freePort(): Promise<number> {
    const server = createServer();
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = server.address();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
    if (address === null || typeof address === "string") throw new Error("No loopback port is available.");
    return address.port;
}

export class GameSession {
    private readonly parts: GameSessionParts;
    private readonly ending = new AbortController();
    private readonly wallTimer: ReturnType<typeof setTimeout>;
    private readonly startedAt = new Date().toISOString();
    private readonly started = performance.now();
    private readonly attempts: AttemptRecord[] = [];
    private readonly ruledOut: PlaytestConsideredLaunchCandidate[] = [];
    private readonly installedRoots = new Set<string>();
    private conclusion: PlaytestLaunchConclusion | null = null;
    private launching: Promise<PlaytestLaunchAttemptResult> | null = null;
    private fileServer: GameFileServer | null = null;
    private closing: Promise<boolean> | null = null;
    private endedMs: number | null = null;
    private pathSet: ReadonlySet<string> | null = null;
    private readonly receiptListeners = new Set<() => void>();
    private readonly onAbort = (): void => {
        void this.close();
    };

    constructor(parts: GameSessionParts) {
        this.parts = parts;
        this.wallTimer = setTimeout(() => void this.close(), parts.wallTimeMs);
        this.wallTimer.unref();
        parts.signal.addEventListener("abort", this.onAbort, { once: true });
        if (parts.signal.aborted) void this.close();
    }

    private remainingMs(limit: number): number {
        const elapsedMs = Math.round(performance.now() - this.started);
        return Math.max(1, Math.min(limit, this.parts.wallTimeMs - elapsedMs));
    }

    private assertOpen(): void {
        if (this.isEnded) throw new GameLaunchRefusedError("session-ended", "The game session has ended.");
        if (this.launching !== null) throw new GameLaunchRefusedError("launch-in-progress", "Another launch is still running.");
        if (this.conclusion !== null)
            throw new GameLaunchRefusedError("launch-concluded", "This session already concluded that the game cannot be started.");
    }

    private assertEvidence(evidence: readonly string[]): void {
        const missing = evidence.find((file) => !this.parts.snapshot.paths.includes(file));
        if (missing !== undefined) throw new GameLaunchRefusedError("evidence-missing", `The snapshot has no file ${missing}.`);
    }

    private packageDeclaring(packagePath: string, scripts: readonly string[]): GamePackageDeclaration {
        const declaration = this.declarations.packages.find((entry) => entry.path === packagePath);
        if (declaration === undefined) throw new GameLaunchRefusedError("not-declared", `The snapshot declares no package at ${packagePath}.`);
        const unknown = scripts.find((script) => !Object.hasOwn(declaration.scripts, script));
        if (unknown !== undefined) throw new GameLaunchRefusedError("not-declared", `${declaration.manifest} declares no script ${unknown}.`);
        return declaration;
    }

    /**
    Admit only a candidate the snapshot itself declares.
    */
    private admit(input: unknown): PlaytestConsideredLaunchCandidate {
        const parsed = playtestConsideredLaunchCandidateSchema.safeParse(input);
        if (!parsed.success)
            throw new GameLaunchRefusedError("invalid-candidate", parsed.error.issues[0]?.message ?? "The launch candidate is invalid.");
        const { candidate, evidence } = parsed.data;
        this.assertEvidence(evidence);
        if (candidate.kind === "script") {
            this.packageDeclaring(candidate.packagePath, [candidate.script, ...(candidate.buildScript === null ? [] : [candidate.buildScript])]);
        } else if (candidate.build !== null) {
            this.packageDeclaring(candidate.build.packagePath, [candidate.build.script]);
        } else if (!this.parts.snapshot.paths.includes(path.posix.join(candidate.directory, candidate.entry))) {
            throw new GameLaunchRefusedError(
                "not-declared",
                `The snapshot has no document ${path.posix.join(candidate.directory, candidate.entry)}.`
            );
        }
        return parsed.data;
    }

    private async runAttempt(attempt: AttemptRecord): Promise<PlaytestLaunchAttemptResult> {
        await this.stopServing();
        this.attempts.push(attempt);
        let result: PlaytestLaunchAttemptResult;
        try {
            result = await this.start(attempt, attempt.considered.candidate);
        } catch (error) {
            result =
                error instanceof AttemptEnded
                    ? error.result
                    : failed(this.isEnded ? "cancelled" : "sandbox-failed", this.isEnded ? "The session ended." : "Runtime could not run the launch.")
                          .result;
        }
        attempt.outcome = { result, durationMs: Math.round(performance.now() - attempt.started) };
        const last = attempt.steps.at(-1)?.process;
        if (result.status !== "ready" && last?.result === null) {
            last.stop();
            await last.settled;
        }
        // A process that may have survived could reach whatever runs next.
        if (attempt.steps.some((step) => step.process.result?.isTreeGone === false)) void this.close();
        this.notifyReceiptChanged();
        return result;
    }

    private notifyReceiptChanged(): void {
        for (const listener of this.receiptListeners) listener();
    }

    private async start(attempt: AttemptRecord, candidate: PlaytestLaunchCandidate): Promise<PlaytestLaunchAttemptResult> {
        if (candidate.kind === "static" && candidate.build === null) {
            return this.serveFiles(path.join(this.parts.snapshot.tree, candidate.directory), candidate.entry);
        }
        const use: PackageUse =
            candidate.kind === "script"
                ? { packagePath: candidate.packagePath, install: candidate.install, buildScript: candidate.buildScript }
                : { packagePath: candidate.build!.packagePath, install: candidate.build!.install, buildScript: candidate.build!.script };
        const prepared = this.preparePackage(attempt, use.packagePath);
        await this.ensureWorkingCopy();
        if (use.install) await this.install(attempt, prepared);
        if (use.buildScript !== null) await this.build(attempt, prepared, use.buildScript);
        return candidate.kind === "script"
            ? this.serveScript(attempt, prepared, candidate.script)
            : this.serveFiles(path.join(this.parts.directories.work, candidate.directory), candidate.entry);
    }

    private preparePackage(attempt: AttemptRecord, packagePath: string): PreparedPackage {
        const declaration = this.packageDeclaring(packagePath, []);
        const { packageManager } = declaration;
        if (packageManager.status === "undetermined") {
            throw failed(
                "package-manager-undetermined",
                "No lockfile or supported packageManager field says which package manager this package uses."
            );
        }
        if (packageManager.status === "ambiguous") {
            throw failed("package-manager-ambiguous", `The package manager is ambiguous: ${packageManager.evidence.join(", ")}.`);
        }
        const { name, root, lockfile } = packageManager;
        attempt.packageManager = { name, root, lockfile };
        // Python is optional: many games are plain files that a script serves with it.
        const tools = this.parts.resolveTools(["node", name, "python3"]);
        if (tools.executables[name] === undefined || tools.executables.node === undefined) {
            throw failed("package-manager-missing", `${name} is not installed where Runtime looks for trusted tools.`);
        }
        return { declaration, manager: name, root, lockfile, tools };
    }

    private async ensureWorkingCopy(): Promise<void> {
        if (!existsSync(this.parts.directories.work)) await cloneWritableTree(this.parts.snapshot.tree, this.parts.directories.work);
    }

    private async spawn(
        attempt: AttemptRecord,
        target: PreparedPackage,
        step: Pick<StepRecord, "kind" | "packagePath" | "script">,
        run: { readonly arguments: readonly string[]; readonly timeoutMs: number; readonly registryEndpoint?: string }
    ): Promise<GameProcess> {
        const { directories, processes, bounds, marker, onSupervisor } = this.parts;
        const process = new GameProcess({
            prepared: prepareGameCommand({
                directories,
                cwd: path.join(directories.work, step.packagePath),
                packageManager: target.manager,
                tools: target.tools,
                arguments: run.arguments,
                marker,
                preloads: this.parts.preloads,
                port: await freePort(),
                ...(run.registryEndpoint !== undefined && { registryEndpoint: run.registryEndpoint })
            }),
            timeoutMs: run.timeoutMs,
            signal: this.ending.signal,
            processes,
            directory: directories.box,
            bounds,
            onSupervisor
        });
        attempt.steps.push({ ...step, logId: `attempt-${String(attempt.ordinal)}-${step.kind}`, process });
        return process;
    }

    private async installArguments(target: PreparedPackage): Promise<readonly string[]> {
        if (target.manager === "npm") return ["ci"];
        if (target.manager !== "yarn") return ["install", "--frozen-lockfile"];
        const lockfile = await readSnapshotText(this.parts.snapshot, target.lockfile!, MAX_LOCKFILE_BYTES);
        return YARN_CLASSIC_LOCKFILE.test(lockfile ?? "") ? ["install", "--frozen-lockfile", "--non-interactive"] : ["install", "--immutable"];
    }

    private async install(attempt: AttemptRecord, target: PreparedPackage): Promise<void> {
        if (this.installedRoots.has(target.root)) return;
        if (target.lockfile === null) throw failed("lockfile-missing", "An install needs a lockfile, and this package has none.");
        if (!this.parts.allowRegistryInstall) {
            throw failed("registry-not-granted", "The workspace's Playtesting grant does not allow an install to reach the package registry.");
        }
        const installArguments = await this.installArguments(target);
        const proxy = await startRegistryProxy({ registry: this.parts.registry });
        let settlement: GameProcessSettlement;
        try {
            const process = await this.spawn(
                attempt,
                target,
                { kind: "install", packagePath: target.root, script: null },
                { arguments: installArguments, timeoutMs: this.remainingMs(this.parts.bounds.installMs), registryEndpoint: proxy.endpoint }
            );
            settlement = await process.settled;
        } finally {
            await proxy.close();
        }
        const failure = sharedFailure(settlement);
        if (failure !== null) throw failure;
        if (settlement.status === "timed_out") throw timedOut("install", "The dependency install did not finish in time.");
        if (settlement.status !== "succeeded") throw failed("install-failed", "The dependency install failed.", settlement.exitStatus);
        this.installedRoots.add(target.root);
    }

    private async build(attempt: AttemptRecord, target: PreparedPackage, script: string): Promise<void> {
        const process = await this.spawn(
            attempt,
            target,
            { kind: "build", packagePath: target.declaration.path, script },
            { arguments: ["run", script], timeoutMs: this.remainingMs(this.parts.bounds.buildMs) }
        );
        const settlement = await process.settled;
        const failure = sharedFailure(settlement);
        if (failure !== null) throw failure;
        if (settlement.status === "timed_out") throw timedOut("build", "The build did not finish in time.");
        if (settlement.status !== "succeeded") throw failed("build-failed", "The build failed.", settlement.exitStatus);
    }

    private async serveScript(attempt: AttemptRecord, target: PreparedPackage, script: string): Promise<PlaytestLaunchAttemptResult> {
        const process = await this.spawn(
            attempt,
            target,
            { kind: "serve", packagePath: target.declaration.path, script },
            // The session's own wall time ends a server that is being played.
            { arguments: ["run", script], timeoutMs: this.remainingMs(Number.MAX_SAFE_INTEGER) }
        );
        const deadline = performance.now() + this.remainingMs(this.parts.bounds.readinessMs);
        /* eslint-disable no-await-in-loop -- a polling loop */
        while (process.result === null && performance.now() < deadline) {
            const ready = await this.findServedDocument(process);
            if (ready !== null && process.result === null) return ready;
            await Promise.race([process.settled, delay(READINESS_POLL_MS)]);
        }
        /* eslint-enable no-await-in-loop */
        const settlement = process.result;
        if (settlement === null) throw timedOut("readiness", "The game did not serve an HTML document on loopback in time.");
        throw (
            sharedFailure(settlement) ?? failed("exited-before-ready", "The game's process ended before it served anything.", settlement.exitStatus)
        );
    }

    /**
    Ask the session's own listening sockets for a document, and check after the
    answer that the one that gave it is still the session's.
    */
    private async findServedDocument(process: GameProcess): Promise<PlaytestLaunchAttemptResult | null> {
        const candidatesNow = async (): Promise<readonly GameAddress[]> => {
            let listeners: readonly SessionListener[] = [];
            try {
                listeners = await process.listeners();
            } catch {
                // Not observable this time; the next poll looks again.
            }
            return gameAddressCandidates(listeners, announcedAddresses(process.latestOutput));
        };
        const candidates = await candidatesNow();
        /* eslint-disable no-await-in-loop -- candidates are ordered; the first that answers wins */
        for (const candidate of candidates) {
            const probe = await probeHtml(candidate.origin, candidate.entryPath, this.ending.signal);
            if (probe === null || !probe.isHtml || probe.status < 200 || probe.status > 299) continue;
            const current = await candidatesNow();
            if (current.some((address) => address.origin === candidate.origin)) return { status: "ready", ...candidate, httpStatus: probe.status };
        }
        /* eslint-enable no-await-in-loop */
        return null;
    }

    private async serveFiles(directory: string, entry: string): Promise<PlaytestLaunchAttemptResult> {
        const missing = failed("static-entry-missing", `There is no document ${entry} to serve in the chosen directory.`);
        if (!existsSync(directory)) throw missing;
        const root = await this.containedDirectory(directory);
        const document = root === null ? null : await openContainedFile(root, entry);
        if (root === null || document === null) throw missing;
        await document.handle.close();
        const server = await openGameFileServer(root);
        this.fileServer = server;
        const entryPath = `/${entry.split("/").map(encodeURIComponent).join("/")}`;
        const probe = await probeHtml(server.origin, entryPath, this.ending.signal);
        if (probe?.status !== 200) {
            await this.stopServing();
            throw missing;
        }
        return { status: "ready", origin: server.origin, entryPath, addressSource: "runtime-file-server", httpStatus: probe.status };
    }

    /**
    The physical directory to serve, when it stays inside this session's copy
    or its snapshot.
    */
    private async containedDirectory(directory: string): Promise<string | null> {
        const physical = await realpath(directory);
        return [this.parts.snapshot.tree, this.parts.directories.work].some((root) => isPathWithin(root, physical)) ? physical : null;
    }

    private async stopServing(): Promise<void> {
        const server = this.fileServer;
        this.fileServer = null;
        await server?.close();
        const process = this.attempts.at(-1)?.steps.at(-1)?.process;
        if (process?.result !== null) return;
        process.stop();
        await process.settled;
    }

    private log(step: StepRecord): { readonly text: string; readonly reference: PlaytestLaunchLogReference } {
        const { directories, snapshot, bounds } = this.parts;
        // Redact before cutting: a cut could remove what marks a secret.
        const redacted = redactSecrets(step.process.latestOutput)
            .replaceAll(directories.box, "<session>")
            .replaceAll(snapshot.tree, "<snapshot>")
            .replaceAll(homedir(), "~");
        const encoded = Buffer.from(redacted);
        const isCut = encoded.length > bounds.logBytes;
        const text = isCut ? encoded.subarray(encoded.length - bounds.logBytes).toString("utf8") : redacted;
        return {
            text,
            reference: {
                logId: step.logId,
                sha256: createHash("sha256").update(text).digest("hex"),
                bytes: Buffer.byteLength(text),
                truncated: isCut || (step.process.result?.isOutputTruncated ?? false)
            }
        };
    }

    private async end(): Promise<boolean> {
        const { signal, processes, directory, snapshot, lease } = this.parts;
        clearTimeout(this.wallTimer);
        signal.removeEventListener("abort", this.onAbort);
        this.ending.abort();
        try {
            try {
                await this.launching;
            } catch {
                // The launch's own outcome is recorded on its attempt.
            }
            await this.stopServing();
            if (!(await processes.killAll())) return false;
            await removePrivateTree(directory);
            return true;
        } catch {
            return false;
        } finally {
            this.endedMs = Math.round(performance.now() - this.started);
            snapshot.release();
            closeSync(lease);
        }
    }

    get snapshot(): Pick<GameSnapshot, "identity" | "omitted" | "paths"> {
        return this.parts.snapshot;
    }

    get declarations(): GameLaunchDeclarations {
        return this.parts.declarations;
    }

    get isEnded(): boolean {
        return this.closing !== null;
    }

    /**
    Read one file of the snapshot as text. Only a path the snapshot lists is
    read: the tree is read-only, and a path outside it is never resolved.
    */
    readSnapshotFile(relativePath: string, maxBytes: number): Promise<SnapshotTextRead> {
        this.assertOpen();
        this.pathSet ??= new Set(this.parts.snapshot.paths);
        if (!this.pathSet.has(relativePath)) return Promise.resolve({ status: "missing" });
        return readSnapshotFile(this.parts.snapshot, relativePath, maxBytes);
    }

    /**
    Where the game is served, while it is.
    */
    get served(): { readonly origin: string; readonly entryPath: string } | null {
        const attempt = this.attempts.at(-1);
        if (this.isEnded || attempt?.outcome?.result.status !== "ready") return null;
        const server = attempt.steps.find((step) => step.kind === "serve");
        const isServing = server === undefined ? this.fileServer !== null : server.process.result === null;
        return isServing ? { origin: attempt.outcome.result.origin, entryPath: attempt.outcome.result.entryPath } : null;
    }

    /**
    Try to start the game one way. A process or file server from an earlier
    attempt is ended first.
    */
    async launch(input: PlaytestConsideredLaunchCandidate): Promise<PlaytestLaunchAttemptResult> {
        this.assertOpen();
        if (this.attempts.length >= this.parts.attemptLimit) {
            throw new GameLaunchRefusedError(
                "attempts-exhausted",
                `This episode may try to start the game ${String(this.parts.attemptLimit)} time(s).`
            );
        }
        const considered = this.admit(input);
        const attempt: AttemptRecord = {
            ordinal: this.attempts.length + 1,
            considered,
            steps: [],
            startedAt: new Date().toISOString(),
            started: performance.now(),
            packageManager: null,
            outcome: null
        };
        this.launching = this.runAttempt(attempt);
        try {
            return await this.launching;
        } finally {
            this.launching = null;
        }
    }

    /**
    Stop the running game; another launch may follow.
    */
    async stop(): Promise<void> {
        this.assertOpen();
        await this.stopServing();
    }

    /**
    Record the player's finding that nothing here can be started.
    */
    async conclude(input: PlaytestLaunchConclusion, ruledOut: readonly PlaytestConsideredLaunchCandidate[] = []): Promise<void> {
        this.assertOpen();
        const conclusion = playtestLaunchConclusionSchema.safeParse(input);
        const candidates = playtestConsideredLaunchCandidateSchema.array().max(MAX_RULED_OUT).safeParse(ruledOut);
        if (!conclusion.success || !candidates.success) throw new GameLaunchRefusedError("invalid-candidate", "The conclusion is invalid.");
        this.assertEvidence([...conclusion.data.evidence, ...candidates.data.flatMap((candidate) => candidate.evidence)]);
        if (this.attempts.at(-1)?.outcome?.result.status === "ready") {
            throw new GameLaunchRefusedError("invalid-candidate", "The last launch succeeded, so the game can be started.");
        }
        await this.stopServing();
        this.ruledOut.push(...candidates.data);
        this.conclusion = conclusion.data;
        this.notifyReceiptChanged();
    }

    /**
    The redacted output of one step, as untrusted text.
    */
    readLog(logId: string): string | null {
        const step = this.attempts.flatMap((attempt) => attempt.steps).find((candidate) => candidate.logId === logId);
        return step === undefined ? null : this.log(step).text;
    }

    /**
    Call `listener` each time the receipt changes: after every launch attempt
    ends and after a conclusion is recorded. Returns the unsubscribe.
    */
    onReceiptChanged(listener: () => void): () => void {
        this.receiptListeners.add(listener);
        return () => this.receiptListeners.delete(listener);
    }

    /**
    What happened so far, or null when no launch finished and nothing was
    concluded.
    */
    receipt(): PlaytestLaunchReceipt | null {
        const attempts = this.attempts.flatMap((attempt): PlaytestLaunchAttempt[] => {
            const { outcome, ordinal, considered, packageManager, startedAt } = attempt;
            if (outcome === null) return [];
            const steps = attempt.steps.map((step): PlaytestLaunchStep => ({
                kind: step.kind,
                packagePath: step.packagePath,
                script: step.script,
                outcome: stepOutcome(step.process.result),
                exitStatus: step.process.result?.exitStatus ?? null,
                durationMs: step.process.elapsedMs,
                log: this.log(step).reference
            }));
            return [{ ordinal, considered, packageManager, steps, result: outcome.result, startedAt, durationMs: outcome.durationMs }];
        });
        const result = playtestLaunchResult(attempts, this.conclusion);
        if (result === null) return null;
        const candidates = new Map(
            [...attempts.map((attempt) => attempt.considered), ...this.ruledOut].map((entry) => [JSON.stringify(entry), entry])
        );
        return playtestLaunchReceiptSchema.parse({
            schema: PLAYTEST_LAUNCH_RECEIPT_SCHEMA,
            snapshot: this.parts.snapshot.identity,
            candidates: candidates.values().toArray(),
            attemptLimit: this.parts.attemptLimit,
            listenConstraint: GAME_LISTEN_CONSTRAINT,
            attempts,
            conclusion: this.conclusion,
            result,
            startedAt: this.startedAt,
            durationMs: this.endedMs ?? Math.round(performance.now() - this.started)
        });
    }

    /**
    End the session: every process, its files and its hold on the snapshot.
    Resolves false when Runtime could not verify that; what is left is then
    removed at the next start.
    */
    close(): Promise<boolean> {
        this.closing ??= this.end();
        return this.closing;
    }
}
