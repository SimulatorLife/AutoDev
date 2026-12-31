/**
Private, detached one-command supervisor. The gateway prepares and authorizes
the command, registers this process in the recovery guard, and only then
sends the start message. Loss of the private IPC channel cancels execution.
No agent-facing transport, catalogue or alternate confinement policy.
*/
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

import { isEntryPoint } from "../shared/entry-point.ts";
import { writeAndSyncPrivateRecord } from "../shared/private-record.ts";
import {
    CommandProcessTree,
    didReleaseObservedExecutor,
    observeExecutorGate,
    PROCESS_OBSERVATION_INTERVAL_MS,
    startProcessTreeObserver
} from "./command-process-tree.ts";
import { SUPERVISED_NOT_STARTED_KEY, SUPERVISED_SETTLED_KEY } from "./command-recovery-record.ts";
import type { CommandResult } from "./commands-catalogue.ts";
import type { PreparedCommand } from "./commands-execution.ts";
import { encodeExecutorLaunch, observedExecutorGate } from "./executor-gate.ts";

const OUTPUT_LIMIT_BYTES = 256 * 1024;
const OUTPUT_HEAD_BYTES = 64 * 1024;
const OUTPUT_MARKER_RESERVE_BYTES = 96;
const OUTPUT_TAIL_BYTES = OUTPUT_LIMIT_BYTES - OUTPUT_HEAD_BYTES - OUTPUT_MARKER_RESERVE_BYTES;
// Commands that emit multi-MB validation logs (e.g. full monorepo test or lint
// suites) should complete and report their real exit status with head+tail
// truncation (fixed O(256 KiB) memory), while runaway/infinite output floods
// (e.g. `yes`) are terminated cleanly.
const RUNAWAY_OUTPUT_BYTES = 16 * 1024 * 1024;
const OUTPUT_SETTLEMENT_GRACE_MS = 3000;
const STARTUP_TIMEOUT_MS = 20_000;
const PROGRESS_EMIT_INTERVAL_MS = 2000;
const PROGRESS_TAIL_PREVIEW_BYTES = 2048;
const STALL_SILENCE_MS = 60_000;

/**
Trim trailing incomplete UTF-8 multi-byte sequence from a sliced head buffer.
*/
function trimUtf8End(buffer: Buffer): Buffer {
    let end = buffer.length;
    if (end === 0) return buffer;
    let continuation = 0;
    while (continuation < 3 && end - 1 >= continuation && (buffer[end - 1 - continuation]! & 0xc0) === 0x80) {
        continuation += 1;
    }
    const leadIndex = end - 1 - continuation;
    if (leadIndex < 0) return buffer.subarray(0, 0);
    const lead = buffer[leadIndex]!;
    let expected = 1;
    if ((lead & 0xe0) === 0xc0) expected = 2;
    else if ((lead & 0xf0) === 0xe0) expected = 3;
    else if ((lead & 0xf8) === 0xf0) expected = 4;
    if (continuation + 1 < expected) {
        end = leadIndex;
    }
    return buffer.subarray(0, end);
}

/**
Trim leading UTF-8 continuation bytes from a sliced tail buffer.
*/
function trimUtf8Start(buffer: Buffer): Buffer {
    let start = 0;
    while (start < buffer.length && start < 3 && (buffer[start]! & 0xc0) === 0x80) {
        start += 1;
    }
    return buffer.subarray(start);
}

class BoundedOutputCollector {
    private headChunks: Buffer[] = [];
    private headBytes = 0;
    private tailChunks: Buffer[] = [];
    private tailHead = 0;
    private tailBytes = 0;
    private totalBytesCount = 0;
    private lastWriteMs: number | null = null;
    private overflowed = false;
    private runawayTriggered = false;
    private readonly onRunaway: () => void;

    constructor(onRunaway: () => void) {
        this.onRunaway = onRunaway;
    }

