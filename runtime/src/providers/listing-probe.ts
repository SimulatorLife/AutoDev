/**
What the model listings read from a provider's own CLI share: the environment
the CLI is given and how its process is ended.
*/
import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";

import { didStopChild } from "@simulatorlife/autodev-runtime/shared/bounded-wait";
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

/**
End a listing probe: end of input first, then bounded process-group signals.
`label` names the provider when its direct exit cannot be observed.
*/
export async function terminateProbe(child: ChildProcess, label: string): Promise<void> {
    try {
        child.stdin?.end();
    } catch {
        // Best-effort EOF on stdin.
    }
    if (child.pid === undefined) return;
    const stopped = await didStopChild(child, {
        gracefulExitMs: GRACEFUL_EXIT_MS,
        termGraceMs: SIGTERM_GRACE_MS,
        killGraceMs: SIGTERM_GRACE_MS,
        group: true
    });
    if (!stopped) throw new Error(`${label} model-discovery process did not exit after termination.`);
}
