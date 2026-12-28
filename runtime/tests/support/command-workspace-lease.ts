/**
A workspace lease a test holds on the Runtime's own state.

The Runtime takes a workspace lease while a command runs, so that two
sessions never build in one workspace at the same time. The lease is a
private file in the Runtime's own run directory whose record names the
holder and, once the command is launched, its process; a later reader tells
a live lease from an abandoned one by that record alone.

The Runtime's own acquisition belongs to the Commands server and is not
public, so a fixture that must hold a lease writes the same durable record
the broker writes and lets the Runtime read it back through its own
inspection.
*/
import { appendFileSync, closeSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const WORKSPACE_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

export interface HeldWorkspaceLease {
    /**
    Release the lease. A release whose cleanup could not be verified keeps
    the record, so the Runtime reports the workspace's state as
    unverifiable until a settlement proof arrives.
    */
    release(isCleanupVerified?: boolean): void;
}

export interface WorkspaceLease {
    /**
    Take the lease, or report that it is already held.
    */
    tryAcquire(): HeldWorkspaceLease | null;
}

/**
The lease for one workspace in one run directory.
*/
export function createWorkspaceLeaseFixture(runDirectory: string, workspaceKey: string): WorkspaceLease {
    if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) throw new Error("Invalid command workspace lease key.");
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    const lockPath = path.join(realpathSync(runDirectory), `command-${workspaceKey}.lock`);
    return {
        tryAcquire(): HeldWorkspaceLease | null {
            let descriptor: number;
            try {
                descriptor = openSync(lockPath, "ax", 0o600);
            } catch {
                return null;
            }
            try {
                writeFileSync(descriptor, `holder=${process.pid}\nprepared=1\n`);
            } finally {
                closeSync(descriptor);
            }
            let isReleased = false;
            return {
                release(isCleanupVerified = true): void {
                    if (isReleased) return;
                    isReleased = true;
                    if (isCleanupVerified) {
                        unlinkSync(lockPath);
                        return;
                    }
                    appendFileSync(lockPath, "uncertain=1\n", { mode: 0o600 });
                }
            };
        }
    };
}