    private pushTail(chunk: Buffer): void {
        if (chunk.length >= OUTPUT_TAIL_BYTES) {
            this.tailChunks = [Buffer.from(chunk.subarray(chunk.length - OUTPUT_TAIL_BYTES))];
            this.tailHead = 0;
            this.tailBytes = OUTPUT_TAIL_BYTES;
            return;
        }
        this.tailChunks.push(chunk);
        this.tailBytes += chunk.length;
        while (this.tailBytes > OUTPUT_TAIL_BYTES && this.tailHead < this.tailChunks.length) {
            const excess = this.tailBytes - OUTPUT_TAIL_BYTES;
            const first = this.tailChunks[this.tailHead]!;
            if (first.length <= excess) {
                this.tailHead += 1;
                this.tailBytes -= first.length;
            } else {
                this.tailChunks[this.tailHead] = first.subarray(excess);
                this.tailBytes -= excess;
            }
        }
        if (this.tailHead < 64 || this.tailHead * 2 < this.tailChunks.length) return;
        this.tailChunks = this.tailChunks.slice(this.tailHead);
        this.tailHead = 0;
    }

    get truncated(): boolean {
        return this.overflowed;
    }

    get totalBytes(): number {
        return this.totalBytesCount;
    }

    get lastWriteAt(): number | null {
        return this.lastWriteMs;
    }

    tailPreview(maxBytes = PROGRESS_TAIL_PREVIEW_BYTES): string {
        const source = this.overflowed ? (this.tailHead === 0 ? this.tailChunks : this.tailChunks.slice(this.tailHead)) : this.headChunks;
        const sourceBytes = this.overflowed ? this.tailBytes : this.headBytes;
        if (sourceBytes === 0) return "";
        const combined = Buffer.concat(source, sourceBytes);
        const slice = combined.length > maxBytes ? trimUtf8Start(combined.subarray(combined.length - maxBytes)) : combined;
        return slice.toString("utf8");
    }

    append(raw: Buffer | string): void {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
        if (chunk.length === 0) return;
        this.totalBytesCount += chunk.length;
        this.lastWriteMs = Date.now();
        if (this.totalBytesCount > RUNAWAY_OUTPUT_BYTES && !this.runawayTriggered) {
            this.runawayTriggered = true;
            this.overflowed = true;
            this.onRunaway();
        }
        if (!this.overflowed && this.totalBytesCount <= OUTPUT_LIMIT_BYTES) {
            this.headChunks.push(chunk);
            this.headBytes += chunk.length;
            return;
        }
        if (!this.overflowed) {
            this.overflowed = true;
            const combined = Buffer.concat([...this.headChunks, chunk]);
            const head = combined.subarray(0, OUTPUT_HEAD_BYTES);
            this.headChunks = [Buffer.from(head)];
            this.headBytes = head.length;
            const remainder = combined.subarray(OUTPUT_HEAD_BYTES);
            this.pushTail(remainder);
            return;
        }
        this.pushTail(chunk);
    }

    toString(): string {
        if (!this.overflowed) {
            return Buffer.concat(this.headChunks, this.headBytes).toString("utf8");
        }
        const headBuffer = trimUtf8End(Buffer.concat(this.headChunks, this.headBytes));
        const tailBuffer = trimUtf8Start(Buffer.concat(this.tailChunks, this.tailBytes));
        const omitted = Math.max(0, this.totalBytesCount - headBuffer.length - tailBuffer.length);
        const marker = `\n...[output truncated: ${omitted} bytes omitted; preserving head and tail]...\n`;
        return `${headBuffer.toString("utf8")}${marker}${tailBuffer.toString("utf8")}`.slice(0, OUTPUT_LIMIT_BYTES);
    }
}

export interface SupervisedCommandStart {
    readonly type: "start";
    readonly commandId: string;
    readonly prepared: PreparedCommand;
    readonly timeoutMs: number;
    readonly recovery: boolean;
}

export interface SupervisedCommandProgress {
    readonly type: "progress";
    readonly elapsedMs: number;
    readonly stdoutBytes: number;
    readonly stderrBytes: number;
    readonly lastActivityAt: string;
    readonly latestOutput: string;
    readonly rootPid: number | null;
    readonly descendantCount: number;
    readonly possiblyStalled: boolean;
}

export interface SupervisedCommandResult {
    readonly type: "result";
    readonly result: CommandResult;
    readonly cleanupVerified: boolean;
}

const LAUNCHER_FAILURE_PATTERN = /(?:Operation not permitted|Permission denied|No such file or directory|cannot execute binary file|not found)\b/u;

