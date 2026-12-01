/** Detached ACP relay: retains process-tree ownership after Router death. */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { recordLeaseTransition } from "../mcp/command-recovery-record.ts";
import { CommandProcessTree } from "../mcp/command-process-tree.ts";
import { isEntryPoint } from "../shared/entry-point.ts";

export interface ExecutorLaunch {
  readonly program: string;
  readonly programArgs: readonly string[];
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly command: string;
  readonly provider: string;
}

export const ACP_EXECUTOR_SETTLED = "settled=1\n";
export const ACP_EXECUTOR_FAILURE_REASONS = [
  "root_not_observed", "observation_failed", "termination_failed",
  "root_exit_timeout", "startup_unverified", "receipt_write_failed"
] as const;
type ExecutorFailureReason = typeof ACP_EXECUTOR_FAILURE_REASONS[number];

export class ExecutorStartFailure extends Error {}

class ExecutorCleanupFailure extends Error {
  readonly reason: ExecutorFailureReason;

  constructor(reason: ExecutorFailureReason) {
    super(`ACP executor cleanup could not be verified (${reason}).`);
    this.reason = reason;
  }
}

async function startedExecutor(
  launch: ExecutorLaunch
): Promise<ChildProcess> {
  if (!path.isAbsolute(launch.program)) {
    throw new ExecutorStartFailure(
      `ACP executor '${launch.command}' for provider '${launch.provider}' is not installed.`
    );
  }
  const child: ChildProcess = spawn(
    launch.program,
    [...launch.programArgs, ...launch.args],
    {
      cwd: launch.cwd,
      env: launch.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"]
    }
  );
  try {
    await once(child, "spawn");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ExecutorStartFailure(
      code === "ENOENT"
        ? `ACP executor '${launch.command}' for provider '${launch.provider}' is not installed.`
        : `ACP executor '${launch.command}' for provider '${launch.provider}' could not start (${code ?? "unknown error"}).`,
      { cause: error }
    );
  }
  // A running child can still fail later (a broken pipe on exit); the
  // connection observes that through its streams, so the event is only
  // kept from becoming unhandled.
  child.on("error", () => {});
  return child;
}

export async function startExecutor(
  launch: ExecutorLaunch
): Promise<{ child: ChildProcess; close: () => Promise<void>; exited: Promise<void>; isAlive: () => boolean }> {
  const child = await startedExecutor(launch);
  if (!child.stdin || !child.stdout) {
    child.kill("SIGTERM");
    throw new Error(
      `ACP transport '${launch.command}' failed to open stdio pipes.`
    );
  }
  child.stderr?.resume();
  const tree = new CommandProcessTree(child.pid);
  const exited = Promise.withResolvers<void>();
  let rootExited = child.exitCode !== null || child.signalCode !== null;
  let failure: ExecutorFailureReason | undefined;
  let observing: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  const observe = () => {
    if (observing || cleanup) return;
    observing = tree
      .observe()
      .then(() => undefined)
      .catch(() => {
        failure ??= "observation_failed";
      })
      .finally(() => {
        observing = undefined;
      });
  };
  const observations = setInterval(observe, 500);
  observations.unref();
  const close = (): Promise<void> => {
    cleanup ??= (async () => {
      clearInterval(observations);
      await observing;
      if (!child.stdin?.destroyed) child.stdin?.end();
      try {
        await tree.terminate();
      } catch {
        failure ??= "termination_failed";
        if (!rootExited) child.kill("SIGKILL");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          exited.promise,
          new Promise<void>((_resolve, reject) => {
            timer = setTimeout(() => {
              if (!rootExited) child.kill("SIGKILL");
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
  const onExit = () => {
    rootExited = true;
    tree.markRootExited();
    exited.resolve();
    void close().catch(() => undefined);
  };
  child.once("exit", onExit);
  if (rootExited) onExit();
  else observe();
  return { child, close, exited: exited.promise, isAlive: () => !rootExited && !cleanup };
}


function supervise(): void {
  const hasReceipt = process.argv[2] === "--receipt";
  let started = false;
  let stopping = false;
  let executor: Awaited<ReturnType<typeof startExecutor>> | undefined;
  let settlement: Promise<void> | undefined;
  let finished = false;
  const finish = (failure?: ExecutorFailureReason): void => {
    if (finished) return;
    finished = true;
    if (hasReceipt) {
      try {
        recordLeaseTransition(4, failure ? `failed=${failure}\n` : ACP_EXECUTOR_SETTLED);
      } catch {
        failure = "receipt_write_failed";
      }
    }
    process.exitCode = failure ? 2 : 0;
    const disconnect = () => {
      if (process.connected) process.disconnect?.();
      process.stdin.destroy();
    };
    // A disconnected Router still gets the durable diagnostic on its
    // original receipt inode. A live Router also receives a fixed reason.
    if (failure && process.connected && process.send) {
      try {
        process.send({ type: "cleanup_failed", reason: failure }, disconnect);
      } catch { disconnect(); }
    } else disconnect();
  };
  const stop = (): void => {
    stopping = true;
    if (!started) {
      clearTimeout(startup);
      started = true; // permanently close the launch gate
      finish();
    } else if (executor) {
      settlement ??= executor.close().then(
        () => finish(),
        (error: unknown) => finish(error instanceof ExecutorCleanupFailure
          ? error.reason : "termination_failed")
      );
    }
  };
  const startup = setTimeout(stop, 10_000);
  process.on("disconnect", stop);
  process.on("error", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdin.on("error", stop);
  process.stdout.on("error", stop);
  if (!process.connected) { stop(); return; }
  process.on("message", (message: { type: string; launch?: ExecutorLaunch }) => {
    if (message?.type === "close") { stop(); return; }
    if (started || stopping || !process.connected || message?.type !== "start" || !message.launch) return;
    started = true;
    clearTimeout(startup);
    void (async () => {
      try {
        executor = await startExecutor(message.launch!);
        if (!stopping) {
          if (process.connected) process.send?.({ type: "started" }, (error) => {
            if (error) stop();
          });
          process.stdin.pipe(executor.child.stdin!);
          executor.child.stdout!.pipe(process.stdout, { end: false });
          executor.child.stdin!.on("error", stop);
          executor.child.stdout!.on("error", stop);
        }
        if (stopping) stop();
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
        const notStarted = error instanceof ExecutorStartFailure;
        if (process.connected && process.send) {
          await new Promise<void>((resolve) => {
            process.send?.({
              type: "startup_failed", notStarted,
              message: error instanceof Error ? error.message : "ACP executor startup failed."
            }, () => resolve());
          });
        }
        finish(notStarted ? undefined : "startup_unverified");
      }
    })();
  });
}

if (isEntryPoint(import.meta.url)) supervise();
