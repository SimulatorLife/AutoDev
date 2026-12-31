/**
Detached executor supervisor: retains process-tree ownership after broker death.
ACP relays protocol streams; specialized CLI execution preserves native output.
*/
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
    CommandProcessTree,
    didReleaseObservedExecutor,
    observeExecutorGate,
    PROCESS_OBSERVATION_INTERVAL_MS,
    type ProcessObservationFailureCause,
    startProcessTreeObserver
} from "../mcp/command-process-tree.ts";
import { encodeExecutorLaunch, observedExecutorGate } from "../mcp/executor-gate.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import type { ExecutorLaunch } from "../shared/executor-launch.ts";
import { writeAndSyncPrivateRecord } from "../shared/private-record.ts";

/** Optional diagnostic descriptor is separate from the settlement receipt.
Old workers continue to read the unchanged settlement proof format. */
export interface ExecutorTicket {
    readonly ticketId?: string;
    readonly receipt: number;
    readonly diagnostics?: number;
}

export interface ExecutorAttribution {
    readonly workerSession: string;
    readonly taskId: string | null;
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly transport: "acp" | "opencli";
}

export type ExecutorDiagnostic =
    | {
          readonly event: "admitted";
          readonly at: string;
          readonly attribution: ExecutorAttribution;
      }
    | {
          readonly event: "supervisor_started";
          readonly at: string;
          readonly supervisorPid: number;
      }
    | {
          readonly event: "executor_spawned";
          readonly at: string;
          readonly executorPid: number;
      }
    | {
          readonly event: "process_identity";
          readonly at: string;
          readonly supervisorPid: number;
          readonly supervisorStart: string;
          readonly executorPid: number;
          readonly executorStart: string;
      }
    | {
          readonly event: "observation_warning";
          readonly at: string;
          readonly consecutiveFailures: number;
          readonly cause: ProcessObservationFailureCause;
      }
    | {
          readonly event: "observation_recovered";
          readonly at: string;
          readonly priorFailures: number;
      }
    | {
          readonly event: "settlement";
          readonly at: string;
          readonly outcome: "settled" | "failed";
          readonly reason?: string;
          readonly source?: "acp" | "opencli";
      };

export function appendExecutorDiagnostic(descriptor: number | undefined, event: ExecutorDiagnostic): void {
    if (descriptor === undefined) return;
    // Diagnostics never authorize execution or settlement.
    try {
        writeAndSyncPrivateRecord(descriptor, JSON.stringify(event) + "\n");
    } catch {
        /*
    evidence remains unavailable
    */
    }
}

export const ACP_EXECUTOR_SETTLED = "settled=1\n";
export const ACP_EXECUTOR_FAILURE_REASONS = [
    "root_not_observed",
    "observation_failed",
    "termination_failed",
    "root_exit_timeout",
    "startup_unverified",
    "receipt_write_failed"
] as const;
type ExecutorFailureReason = (typeof ACP_EXECUTOR_FAILURE_REASONS)[number];
type ExecutorCleanupReason = ExecutorFailureReason | "supervisor_exit_timeout" | "supervisor_exit_unknown";

export class ExecutorStartFailure extends Error {}

export class ExecutorCleanupFailure extends Error {
    readonly reason: ExecutorCleanupReason;

    constructor(reason: ExecutorCleanupReason) {
        super(`ACP executor cleanup could not be verified (${reason}).`);
        this.reason = reason;
    }
}