/**
The exit statuses a POSIX shell reserves for a program it could not launch:
126 when the file was found but could not be executed, 127 when it was not
found.
*/
const SHELL_LAUNCH_FAILURE_EXIT_CODES: ReadonlySet<number> = new Set([126, 127]);
// A shell running a script prefixes its diagnostics with the script line.
const SHELL_SCRIPT_LINE_PREFIX = /^line \d+: /u;

/**
Whether a shell-reported refusal is about launching a program.

The shell names the path it was refused, and the same message shape reports
both a program it could not run and a redirection the sandbox denied. A
launch failure either carries the shell's launch status, or names a path
that is an executable file: macOS `sh` reports an `exec` the sandbox refused
with status 1. A refused redirection names a data path, and is the started
command's own failure.
*/
function isShellLaunchFailure(prepared: PreparedCommand, exitCode: number, message: string): boolean {
    if (SHELL_LAUNCH_FAILURE_EXIT_CODES.has(exitCode)) return true;
    const lineEnd = message.indexOf("\n");
    const line = lineEnd === -1 ? message : message.slice(0, lineEnd);
    const separator = line.lastIndexOf(": ");
    if (separator <= 0) return false;
    const subject = line.slice(0, separator).replace(SHELL_SCRIPT_LINE_PREFIX, "");
    try {
        const target = path.resolve(prepared.cwd, subject);
        if (!statSync(target).isFile()) return false;
        accessSync(target, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function isSandboxOrLauncherStartupFailure(prepared: PreparedCommand, exitCode: number | null, stdoutBytes: number, rawStderr: string): boolean {
    if (exitCode === null || exitCode === 0 || stdoutBytes > 0) return false;
    const trimmed = rawStderr.trimStart();
    if (!trimmed) return false;
    if (trimmed.startsWith("sandbox-exec:")) return true;
    const targetExecutable = prepared.args[0] === "-p" ? prepared.args[2] : undefined;
    if (!targetExecutable || !trimmed.startsWith(`${targetExecutable}:`) || !LAUNCHER_FAILURE_PATTERN.test(trimmed)) return false;
    return isShellLaunchFailure(prepared, exitCode, trimmed.slice(targetExecutable.length + 1).trimStart());
}

function appendDiagnosticNotice(existing: string, notice: string): string {
    const trimmed = existing.trimEnd();
    if (!trimmed) return notice.slice(0, OUTPUT_LIMIT_BYTES);
    const combined = `${trimmed}\n[${notice}]`;
    return combined.length <= OUTPUT_LIMIT_BYTES ? combined : `${combined.slice(0, OUTPUT_LIMIT_BYTES - notice.length - 4)}\n[${notice}]`;
}

/**
The status a supervised command reports, given how its cleanup and launch
ended.
*/
function commandResultStatus(input: {
    readonly isCleanupFailed: boolean;
    readonly termination: "cancelled" | "timed_out" | "output_limit" | null;
    readonly isLaunchFailed: boolean;
    readonly isLaunchReleased: boolean;
    readonly isSandboxStartupFailure: boolean;
    readonly exitCode: number | null;
}): CommandResult["status"] {
    if (input.isCleanupFailed) return "infrastructure_error";
    if (input.termination === "output_limit") return "output_limit";
    if (input.termination === "timed_out") return "timed_out";
    if (input.termination === "cancelled") return "cancelled";
    if (input.isLaunchFailed || !input.isLaunchReleased || input.isSandboxStartupFailure) return "startup_failure";
    if (input.exitCode === 0) return "succeeded";
    if (input.exitCode === null) return "infrastructure_error";
    return "failed";
}

/**
The stderr a supervised command reports, with the notice that explains why
its output could not be trusted.
*/
function commandStderrNotice(
    rawStderr: string,
    input: {
        readonly isCleanupFailed: boolean;
        readonly termination: "cancelled" | "timed_out" | "output_limit" | null;
        readonly isLaunchFailed: boolean;
        readonly isLaunchReleased: boolean;
        readonly isSandboxStartupFailure: boolean;
    }
): string {
    if (input.isCleanupFailed) return appendDiagnosticNotice(rawStderr, "Command descendant cleanup could not be verified.");
    if (input.isLaunchFailed || (!input.isLaunchReleased && input.termination === null)) {
        return appendDiagnosticNotice(rawStderr, "Command launch gate could not establish executor ownership.");
    }
    if (input.isSandboxStartupFailure) {
        return appendDiagnosticNotice(rawStderr, "Command executable or sandbox failed to start; check toolchain roots and sandbox confinement.");
    }
    return rawStderr;
}

async function executePreparedCommand(
    commandId: string,
    prepared: PreparedCommand,
    timeoutMs: number,
    signal: AbortSignal,
    onCleanupUncertain: () => void,
    onProgress?: (progress: SupervisedCommandProgress) => void
): Promise<CommandResult> {
    const started = performance.now();
    const startedEpochMs = Date.now();
    const payload = encodeExecutorLaunch({
        program: prepared.executable,
        args: prepared.args,
        env: prepared.env
    });
    const gate = observedExecutorGate();
    const child = spawn(gate.program, gate.args, {
        cwd: prepared.cwd,
        env: gate.env,
        shell: false,
        detached: true,
        // FD 3 is a one-shot private launch channel, not supervisor IPC.
        // FD 4, the original recovery inode, is never inherited.
        stdio: ["ignore", "pipe", "pipe", "pipe", "ignore"]
    });
    const tree = new CommandProcessTree(child.pid);
    let termination: "cancelled" | "timed_out" | "output_limit" | null = null;
    let isCleanupFailed = false;
    let isRootExited = false;
    let isLaunchReleased = false;
    let isLaunchFailed = false;
    let cleanup: Promise<void> | undefined;
    let observer: ReturnType<typeof startProcessTreeObserver> | undefined;
    let settlementTimer: ReturnType<typeof setTimeout> | undefined;
    const unsettled = Promise.withResolvers<undefined>();
    const completed = Promise.withResolvers<{ exitCode: number | null }>();
    child.on("error", () => {
        isLaunchFailed = true;
    });
    child.once("close", (code) => completed.resolve({ exitCode: code }));
    // Broken launch-channel writes must settle through the same cleanup path.
    child.stdio[3]?.on("error", () => {
        isLaunchFailed = true;
        void terminate();
    });
    const killUnsettledRoot = (): void => {
        if (isRootExited || child.pid === undefined) return;
        try {
            child.kill("SIGKILL");
        } catch {
            // The caller retains its lease if cleanup remains uncertain.
        }
    };
    const terminate = (): Promise<void> => {
        // Before release only trusted gate code could have run. Close its
        // channel and reap the direct child even if its first snapshot failed.
        if (!isLaunchReleased) {
            child.stdio[3]?.destroy();
            killUnsettledRoot();
        }
        cleanup ??= (async () => {
            try {
                await (observer ? observer.stop() : Promise.resolve());
                if (isLaunchReleased) await tree.terminate();
            } catch {
                isCleanupFailed = true;
                // A failed host process inspection must not leave the root running.
                killUnsettledRoot();
            }
            settlementTimer = setTimeout(() => {
                isCleanupFailed = true;
                // Stop waiting on descriptors whose writers may have escaped
                // observation. Do not claim successful cleanup or release the lease.
                unsettled.resolve(undefined);
                killUnsettledRoot();
                child.stdout?.destroy();
                child.stderr?.destroy();
            }, OUTPUT_SETTLEMENT_GRACE_MS);
        })();
        return cleanup;
    };
    const requestTermination = (reason: "cancelled" | "timed_out" | "output_limit"): void => {
        if (termination !== null || isRootExited) return;
        termination = reason;
        void terminate();
    };
    const stdoutCollector = new BoundedOutputCollector(() => requestTermination("output_limit"));
    const stderrCollector = new BoundedOutputCollector(() => requestTermination("output_limit"));
    const emitProgress = (): void => {
        if (!onProgress || isRootExited || cleanup) return;
        const lastWrite = Math.max(stdoutCollector.lastWriteAt ?? 0, stderrCollector.lastWriteAt ?? 0);
        const lastActivityMs = lastWrite > 0 ? lastWrite : startedEpochMs;
        const stdoutTail = stdoutCollector.tailPreview(PROGRESS_TAIL_PREVIEW_BYTES);
        const stderrTail = stderrCollector.tailPreview(PROGRESS_TAIL_PREVIEW_BYTES);
        const latestOutput =
            stdoutTail && stderrTail ? `${stdoutTail}\n--- stderr ---\n${stderrTail}`.slice(-PROGRESS_TAIL_PREVIEW_BYTES) : stderrTail || stdoutTail;
        const diagnostics = tree.liveDiagnostics();
        onProgress({
            type: "progress",
            elapsedMs: Math.round(performance.now() - started),
            stdoutBytes: stdoutCollector.totalBytes,
            stderrBytes: stderrCollector.totalBytes,
            lastActivityAt: new Date(lastActivityMs).toISOString(),
            latestOutput,
            rootPid: diagnostics.rootPid,
            descendantCount: diagnostics.descendantCount,
            possiblyStalled: Date.now() - lastActivityMs >= STALL_SILENCE_MS
        });
    };
    const progressTimer = onProgress ? setInterval(emitProgress, PROGRESS_EMIT_INTERVAL_MS) : undefined;
    progressTimer?.unref();
    child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutCollector.append(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrCollector.append(chunk);
    });
    // The exit event precedes stream settlement. Reap known descendants
    // immediately, including those holding the command's output pipes open.
    child.once("exit", () => {
        isRootExited = true;
        tree.markRootExited();
        void terminate();
    });
    const deadline = setTimeout(() => {
        requestTermination("timed_out");
    }, timeoutMs);
    const onAbort = (): void => {
        requestTermination("cancelled");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    let result: { exitCode: number | null } | undefined;
    try {
        if (!cleanup && child.pid !== undefined) {
            try {
                await observeExecutorGate(tree, () => !cleanup && !signal.aborted && !isRootExited);
                didReleaseObservedExecutor(
                    child,
                    tree,
                    payload,
                    () => !cleanup && !signal.aborted && !isRootExited,
                    () => {
                        isLaunchReleased = true;
                    }
                );
            } catch {
                isLaunchFailed = true;
            }
            if (!isLaunchReleased || isLaunchFailed) {
                void terminate();
            } else if (!cleanup && !isRootExited) {
                observer = startProcessTreeObserver(tree, {
                    intervalMs: PROCESS_OBSERVATION_INTERVAL_MS,
                    isActive: () => !cleanup && isLaunchReleased && !isRootExited && child.pid !== undefined,
                    onPersistentFailure: () => {
                        isCleanupFailed = true;
                        void terminate();
                    }
                });
            }
        }
        result = await Promise.race([completed.promise, unsettled.promise]);
    } finally {
        clearTimeout(deadline);
        clearInterval(progressTimer);
        await observer?.stop();
        signal.removeEventListener("abort", onAbort);
        // The exit listener, not promise settlement, proves root exit.
        await terminate();
        clearTimeout(settlementTimer);
        if (!isRootExited && child.pid !== undefined) isCleanupFailed = true;
        if (isCleanupFailed) onCleanupUncertain?.();
    }
    if (!result) {
        return {
            commandId,
            status: "infrastructure_error",
            exitCode: child.exitCode,
            durationMs: Math.round(performance.now() - started),
            stdout: stdoutCollector.toString().slice(0, OUTPUT_LIMIT_BYTES),
            stderr: appendDiagnosticNotice(
                stderrCollector.toString(),
                "Command output did not settle after process cleanup; workspace lease retained."
            ),
            outputTruncated: true
        };
    }
    const rawStderr = stderrCollector.toString();
    const isSandboxStartupFailure =
        !isCleanupFailed &&
        termination === null &&
        !isLaunchFailed &&
        isLaunchReleased &&
        isSandboxOrLauncherStartupFailure(prepared, result.exitCode, stdoutCollector.totalBytes, rawStderr);
    const status = commandResultStatus({
        exitCode: result.exitCode,
        isCleanupFailed,
        isLaunchFailed,
        isLaunchReleased,
        isSandboxStartupFailure,
        termination
    });
    const outputTruncated = stdoutCollector.truncated || stderrCollector.truncated;
    return {
        commandId,
        status,
        exitCode: isSandboxStartupFailure ? null : (result.exitCode ?? null),
        durationMs: Math.round(performance.now() - started),
        stdout: stdoutCollector.toString().slice(0, OUTPUT_LIMIT_BYTES),
        stderr: commandStderrNotice(rawStderr, {
            isCleanupFailed,
            isLaunchFailed,
            isLaunchReleased,
            isSandboxStartupFailure,
            termination
        }).slice(0, OUTPUT_LIMIT_BYTES),
        outputTruncated
    };
}

function supervise(): void {
    const isRecovery = process.argv[2] === "--recovery";
    const recordNoStart = (): void => {
        if (!isRecovery) return;
        try {
            writeAndSyncPrivateRecord(4, `${SUPERVISED_NOT_STARTED_KEY}=1\n`);
        } catch {
            process.exitCode = 2;
        }
    };
    if (!process.send || !process.connected) {
        // The broker can disappear before Node initializes this supervisor.
        // Without an IPC channel no prepared command could have started.
        recordNoStart();
        process.exitCode = 2;
        return;
    }
    const controller = new AbortController();
    const cleanupSignals = (): void => {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
    };
    const closeChannel = (): void => {
        cleanupSignals();
        if (process.connected && typeof process.disconnect === "function") {
            process.disconnect();
        }
    };
    let isStarted = false;
    let isRecordedNoStart = false;
    const disconnect = (): void => {
        controller.abort();
        if (isStarted) {
            return;
        }

        clearTimeout(startup);
        cleanupSignals();
        // The start gate is closed permanently. Persist proof even when
        // the broker died between PID registration and sending start.
        if (isRecordedNoStart) {
            return;
        }

        isRecordedNoStart = true;
        recordNoStart();
    };
    const stop = (): void => {
        controller.abort();
        if (!isStarted) closeChannel();
    };
    const startup = setTimeout(stop, STARTUP_TIMEOUT_MS);
    process.once("disconnect", disconnect);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    process.on("message", (message: SupervisedCommandStart | { type: "cancel" }) => {
        if (message?.type === "cancel") {
            stop();
            return;
        }
        if (isStarted || !process.connected || controller.signal.aborted || message?.type !== "start") return;
        isStarted = true;
        clearTimeout(startup);
        void (async () => {
            let isCleanupVerified = true;
            let result: CommandResult;
            try {
                // Only the broker's fixed sandbox launcher is ever executed here.
                if (message.recovery !== isRecovery || message.prepared.executable !== "/usr/bin/sandbox-exec")
                    throw new Error("Invalid prepared command.");
                result = await executePreparedCommand(
                    message.commandId,
                    message.prepared,
                    message.timeoutMs,
                    controller.signal,
                    () => {
                        isCleanupVerified = false;
                    },
                    (progress) => {
                        if (!process.connected || !process.send) return;
                        try {
                            process.send(progress, () => {});
                        } catch {
                            // Progress reporting is best effort.
                        }
                    }
                );
            } catch {
                isCleanupVerified = false;
                result = {
                    commandId: message.commandId,
                    status: "infrastructure_error",
                    exitCode: null,
                    durationMs: 0,
                    stdout: "",
                    stderr: "Independent command supervision failed.",
                    outputTruncated: false
                };
            }
            // The inherited descriptor refers to the original recovery inode.
            // Never open a path or unlink a guard from the supervisor. The parent
            // still owns normal admission and final release; after a crash the
            // next generation may reclaim only with both PIDs gone and this proof.
            if (isCleanupVerified && message.recovery) {
                try {
                    writeAndSyncPrivateRecord(4, `${SUPERVISED_SETTLED_KEY}=1\n`);
                } catch {
                    isCleanupVerified = false;
                    result = {
                        ...result,
                        status: "infrastructure_error",
                        stderr: "Independent command settlement could not be recorded."
                    };
                }
            }
            if (process.connected && process.send) {
                const reply: SupervisedCommandResult = {
                    type: "result",
                    result,
                    cleanupVerified: isCleanupVerified
                };
                await new Promise<void>((resolve) => {
                    try {
                        process.send!(reply, () => resolve());
                    } catch {
                        resolve();
                    }
                });
            }
            closeChannel();
        })().catch(() => {
            process.exitCode = 2;
            closeChannel();
        });
    });
}

if (isEntryPoint(import.meta.url)) supervise();
