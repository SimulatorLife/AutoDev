/**
What the model listings read from a provider's own CLI share: the environment
the CLI is given and how its process is ended.
*/
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { isProcessAlive } from "@simulatorlife/autodev-data/subprocess";
import type { AcpExecutor } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import {
    didObserveExitedPosixGroupAbsent,
    didStopChild,
    didWaitForProbe,
    isPosixGroupAbsent
} from "@simulatorlife/autodev-runtime/shared/bounded-wait";
import { managedToolchainPath } from "@simulatorlife/autodev-runtime/shared/managed-toolchain";
import { z } from "zod";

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
Who may still be using one scratch directory. It lies beside the CLI's working
directory, never in it.
*/
const scratchRecordSchema = z.strictObject({
    /**
    The process that started the CLI and removes the scratch when it ends.
    */
    host: z.number().int().positive(),
    /**
    The CLI's process, which leads its own group on POSIX.
    */
    cli: z.number().int().positive(),
    /**
    The host gave up on an exit it could not confirm.
    */
    isReleased: z.boolean()
});
type ScratchRecord = z.infer<typeof scratchRecordSchema>;

const SCRATCH_PREFIX = "autodev-model-listing-";
const RECORD_FILE = "owner.json";

function writeScratchRecord(root: string, record: ScratchRecord): void {
    writeFileSync(path.join(root, RECORD_FILE), JSON.stringify(record), { mode: 0o600 });
}

/**
Whether the CLI and the group it led are gone. A process number that was reused
reads as alive, which only keeps the directory longer.
*/
function isCliGone(cli: number): boolean {
    return process.platform === "win32" ? !isProcessAlive(cli) : isPosixGroupAbsent(cli);
}

function isAbandonedScratch(root: string): boolean {
    const stats = lstatSync(root);
    if (!stats.isDirectory() || (process.getuid && stats.uid !== process.getuid())) return false;
    const content = readFileSync(path.join(root, RECORD_FILE), "utf8");
    const record = scratchRecordSchema.parse(JSON.parse(content));
    return (record.isReleased || !isProcessAlive(record.host)) && isCliGone(record.cli);
}

/**
Remove the scratch directories earlier listings left: those whose host ended
before its listing did, and those kept because the CLI's group was still there.
One without a readable record is kept, since nothing shows it is unused.
*/
function removeAbandonedScratch(): void {
    for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith(SCRATCH_PREFIX)) continue;
        const root = path.join(tmpdir(), name);
        try {
            if (isAbandonedScratch(root)) rmSync(root, { recursive: true, force: true });
        } catch {
            // Just created, unreadable, or removed by another listing.
        }
    }
}

export interface ListingProbe {
    readonly child: ChildProcessByStdio<Writable, Readable, null>;
    /**
  The CLI's own empty working directory.
  */
    readonly directory: string;
    /**
  End the CLI, then remove its scratch directory. An uncertain exit or a
  remaining POSIX group keeps the directory for a later listing to remove,
  instead of deleting one potentially in use.
  */
    readonly end: () => Promise<void>;
}

/**
Start a provider's CLI for one listing, in a scratch directory of its own.
*/
export function startListingProbe(label: string, executor: AcpExecutor, arguments_: readonly string[], environment: NodeJS.ProcessEnv): ListingProbe {
    removeAbandonedScratch();
    const root = mkdtempSync(path.join(tmpdir(), SCRATCH_PREFIX));
    const directory = path.join(root, "workspace");
    mkdirSync(directory, { mode: 0o700 });
    const child = spawn(executor.program, [...executor.programArgs, ...arguments_], {
        cwd: directory,
        env: environment,
        stdio: ["pipe", "pipe", "ignore"],
        detached: process.platform !== "win32"
    });
    const { pid } = child;
    if (pid !== undefined) writeScratchRecord(root, { host: process.pid, cli: pid, isReleased: false });
    const end = async (): Promise<void> => {
        if (pid !== undefined) {
            const remaining = await endCli(child);
            if (remaining) {
                writeScratchRecord(root, { host: process.pid, cli: pid, isReleased: true });
                throw new Error(`${label} model-discovery ${remaining} did not exit after termination; scratch directory retained.`);
            }
        }
        rmSync(root, { recursive: true, force: true });
    };
    return { child, directory, end };
}

/**
End the CLI; the result names what is still there, or is null.
*/
async function endCli(child: ListingProbe["child"]): Promise<"process" | "process group" | null> {
    try {
        child.stdin.end();
    } catch {
        // Best-effort EOF on stdin.
    }
    const stopped = await didStopChild(child, {
        gracefulExitMs: GRACEFUL_EXIT_MS,
        termGraceMs: SIGTERM_GRACE_MS,
        killGraceMs: SIGTERM_GRACE_MS,
        group: true
    });
    if (!stopped) return "process";
    if (process.platform === "win32") return null;
    const absent = await didWaitForProbe(
        { probe: () => Promise.resolve(didObserveExitedPosixGroupAbsent(child)), sleep: (ms) => delay(ms) },
        SIGTERM_GRACE_MS
    );
    return absent ? null : "process group";
}
