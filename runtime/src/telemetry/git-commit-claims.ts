/**
The one claim that decides which producer counts a commit.

A commit can be seen by several processes: the shared gateway records the
commits its `git_commit` tool created, and every Router worker generation
observes the workspaces its turns worked in. A claim is a file created
exclusively under the commit's own id, so exactly one of them counts it, and
a restart does not count it again.
*/
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { changeAttributionLedgerPath } from "./change-attribution-ledger.ts";

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
/**
How long a claim is certain to matter. A Router worker replays an hour of the
ledger, and one that is still draining a long turn can first see a commit at
that turn's end, well after another producer counted it.
*/
const CLAIM_RETENTION_MS = 24 * 60 * 60_000;
/**
Claims past their retention are dropped once this many exist, at most once
per interval: a directory of claims that must all be kept is not walked again
for every commit.
*/
const PRUNE_ABOVE_CLAIMS = 4096;
const PRUNE_INTERVAL_MS = 60_000;
/**
The most claims kept. A commit past it is not counted until some expire,
because dropping a live claim could count its commit twice.
*/
const MAX_CLAIMS = 16_384;
const lastPrune = { at: 0 };

/**
`claimed`: the caller must count the commit. `duplicate`: another producer
already has. `unavailable`: no claim could be made now, so nobody may count
it yet. `invalid`: not a commit id.
*/
export type GitCommitClaim = "claimed" | "duplicate" | "unavailable" | "invalid";

function claimsDirectory(): string {
    return path.join(path.dirname(changeAttributionLedgerPath()), "git-commit-claims");
}

function dropExpiredClaims(directory: string, names: readonly string[], now: number): number {
    let remaining = names.length;
    for (const name of names) {
        const file = path.join(directory, name);
        const claimedAt = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
        if (claimedAt !== undefined && now - claimedAt <= CLAIM_RETENTION_MS) continue;
        rmSync(file, { force: true });
        remaining -= 1;
    }
    return remaining;
}

function hasRoomForClaim(directory: string, now: number): boolean {
    const names = readdirSync(directory);
    if (names.length < PRUNE_ABOVE_CLAIMS) return true;
    if (now - lastPrune.at < PRUNE_INTERVAL_MS) return names.length < MAX_CLAIMS;
    lastPrune.at = now;
    return dropExpiredClaims(directory, names, now) < MAX_CLAIMS;
}

/**
Claim one commit for the caller.
*/
export function claimGitCommit(commit: string, now = Date.now()): GitCommitClaim {
    const sha = commit.toLowerCase();
    if (!COMMIT_SHA_PATTERN.test(sha)) return "invalid";
    const directory = claimsDirectory();
    const file = path.join(directory, sha);
    try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (existsSync(file)) return "duplicate";
        if (!hasRoomForClaim(directory, now)) return "unavailable";
        closeSync(openSync(file, "wx", 0o600));
        return "claimed";
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EEXIST" ? "duplicate" : "unavailable";
    }
}

/**
Test seam: forget every claim in this process's state directory.
*/
export function resetGitCommitClaimsForTest(): void {
    lastPrune.at = 0;
    rmSync(claimsDirectory(), { recursive: true, force: true });
}
