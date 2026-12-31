/**
The one claim that decides which producer counts a commit.

A commit can be seen by several processes: the shared gateway records the
commits its `git_commit` tool created, and every Router worker generation
observes the workspaces its turns worked in. A claim is a file created
exclusively under the commit's own id, so exactly one of them counts it, and
a restart does not count it again.
*/
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { changeAttributionLedgerPath } from "./change-attribution-ledger.ts";

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
/**
The claims kept, and how many remain once that bound is passed.
*/
const MAX_CLAIMS = 4096;
const RETAINED_CLAIMS = 2048;

function claimsDirectory(): string {
    return path.join(path.dirname(changeAttributionLedgerPath()), "git-commit-claims");
}

function dropOldestClaims(directory: string): void {
    const names = readdirSync(directory);
    if (names.length <= MAX_CLAIMS) return;
    const claims = names.map((name) => {
        const file = path.join(directory, name);
        return { file, claimedAt: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
    });
    claims.sort((left, right) => left.claimedAt - right.claimedAt);
    const oldest = claims.slice(0, -RETAINED_CLAIMS);
    for (const { file } of oldest) rmSync(file, { force: true });
}

/**
Claim one commit for the caller. False means another producer already counted
it, or that the claim could not be made, in which case nobody may count it.
*/
export function didClaimGitCommit(commit: string): boolean {
    const sha = commit.toLowerCase();
    if (!COMMIT_SHA_PATTERN.test(sha)) return false;
    const directory = claimsDirectory();
    try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        closeSync(openSync(path.join(directory, sha), "wx", 0o600));
    } catch {
        return false;
    }
    try {
        dropOldestClaims(directory);
    } catch {
        // Another producer is pruning the same directory; the claim stands.
    }
    return true;
}

/**
Test seam: forget every claim in this process's state directory.
*/
export function resetGitCommitClaimsForTest(): void {
    rmSync(claimsDirectory(), { recursive: true, force: true });
}
