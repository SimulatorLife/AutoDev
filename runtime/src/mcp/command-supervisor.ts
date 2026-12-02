/**
Private, detached one-command supervisor. The gateway prepares and authorizes
the command, registers this process in the recovery guard, and only then
sends the start message. Loss of the private IPC channel cancels execution.
No agent-facing transport, catalogue or alternate confinement policy.
*/
import { execa } from "execa";

import { isEntryPoint } from "../shared/entry-point.ts";
import { CommandProcessTree } from "./command-process-tree.ts";
import {
  recordLeaseTransition,
  SUPERVISED_NOT_STARTED_KEY,
  SUPERVISED_SETTLED_KEY
} from "./command-recovery-record.ts";
import type { CommandResult } from "./commands-catalogue.ts";
import type { PreparedCommand } from "./commands-execution.ts";

const OUTPUT_LIMIT_BYTES = 256 * 1024;
const OUTPUT_HEAD_BYTES = 64 * 1024;
const OUTPUT_TRUNCATION_MARKER = "\n...[output truncated; preserving head and tail]...\n";
const OUTPUT_TAIL_BYTES =
  OUTPUT_LIMIT_BYTES - OUTPUT_HEAD_BYTES - Buffer.byteLength(OUTPUT_TRUNCATION_MARKER, "utf8");
// Commands that emit bounded multi-hundred-KB validation logs (e.g. full test
// or lint suites) should complete and report their real exit status with head+tail
// truncation, while runaway/infinite output floods (e.g. `yes`) are terminated.
const RUNAWAY_OUTPUT_BYTES = 4 * 1024 * 1024;
const PROCESS_OBSERVATION_INTERVAL_MS = 250;
const OUTPUT_SETTLEMENT_GRACE_MS = 1000;
const STARTUP_TIMEOUT_MS = 10_000;

class BoundedOutputCollector {
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;
  private overflowed = false;
  private runawayTriggered = false;
  private readonly onRunaway: () => void;

  constructor(onRunaway: () => void) {
    this.onRunaway = onRunaway;
  }

  get truncated(): boolean {
    return this.overflowed;
  }