async function startedExecutor(launch: ExecutorLaunch, isOutputInherited: boolean, isInputInherited: boolean): Promise<ChildProcess> {
    if (!path.isAbsolute(launch.program)) {
        throw new ExecutorStartFailure(`ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not installed.`);
    }
    // The gate itself runs only trusted Runtime code with no provider
    // environment. Establish ownership of its PID before it can exec the
    // provider, including a provider that exits immediately on startup.
    if (typeof process.execve !== "function") {
        throw new ExecutorStartFailure("ACP requires the managed POSIX Node runtime.");
    }
    try {
        accessSync(launch.program, constants.X_OK);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new ExecutorStartFailure(
            code === "ENOENT"
                ? `ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not installed.`
                : `ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not executable.`,
            { cause: error }
        );
    }
    const gate = observedExecutorGate();
    const child: ChildProcess = spawn(gate.program, gate.args, {
        cwd: launch.cwd,
        env: gate.env,
        detached: true,
        stdio: isOutputInherited
            ? [isInputInherited ? "inherit" : "ignore", "inherit", "inherit", "pipe", "ignore", "ignore", "ignore"]
            : ["pipe", "pipe", "pipe", "pipe", "ignore", "ignore", "ignore"]
    });
    try {
        await once(child, "spawn");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new ExecutorStartFailure(
            code === "ENOENT"
                ? `ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not installed.`
                : `ACP executor '${launch.command}' for provider '${launch.routingProvider}' could not start (${code ?? "unknown error"}).`,
            { cause: error }
        );
    }
    // A running child can still fail later (a broken pipe on exit); the
    // connection observes that through its streams, so the event is only
    // kept from becoming unhandled.
    child.on("error", () => {});
    return child;
}

interface ExecutorStartOptions {
    readonly diagnostics?: number | undefined;
    readonly signal?: AbortSignal;
    readonly inheritOutput?: boolean;
    readonly inheritInput?: boolean;
}

