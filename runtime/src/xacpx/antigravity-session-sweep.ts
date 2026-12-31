/**
Removal of finished managed Antigravity sessions' app-data directories.

AutoDev never reopens one once its executor is gone, so an old one only takes
up space.
*/
import { readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { runCommand } from "@simulatorlife/autodev-data/subprocess";

import { ANTIGRAVITY_SESSION_DIRECTORY_PATTERN } from "../acp/antigravity-session-data.ts";

const EXPIRED_SUFFIX = ".expired";
const DAY_MS = 24 * 60 * 60 * 1000;
/**
How long a finished session's own record stays available for diagnosis.
*/
export const SESSION_DATA_RETENTION_MS = 7 * DAY_MS;
const SWEEP_INTERVAL_MS = DAY_MS;
const PROCESS_LIST_TIMEOUT_MS = 5000;
const PROCESS_LIST_MAX_BYTES = 16 * 1024 * 1024;

/**
Every running command line, or null when they cannot be read.
*/
async function readCommandLines(): Promise<string | null> {
    const result = await runCommand("/bin/ps", ["-A", "-ww", "-o", "command="], {
        timeoutMs: PROCESS_LIST_TIMEOUT_MS,
        maxOutput: PROCESS_LIST_MAX_BYTES
    });
    return result.status === 0 ? result.stdout : null;
}

async function modifiedAt(file: string): Promise<number> {
    const { mtimeMs } = await stat(file);
    return mtimeMs;
}

/**
Whether the session wrote nothing for the retention time. `agy` updates its
state files at the top level on every turn, which the directory's own time does
not show. A directory that cannot be read, or that changes meanwhile, has not
expired.
*/
async function hasExpired(directory: string, now: number): Promise<boolean> {
    try {
        const entries = await readdir(directory);
        const times = await Promise.all([directory, ...entries.map((name) => path.join(directory, name))].map((file) => modifiedAt(file)));
        return now - Math.max(...times) > SESSION_DATA_RETENTION_MS;
    } catch {
        return false;
    }
}

/**
Renamed first, so a session that starts now gets a directory of its own.
*/
async function removeDirectory(directory: string): Promise<void> {
    await rename(directory, directory + EXPIRED_SUFFIX);
    await rm(directory + EXPIRED_SUFFIX, { recursive: true, force: true });
}

export interface SessionDataSweepOptions {
    readonly now?: number;
    readonly listCommandLines?: () => Promise<string | null>;
}

/**
Remove the directories of sessions that wrote nothing for the retention time
and that no running process names. An idle session can outlive the retention
time, so nothing is removed when the running processes cannot be read.
*/
export async function removeExpiredAntigravitySessionData(
    home: string,
    { now = Date.now(), listCommandLines = readCommandLines }: SessionDataSweepOptions = {}
): Promise<number> {
    const root = path.join(home, ".gemini");
    const names = await readdir(root);
    // A removal that was cut short left its directory under this name.
    const abandoned = names.filter(
        (name) => name.endsWith(EXPIRED_SUFFIX) && ANTIGRAVITY_SESSION_DIRECTORY_PATTERN.test(name.slice(0, -EXPIRED_SUFFIX.length))
    );
    await Promise.all(abandoned.map((name) => rm(path.join(root, name), { recursive: true, force: true })));

    const sessions = names.filter((name) => ANTIGRAVITY_SESSION_DIRECTORY_PATTERN.test(name));
    const expiry = await Promise.all(sessions.map((name) => hasExpired(path.join(root, name), now)));
    const expired = sessions.filter((_, index) => expiry[index]);
    const running = expired.length === 0 ? null : await listCommandLines();
    if (running === null) return 0;
    const unused = expired.filter((name) => !running.includes(name));
    await Promise.all(unused.map((name) => removeDirectory(path.join(root, name))));
    return unused.length;
}

const lastSweep = { at: -Infinity };

/**
Sweep at most once a day per process, beside a session that has started. It
never delays or fails that session.
*/
export async function sweepAntigravitySessionData(home: string, onError: (error: unknown) => void): Promise<void> {
    const now = Date.now();
    if (now - lastSweep.at < SWEEP_INTERVAL_MS) return;
    lastSweep.at = now;
    try {
        await removeExpiredAntigravitySessionData(home, { now });
    } catch (error) {
        onError(error);
    }
}
