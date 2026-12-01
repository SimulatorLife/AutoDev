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
const PROCESS_OBSERVATION_INTERVAL_MS = 250;
const OUTPUT_SETTLEMENT_GRACE_MS = 1000;
const STARTUP_TIMEOUT_MS = 10_000;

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
    reject: false,
    maxBuffer: OUTPUT_LIMIT_BYTES,
    killDescendants: true
  });
  const tree = new CommandProcessTree(child.pid);
  let termination: "cancelled" | "timed_out" | null = null;
  let cleanupFailed = false;
  let rootExited = false;
  let observing = false;
  let cleanup: Promise<void> | undefined;
  let settlementTimer: ReturnType<typeof setTimeout> | undefined;
  const unsettled = Promise.withResolvers<undefined>();
  const killUnsettledRoot = (): void => {
    if (rootExited || child.pid === undefined) return;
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
        cleanupFailed = true;
        // A failed host process inspection must not leave the root running.
        killUnsettledRoot();
      })
      .then(() => {
        settlementTimer = setTimeout(() => {
          cleanupFailed = true;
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
  const requestTermination = (reason: "cancelled" | "timed_out"): void => {
    if (termination !== null || rootExited) return;
    termination = reason;
    void terminate();
  };
  const observe = (): void => {
    if (cleanup || observing || child.pid === undefined) return;
    observing = true;
    void tree
      .observe()
      .catch(() => {
        cleanupFailed = true;
        void terminate();
      })
      .finally(() => {
        observing = false;
      });
  };
  // The exit event precedes stream settlement. Reap known descendants
  // immediately, including those holding the command's output pipes open.
  child.nodeChildProcess.once("exit", () => {
    rootExited = true;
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
    if (child.pid !== undefined && !rootExited) cleanupFailed = true;
    if (cleanupFailed) onCleanupUncertain?.();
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
  const status: CommandResult["status"] = cleanupFailed
    ? "infrastructure_error"
    : result.isMaxBuffer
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
  return {
    commandId,
    status,
    exitCode: result.exitCode ?? null,
    durationMs: Math.round(performance.now() - started),
    stdout: (result.stdout ?? "").slice(0, OUTPUT_LIMIT_BYTES),
    stderr: (
      cleanupFailed
        ? "Command descendant cleanup could not be verified."
        : (result.stderr ?? "")
    ).slice(0, OUTPUT_LIMIT_BYTES),
    outputTruncated: result.isMaxBuffer
  };
}

function supervise(): void {
  const recovery = process.argv[2] === "--recovery";
  const recordNoStart = (): void => {
    if (!recovery) return;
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
  let started = false;
  let recordedNoStart = false;
  const disconnect = (): void => {
    controller.abort();
    if (!started) {
      clearTimeout(startup);
      cleanupSignals();
      // The start gate is closed permanently. Persist proof even when
      // the broker died between PID registration and sending start.
      if (!recordedNoStart) {
        recordedNoStart = true;
        recordNoStart();
      }
    }
  };
  const stop = (): void => {
    controller.abort();
    if (!started) closeChannel();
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
    if (started || !process.connected || controller.signal.aborted ||
        message?.type !== "start") return;
    started = true;
    clearTimeout(startup);
    void (async () => {
      let cleanupVerified = true;
      let result: CommandResult;
      try {
        // Only the broker's fixed sandbox launcher is ever executed here.
        if (
          message.recovery !== recovery ||
          message.prepared.executable !== "/usr/bin/sandbox-exec"
        )
          throw new Error("Invalid prepared command.");
        result = await executePreparedCommand(
          message.commandId, message.prepared, message.timeoutMs,
          controller.signal, () => { cleanupVerified = false; }
        );
      } catch {
        cleanupVerified = false;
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
      if (message.recovery && cleanupVerified) {
        try {
          recordLeaseTransition(4, `${SUPERVISED_SETTLED_KEY}=1\n`);
        } catch {
          cleanupVerified = false;
          result = {
            ...result, status: "infrastructure_error",
            stderr: "Independent command settlement could not be recorded."
          };
        }
      }
      if (process.connected && process.send) {
        const reply: SupervisedCommandResult = { type: "result", result, cleanupVerified };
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