/**
Launch the detached executor for one delegated session and return its child
process, idempotent `close`, `exited` promise, and liveness check. Startup
verifies the executable, spawns the gated Runtime, observes the process tree,
and only then releases the provider launch; any failure throws
`ExecutorStartFailure` after reaping a gate that never received the provider
launch. Once released, a child exit, stdio error, or persistent observation
failure closes the executor, and `close` rejects with `ExecutorCleanupFailure`
when process-tree settlement cannot be verified.
*/
export async function startExecutor(
    launch: ExecutorLaunch,
    { diagnostics, signal, inheritOutput = false, inheritInput = false }: ExecutorStartOptions = {}
): Promise<{
    child: ChildProcess;
    close: () => Promise<void>;
    exited: Promise<void>;
    isAlive: () => boolean;
}> {
    if (signal?.aborted) {
        throw new ExecutorStartFailure("ACP launch cancelled before spawning.");
    }
    if (!path.isAbsolute(launch.program)) {
        throw new ExecutorStartFailure(`ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not installed.`);
    }
    let payload: string;
    try {
        payload = encodeExecutorLaunch({
            program: launch.program,
            args: [...launch.programArgs, ...launch.args],
            env: launch.env
        });
    } catch (error) {
        throw new ExecutorStartFailure("ACP executor launch record was rejected.", {
            cause: error
        });
    }
    const child = await startedExecutor(launch, inheritOutput, inheritInput);
    if (!inheritOutput && (!child.stdin || !child.stdout)) {
        child.kill("SIGTERM");
        throw new Error(`ACP transport '${launch.command}' failed to open stdio pipes.`);
    }
    child.stderr?.resume();
    const tree = new CommandProcessTree(child.pid);
    if (child.pid !== undefined)
        appendExecutorDiagnostic(diagnostics, {
            event: "executor_spawned",
            at: new Date().toISOString(),
            executorPid: child.pid
        });
    let isIdentityRecorded = false;
    const recordIdentity = () => {
        const { observerStart, rootStart } = tree.observedIdentities;
        if (isIdentityRecorded || !observerStart || !rootStart || child.pid === undefined) {
            return;
        }

        isIdentityRecorded = true;
        appendExecutorDiagnostic(diagnostics, {
            event: "process_identity",
            at: new Date().toISOString(),
            supervisorPid: process.pid,
            supervisorStart: observerStart,
            executorPid: child.pid,
            executorStart: rootStart
        });
    };
    const exited = Promise.withResolvers<void>();
    let isRootExited = child.exitCode !== null || child.signalCode !== null;
    let failure: ExecutorFailureReason | undefined;
    let cleanup: Promise<void> | undefined;
    let observer: ReturnType<typeof startProcessTreeObserver> | undefined;
    const close = (): Promise<void> => {
        cleanup ??= (async () => {
            await observer?.stop();
            if (!child.stdin?.destroyed) child.stdin?.end();
            try {
                await tree.terminate();
                recordIdentity();
            } catch {
                failure ??= "termination_failed";
                if (!isRootExited) child.kill("SIGKILL");
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    exited.promise,
                    new Promise<void>((_resolve, reject) => {
                        timer = setTimeout(() => {
                            if (!isRootExited) child.kill("SIGKILL");
                            reject(new ExecutorCleanupFailure("root_exit_timeout"));
                        }, 5000);
                    })
                ]);
            } finally {
                if (timer) clearTimeout(timer);
                child.stdout?.destroy();
                child.stderr?.destroy();
            }
            if (failure) throw new ExecutorCleanupFailure(failure);
            if (!tree.hasObservedRoot) throw new ExecutorCleanupFailure("root_not_observed");
        })();
        return cleanup;
    };
    let isGateReleased = false;
    let startupStage: "process_observation" | "launch_release" = "process_observation";
    const onExit = () => {
        isRootExited = true;
        tree.markRootExited();
        exited.resolve();
        if (isGateReleased) void close().catch(() => undefined);
    };
    child.once("exit", onExit);
    child.stdio[3]?.on("error", () => {
        if (isGateReleased) void close().catch(() => undefined);
    });
    if (isRootExited) onExit();
    // Before release there is no provider process or provider descendant:
    // the only child is our gated Runtime. Transient snapshot errors here
    // are safe to retry. After release, isolated transient host snapshot
    // glitches are retried, while persistent consecutive failures and
    // termination verification failures remain fail-closed.
    try {
        await observeExecutorGate(tree, () => !signal?.aborted && !isRootExited);
        startupStage = "launch_release";
        signal?.throwIfAborted();
        recordIdentity();
        if (
            !didReleaseObservedExecutor(
                child,
                tree,
                payload,
                () => !isRootExited && !signal?.aborted && !cleanup,
                () => {
                    isGateReleased = true;
                }
            )
        )
            throw new ExecutorStartFailure("ACP launch gate cancelled before release.");
        if (!isRootExited) {
            observer = startProcessTreeObserver(tree, {
                intervalMs: PROCESS_OBSERVATION_INTERVAL_MS,
                isActive: () => !cleanup && !isRootExited,
                onSuccess: recordIdentity,
                onTransientFailure: (consecutiveFailures, cause) => {
                    if (consecutiveFailures === 1) {
                        appendExecutorDiagnostic(diagnostics, {
                            event: "observation_warning",
                            at: new Date().toISOString(),
                            consecutiveFailures,
                            cause
                        });
                    }
                },
                onRecovered: (priorFailures) => {
                    appendExecutorDiagnostic(diagnostics, {
                        event: "observation_recovered",
                        at: new Date().toISOString(),
                        priorFailures
                    });
                },
                onPersistentFailure: (consecutiveFailures, cause) => {
                    failure ??= "observation_failed";
                    appendExecutorDiagnostic(diagnostics, {
                        event: "observation_warning",
                        at: new Date().toISOString(),
                        consecutiveFailures,
                        cause
                    });
                    // No later process snapshot can reconstruct this gap. Stop further
                    // unobserved work via the same cleanup owner, preserving the failure.
                    void close().catch(() => undefined);
                }
            });
        }
    } catch (error) {
        await abortExecutorStartup(child, isGateReleased, isRootExited, close);
        throw new ExecutorStartFailure(
            inheritOutput ? `Specialized executor did not complete startup (${startupStage}).` : "ACP executor did not complete startup.",
            {
                cause: error
            }
        );
    }
    return {
        child,
        close,
        exited: exited.promise,
        isAlive: () => !isRootExited && !cleanup
    };
}