  append(raw: Buffer | string): void {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.totalBytes > RUNAWAY_OUTPUT_BYTES && !this.runawayTriggered) {
      this.runawayTriggered = true;
      this.overflowed = true;
      this.onRunaway();
    }
    if (!this.overflowed && this.totalBytes <= OUTPUT_LIMIT_BYTES) {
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

  private pushTail(chunk: Buffer): void {
    if (chunk.length >= OUTPUT_TAIL_BYTES) {
      this.tailChunks = [Buffer.from(chunk.subarray(chunk.length - OUTPUT_TAIL_BYTES))];
      this.tailBytes = OUTPUT_TAIL_BYTES;
      return;
    }
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > OUTPUT_TAIL_BYTES && this.tailChunks.length > 0) {
      const excess = this.tailBytes - OUTPUT_TAIL_BYTES;
      const first = this.tailChunks[0]!;
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  toString(): string {
    if (!this.overflowed) {
      return Buffer.concat(this.headChunks, this.headBytes).toString("utf8");
    }
    const head = Buffer.concat(this.headChunks, this.headBytes).toString("utf8");
    const tail = Buffer.concat(this.tailChunks, this.tailBytes).toString("utf8");
    return `${head}${OUTPUT_TRUNCATION_MARKER}${tail}`.slice(0, OUTPUT_LIMIT_BYTES);
  }
}

export interface SupervisedCommandStart {
  readonly type: "start";
  readonly commandId: string;
  readonly prepared: PreparedCommand;
  readonly timeoutMs: number;
  readonly recovery: boolean;
}

export interface SupervisedCommandResult {
  readonly type: "result";
  readonly result: CommandResult;
  readonly cleanupVerified: boolean;
}

async function executePreparedCommand(
  commandId: string,
  prepared: PreparedCommand,
  timeoutMs: number,
  signal: AbortSignal,
  onCleanupUncertain: () => void
): Promise<CommandResult> {
  const started = performance.now();
  const child = execa(prepared.executable, prepared.args, {
    cwd: prepared.cwd,
    env: prepared.env,
    extendEnv: false,
    shell: false,
    // Explicitly replace both private supervisor descriptors. Never let
    // the confined command inherit IPC or the recovery inode.
    stdio: ["ignore", "pipe", "pipe", "ignore", "ignore"],
    buffer: false,
    reject: false,
    killDescendants: true
  });
  const tree = new CommandProcessTree(child.pid);
  let termination: "cancelled" | "timed_out" | "output_limit" | null = null;
  let isCleanupFailed = false;
  let isRootExited = false;
  let isObserving = false;
  let cleanup: Promise<void> | undefined;
  let settlementTimer: ReturnType<typeof setTimeout> | undefined;
  const unsettled = Promise.withResolvers<undefined>();
  const killUnsettledRoot = (): void => {
    if (isRootExited || child.pid === undefined) return;
    try {
      child.nodeChildProcess.kill("SIGKILL");
    } catch {
      // The caller retains its lease if cleanup remains uncertain.
    }
  };
  const terminate = (): Promise<void> => {
    cleanup ??= tree
      .terminate()
      .catch(() => {
        isCleanupFailed = true;
        // A failed host process inspection must not leave the root running.
        killUnsettledRoot();
      })
      .then(() => {
        settlementTimer = setTimeout(() => {
          isCleanupFailed = true;
          // Stop waiting on descriptors whose writers may have escaped
          // observation. Do not claim successful cleanup or release the lease.
          unsettled.resolve(undefined);
          killUnsettledRoot();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, OUTPUT_SETTLEMENT_GRACE_MS);
      });
    return cleanup;
  };
  const requestTermination = (reason: "cancelled" | "timed_out" | "output_limit"): void => {
    if (termination !== null || isRootExited) return;
    termination = reason;
    void terminate();
  };
  const stdoutCollector = new BoundedOutputCollector(() =>
    requestTermination("output_limit")
  );
  const stderrCollector = new BoundedOutputCollector(() =>
    requestTermination("output_limit")
  );
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdoutCollector.append(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrCollector.append(chunk);
  });
  const observe = (): void => {
    if (cleanup || isObserving || child.pid === undefined) return;
    isObserving = true;
    void tree
      .observe()
      .catch(() => {
        isCleanupFailed = true;
        void terminate();
      })
      .finally(() => {
        isObserving = false;
      });
  };
  // The exit event precedes stream settlement. Reap known descendants
  // immediately, including those holding the command's output pipes open.
  child.nodeChildProcess.once("exit", () => {
    isRootExited = true;
    tree.markRootExited();
    void terminate();
  });
  observe();
  const deadline = setTimeout(() => {
    requestTermination("timed_out");
  }, timeoutMs);
  const onAbort = (): void => {
    requestTermination("cancelled");
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const observations = setInterval(observe, PROCESS_OBSERVATION_INTERVAL_MS);
  observations.unref();
  let result: Awaited<typeof child> | undefined;
  try {
    result = await Promise.race([child, unsettled.promise]);
  } finally {
    clearTimeout(deadline);
    clearInterval(observations);
    signal.removeEventListener("abort", onAbort);
    // The exit listener, not promise settlement, proves root exit.
    await terminate();
    clearTimeout(settlementTimer);
    if (child.pid !== undefined && !isRootExited) isCleanupFailed = true;
    if (isCleanupFailed) onCleanupUncertain?.();
  }
  if (!result) {
    return {
      commandId,
      status: "infrastructure_error",
      exitCode: child.nodeChildProcess.exitCode,
      durationMs: Math.round(performance.now() - started),
      stdout: "",
      stderr: "Command output did not settle after process cleanup; workspace lease retained.",
      outputTruncated: true
    };
  }
  const status: CommandResult["status"] = isCleanupFailed
    ? "infrastructure_error"
    : termination === "output_limit"
      ? "output_limit"
      : termination === "timed_out"
        ? "timed_out"
        : termination === "cancelled"
          ? "cancelled"
          : result.exitCode === 0 && !result.failed
            ? "succeeded"
            : result.exitCode === undefined
              ? "infrastructure_error"
              : "failed";
  const outputTruncated = stdoutCollector.truncated || stderrCollector.truncated;
  return {
    commandId,
    status,
    exitCode: result.exitCode ?? null,
    durationMs: Math.round(performance.now() - started),
    stdout: stdoutCollector.toString().slice(0, OUTPUT_LIMIT_BYTES),
    stderr: (
      isCleanupFailed
        ? "Command descendant cleanup could not be verified."
        : stderrCollector.toString()
    ).slice(0, OUTPUT_LIMIT_BYTES),
    outputTruncated
  };
}

function supervise(): void {
  const isRecovery = process.argv[2] === "--recovery";
  const recordNoStart = (): void => {
    if (!isRecovery) return;
    try {
      recordLeaseTransition(4, `${SUPERVISED_NOT_STARTED_KEY}=1\n`);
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
    if (isStarted || !process.connected || controller.signal.aborted ||
        message?.type !== "start") return;
    isStarted = true;
    clearTimeout(startup);
    void (async () => {
      let isCleanupVerified = true;
      let result: CommandResult;
      try {
        // Only the broker's fixed sandbox launcher is ever executed here.
        if (
          message.recovery !== isRecovery ||
          message.prepared.executable !== "/usr/bin/sandbox-exec"
        )
          throw new Error("Invalid prepared command.");
        result = await executePreparedCommand(
          message.commandId, message.prepared, message.timeoutMs,
          controller.signal, () => { isCleanupVerified = false; }
        );
      } catch {
        isCleanupVerified = false;
        result = {
          commandId: message.commandId, status: "infrastructure_error",
          exitCode: null, durationMs: 0, stdout: "",
          stderr: "Independent command supervision failed.", outputTruncated: false
        };
      }
      // The inherited descriptor refers to the original recovery inode.
      // Never open a path or unlink a guard from the supervisor. The parent
      // still owns normal admission and final release; after a crash the
      // next generation may reclaim only with both PIDs gone and this proof.
      if (message.recovery && isCleanupVerified) {
        try {
          recordLeaseTransition(4, `${SUPERVISED_SETTLED_KEY}=1\n`);
        } catch {
          isCleanupVerified = false;
          result = {
            ...result, status: "infrastructure_error",
            stderr: "Independent command settlement could not be recorded."
          };
        }
      }
      if (process.connected && process.send) {
        const reply: SupervisedCommandResult = { type: "result", result, cleanupVerified: isCleanupVerified };
        await new Promise<void>((resolve) => {
          try { process.send!(reply, () => resolve()); } catch { resolve(); }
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
