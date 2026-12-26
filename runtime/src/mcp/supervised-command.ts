/**
Run one prepared, confined command under its own detached supervisor and
report what that supervisor observed.

The supervisor outlives a crashed caller just long enough to end the
command: losing the private IPC channel cancels it. Commands and the
Playtesting game sandbox both start their processes here.
*/
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { SupervisedCommandProgress, SupervisedCommandStart } from "./command-supervisor.ts";
import { type CommandResult, commandResultSchema } from "./commands-catalogue.ts";
import type { PreparedCommand } from "./commands-execution.ts";

/**
Upper bound for detached supervisor startup and cleanup response.
*/
const SUPERVISOR_GRACE_MS = 30_000;

export interface SupervisedCommandRequest {
    readonly commandId: string;
    readonly prepared: PreparedCommand;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    /**
  When the caller's own measurement of this command began (`performance.now()`).
  */
    readonly started: number;
    /**
  Receives the supervisor PID before the command can start.
  */
    readonly onStarted?: ((pid: number) => void) | undefined;
    readonly recoveryDescriptor?: number | undefined;
    readonly onProgress?: ((progress: SupervisedCommandProgress) => void) | undefined;
}

export interface SupervisedCommandSettlement {
    readonly result: CommandResult;
    /**
  False when a process of the command may still be running.
  */
    readonly isCleanupVerified: boolean;
}

export function runSupervisedCommand(request: SupervisedCommandRequest): Promise<SupervisedCommandSettlement> {
    const { commandId, prepared, timeoutMs, signal, started, onStarted, recoveryDescriptor, onProgress } = request;
    // The supervisor has a separate session and only private IPC; no agent
    // credentials, Node preload options, or workspace-controlled entrypoint.
    // Its command cannot inherit the recovery descriptor or IPC channel.
    const supervisor = fork(
        fileURLToPath(new URL("command-supervisor.ts", import.meta.url)),
        recoveryDescriptor === undefined ? [] : ["--recovery"],
        {
            detached: true,
            execArgv: [],
            cwd: path.dirname(fileURLToPath(import.meta.url)),
            env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
            stdio: ["ignore", "ignore", "pipe", "ipc", recoveryDescriptor ?? "ignore"]
        }
    );
    let supervisorStderr = "";
    supervisor.stderr?.on("data", (chunk: Buffer | string) => {
        if (supervisorStderr.length >= 1024) return;
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        supervisorStderr = (supervisorStderr + text).slice(0, 1024);
    });
    return new Promise<SupervisedCommandSettlement>((resolve) => {
        let isFinished = false;
        let isStartedCommand = false;
        let isRecordingFailed = false;
        let reply: { result: CommandResult; cleanupVerified: boolean } | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const failure = (stderr: string): CommandResult => ({
            commandId,
            status: "infrastructure_error",
            exitCode: null,
            durationMs: Math.round(performance.now() - started),
            stdout: "",
            stderr,
            outputTruncated: false
        });
        const finish = (result: CommandResult, isVerified: boolean): void => {
            if (isFinished) return;
            isFinished = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            resolve({ result, isCleanupVerified: isVerified });
        };
        const disconnect = (): void => {
            if (supervisor.connected) {
                try {
                    supervisor.disconnect();
                } catch {
                    /*
          exit handler settles
          */
                }
            }
        };
        const arm = (milliseconds: number): void => {
            if (isFinished) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                disconnect();
                // Never kill a supervisor that may still be settling descendants.
                supervisor.unref();
                finish(failure("Independent command supervision did not settle."), !isStartedCommand);
            }, milliseconds);
        };
        const cancel = (): void => {
            // A live broker needs the supervisor's actual cancellation result.
            // Disconnect only if delivery fails (or no command was submitted).
            if (isStartedCommand && supervisor.connected) {
                try {
                    supervisor.send({ type: "cancel" }, (error) => {
                        if (error) disconnect();
                    });
                } catch {
                    disconnect();
                }
            } else {
                disconnect();
            }
            arm(SUPERVISOR_GRACE_MS);
        };
        supervisor.on("error", () => {
            disconnect();
            if (isStartedCommand) {
                arm(SUPERVISOR_GRACE_MS);
            } else {
                finish(failure("Independent command supervisor failed to start."), true);
            }
        });
        supervisor.on("message", (message: unknown) => {
            if (typeof message !== "object" || message === null || !("type" in message)) return;
            if (onProgress && message.type === "progress") {
                const candidate = message as Partial<SupervisedCommandProgress>;
                if (
                    typeof candidate.elapsedMs === "number" &&
                    typeof candidate.stdoutBytes === "number" &&
                    typeof candidate.stderrBytes === "number" &&
                    typeof candidate.lastActivityAt === "string" &&
                    typeof candidate.latestOutput === "string"
                ) {
                    try {
                        onProgress(candidate as SupervisedCommandProgress);
                    } catch {
                        // Progress reporting must never affect command lifecycle.
                    }
                }
                return;
            }
            if (
                reply ||
                message.type !== "result" ||
                !("result" in message) ||
                !("cleanupVerified" in message) ||
                typeof message.cleanupVerified !== "boolean"
            )
                return;
            const parsed = commandResultSchema.safeParse(message.result);
            if (parsed.success && parsed.data.commandId === commandId)
                reply = {
                    result: parsed.data,
                    cleanupVerified: message.cleanupVerified
                };
        });
        supervisor.once("exit", (code, exitSignal) => {
            const detail = supervisorStderr.trim().replaceAll(/\s+/gu, " ").slice(0, 240);
            const exitDetail = ` (code=${code ?? "null"}, signal=${exitSignal ?? "null"}${detail ? `: ${detail}` : ""})`;
            if (code === 0 && reply) {
                finish(reply.result, reply.cleanupVerified);
            } else if (isStartedCommand) {
                finish(failure(`Independent command supervisor exited without verified settlement${exitDetail}.`), false);
            } else {
                finish(
                    isRecordingFailed
                        ? failure("Command supervisor could not be recorded in the workspace lease.")
                        : signal.aborted
                          ? { ...failure(""), status: "cancelled" }
                          : failure(`Independent command supervisor failed before launch${exitDetail}.`),
                    true
                );
            }
        });
        signal.addEventListener("abort", cancel, { once: true });
        arm(timeoutMs + SUPERVISOR_GRACE_MS);
        try {
            if (supervisor.pid === undefined) return;
            // No start message can be sent until the recovery record is durable.
            onStarted?.(supervisor.pid);
        } catch {
            isRecordingFailed = true;
            disconnect();
            arm(SUPERVISOR_GRACE_MS);
            return;
        }
        if (signal.aborted) {
            cancel();
            return;
        }
        const message: SupervisedCommandStart = {
            type: "start",
            commandId,
            prepared,
            timeoutMs,
            recovery: recoveryDescriptor !== undefined
        };
        isStartedCommand = true;
        try {
            supervisor.send(message, (error) => {
                if (!error) {
                    return;
                }

                disconnect();
                arm(SUPERVISOR_GRACE_MS);
            });
        } catch {
            disconnect();
            arm(SUPERVISOR_GRACE_MS);
        }
    });
}