/**
Tear down a launch that did not complete. When the gate was already released the
executor is closed the ordinary way; otherwise the gated process is reaped
without it ever receiving a launch message.
*/
async function abortExecutorStartup(child: ChildProcess, isGateReleased: boolean, isRootExited: boolean, close: () => Promise<void>): Promise<void> {
    if (isGateReleased) {
        await close();
        return;
    }
    // No launch message was sent. Closing the private channel prevents
    // the gate from executing the provider. Reap the gate itself.
    child.stdio[3]?.destroy();
    if (!isRootExited) child.kill("SIGKILL");
    if (!isRootExited) {
        try {
            await once(child, "exit", { signal: AbortSignal.timeout(5000) });
        } catch {
            if (!isRootExited) throw new ExecutorCleanupFailure("root_exit_timeout");
        }
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
}

function recordSupervisorSettlement(descriptors: readonly number[], failure?: ExecutorFailureReason): ExecutorFailureReason | undefined {
    const evidence = failure ? `failed=${failure}\n` : ACP_EXECUTOR_SETTLED;
    // Each owner has an independent receipt. A journal write failure cannot
    // turn verified process-tree settlement into false evidence.
    let outcome = failure;
    for (const fd of descriptors) {
        try {
            writeAndSyncPrivateRecord(fd, evidence);
        } catch {
            outcome = "receipt_write_failed";
        }
    }
    return outcome;
}

function supervisorSettlementMessage(failure: ExecutorFailureReason | undefined, decision?: { status: number | null; notStarted: boolean }) {
    if (failure) return { type: "cleanup_failed", reason: failure };
    return decision ? { type: "decision_settled", ...decision } : undefined;
}

function supervise(): void {
    const hasReceipt = process.argv[2] === "--receipt";
    const hasManagedReceipt = process.argv[4] === "--managed-receipt";
    const diagnostics = process.argv[3] === "--diagnostics" ? 6 : undefined;
    const isSpecialized = process.argv[3] === "--specialized";
    const isDecision = process.argv[3] === "--decision";
    appendExecutorDiagnostic(diagnostics, {
        event: "supervisor_started",
        at: new Date().toISOString(),
        supervisorPid: process.pid
    });
    let isStarted = false;
    let isStopping = false;
    let specializedSignal: "SIGTERM" | "SIGINT" | "SIGHUP" | null = null;
    let isGracefulStopRequested = false;
    const startupCancellation = new AbortController();
    let executor: Awaited<ReturnType<typeof startExecutor>> | undefined;
    let settlement: Promise<void> | undefined;
    let isFinished = false;
    const finish = (failure?: ExecutorFailureReason): void => {
        if (isFinished) return;
        isFinished = true;
        failure = recordSupervisorSettlement([...(hasReceipt ? [4] : []), ...(hasManagedReceipt ? [7] : [])], failure);
        appendExecutorDiagnostic(diagnostics, {
            event: "settlement",
            at: new Date().toISOString(),
            outcome: failure ? "failed" : "settled",
            ...(failure && { reason: failure })
        });
        const specializedExitCode =
            specializedSignal === "SIGINT"
                ? 130
                : specializedSignal === "SIGHUP"
                  ? 129
                  : specializedSignal === "SIGTERM"
                    ? 143
                    : (executor?.child.exitCode ?? 1);
        process.exitCode = failure ? 2 : isSpecialized ? specializedExitCode : 0;
        const disconnect = () => {
            if (process.connected) process.disconnect?.();
            process.stdin.destroy();
        };
        // A disconnected Router still gets the durable diagnostic on its
        // original receipt inode. A live Router also receives a fixed reason.
        const outcome = supervisorSettlementMessage(
            failure,
            isDecision ? { status: executor?.child.exitCode ?? null, notStarted: !executor } : undefined
        );
        if (outcome && process.connected && process.send) {
            try {
                process.send(outcome, disconnect);
            } catch {
                disconnect();
            }
        } else disconnect();
    };
    const stop = (): void => {
        isStopping = true;
        startupCancellation.abort();
        if (!isStarted) {
            clearTimeout(startup);
            isStarted = true; // permanently close the launch gate
            finish();
        } else if (executor) {
            settlement ??= (async () => {
                try {
                    // A native CLI may flush its output on termination. Retain
                    // ownership during this bounded grace, then reap descendants.
                    // On launcher loss, keep the root alive until process-tree
                    // cleanup has observed its descendants. Signalling it first
                    // can orphan a newly detached child before the first poll.
                    if (isSpecialized && isGracefulStopRequested && specializedSignal && executor.isAlive()) {
                        executor.child.kill(specializedSignal);
                        await Promise.race([executor.exited, delay(3000, undefined, { ref: false })]);
                    }
                    await executor.close();
                    finish();
                } catch (error) {
                    finish(
                        error instanceof ExecutorCleanupFailure
                            ? (ACP_EXECUTOR_FAILURE_REASONS.find((reason) => reason === error.reason) ?? "termination_failed")
                            : "termination_failed"
                    );
                }
            })();
        }
    };
    const interrupt = (signal: "SIGTERM" | "SIGINT" | "SIGHUP", isGraceful = true): void => {
        if (isSpecialized && specializedSignal === null) {
            specializedSignal = signal;
            isGracefulStopRequested = isGraceful;
        }
        stop();
    };
    const startup = setTimeout(stop, 10_000);
    process.on("disconnect", () => interrupt("SIGTERM", false));
    process.on("error", stop);
    process.on("SIGTERM", () => interrupt("SIGTERM"));
    process.on("SIGINT", () => interrupt("SIGINT"));
    if (isSpecialized) process.on("SIGHUP", () => interrupt("SIGHUP"));
    process.stdin.on("error", stop);
    process.stdout.on("error", stop);
    if (!process.connected) {
        stop();
        return;
    }
    process.on("message", (message: { type: string; launch?: ExecutorLaunch; signal?: string }) => {
        if (message?.type === "close") {
            interrupt(message.signal === "SIGINT" || message.signal === "SIGHUP" ? message.signal : "SIGTERM");
            return;
        }
        if (isStarted || isStopping || !process.connected || message?.type !== "start" || !message.launch) return;
        isStarted = true;
        clearTimeout(startup);
        void (async () => {
            try {
                executor = await startExecutor(message.launch!, {
                    diagnostics,
                    signal: startupCancellation.signal,
                    inheritOutput: isSpecialized || isDecision,
                    inheritInput: isDecision
                });
                if (!isStopping) {
                    if (process.connected)
                        process.send?.({ type: "started" }, (error) => {
                            if (error) stop();
                        });
                    if (!isSpecialized && !isDecision) {
                        process.stdin.pipe(executor.child.stdin!);
                        executor.child.stdout!.pipe(process.stdout, { end: false });
                        executor.child.stdin!.on("error", stop);
                        executor.child.stdout!.on("error", stop);
                    }
                }
                if (isStopping) stop();
                await executor.exited;
                stop();
            } catch (error) {
                if (executor) {
                    stop();
                    await settlement;
                    return;
                }
                // A spawn rejection proves the process did not start. Other
                // failures cannot certify that its descendants settled.
                const isNotStarted = error instanceof ExecutorStartFailure;
                if (process.connected && process.send) {
                    await new Promise<void>((resolve) => {
                        process.send?.(
                            {
                                type: "startup_failed",
                                notStarted: isNotStarted,
                                message: error instanceof Error ? error.message : "ACP executor startup failed."
                            },
                            () => resolve()
                        );
                    });
                }
                finish(isNotStarted ? undefined : "startup_unverified");
            }
        })();
    });
}

if (isEntryPoint(import.meta.url)) supervise();
