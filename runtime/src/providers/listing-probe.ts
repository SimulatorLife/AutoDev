/**
What the model listings read from a provider's own CLI share: the environment
the CLI is given and how its process is ended.
*/
import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";

import { managedToolchainPath } from "@simulatorlife/autodev-runtime/shared/managed-toolchain";

const HOST_ENVIRONMENT_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM"] as const;
const GRACEFUL_EXIT_MS = 250;
const SIGTERM_GRACE_MS = 500;

/**
The host variables a provider's CLI needs, and none of the Runtime's secrets.
The managed CLIs start through `env node`, and a supervised Runtime's own PATH
names no Node, so PATH is the managed toolchain's.
*/
export function listingProbeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const probeEnvironment: NodeJS.ProcessEnv = { HOME: homedir() };
    for (const key of HOST_ENVIRONMENT_KEYS) {
        const value = environment[key];
        if (typeof value === "string" && value.length > 0) probeEnvironment[key] = value;
    }
    probeEnvironment.PATH = managedToolchainPath(environment);
    return probeEnvironment;
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    if (process.platform !== "win32") {
        try {
            process.kill(-pid, signal);
            return;
        } catch {
            // Fall back to signalling the direct child if the process group already exited.
        }
    }
    try {
        child.kill(signal);
    } catch {
        // Process already exited.
    }
}

async function didChildExitWithin(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return true;
    let onExit: (() => void) | undefined;
    const exitPromise = new Promise<boolean>((resolve) => {
        onExit = () => resolve(true);
        child.once("exit", onExit);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
    });
    try {
        return await Promise.race([exitPromise, timeoutPromise]);
    } finally {
        if (onExit !== undefined) child.off("exit", onExit);
        if (timer !== undefined) clearTimeout(timer);
    }
}

/**
End a listing probe and everything it started: end of input first, then
signals. `label` names the provider in the failure.
*/
export async function terminateProbe(child: ChildProcess, label: string): Promise<void> {
    try {
        child.stdin?.end();
    } catch {
        // Best-effort EOF on stdin.
    }
    if (await didChildExitWithin(child, GRACEFUL_EXIT_MS)) return;
    signalProcessTree(child, "SIGTERM");
    if (await didChildExitWithin(child, SIGTERM_GRACE_MS)) return;
    signalProcessTree(child, "SIGKILL");
    if (!(await didChildExitWithin(child, SIGTERM_GRACE_MS))) {
        throw new Error(`${label} model-discovery process did not exit after termination.`);
    }
}
