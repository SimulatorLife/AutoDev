/**
Exact measurement of what a git commit changed.

The numbers here come from Git's first-parent commit diffs (`show` for
statuses and `numstat` line counts). Nothing is inferred from edit counts,
tool calls, or diff size, because the requirement is a record of what the
commit actually contains -- and a proxy would let a commit of nine empty
files look like a large one.
*/

import {
    type CommitFileChange,
    type CommitFileStatus,
    type LineMeasurementStatus,
    MAX_COMMIT_FILES_PER_RECORD,
    safeRepositoryRelativePath
} from "@simulatorlife/autodev-core";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";

import { type GitCommitActor, gitCommitActorFromEmail } from "../shared/git-commit-identity.ts";
import { mapConcurrentOrdered } from "../shared/map-concurrent-ordered.ts";

const GIT_TIMEOUT_MS = 10_000;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/iu;
/**
Git prints `-` in place of a count for binary files.
*/
const BINARY_NUMSTAT_FIELD = "-";
const NUMSTAT_COUNT_PATTERN = /^\d+$/u;
const MAX_COMMITS_PER_OBSERVATION = 200;
const MAX_CONCURRENT_COMMIT_MEASUREMENTS = 4;

export type GitChangeStatus = "added" | "deleted" | "modified" | "renamed";

export interface RecordGitCommitOptions {
    readonly commit: string;
    readonly filesChanged: number;
    readonly filesAdded: number;
    readonly filesDeleted: number;
    readonly linesAdded: number;
    readonly linesRemoved: number;
    readonly partial?: boolean | undefined;
    readonly workspace?: { key?: string | null | undefined } | null | undefined;
    readonly role?: string | null | undefined;
    readonly provider?: string | null | undefined;
    readonly model?: string | null | undefined;
    /**
  Whether `role`/`provider` came from the commit's own committer identity.

  When false they are dropped rather than emitted: an actor supplied by the
  observing Runtime is a guess whenever more than one actor could have made
  the commit, and a blended number is worse than an unattributed one.
  */
    readonly actorFromCommitIdentity?: boolean | undefined;
}

/**
What became of one commit offered to the metric emitter.

`unavailable` consumed nothing, so the same commit may be offered again.
`uncertain` means some counters were added before one failed: offering it
again would count those twice, so it stays claimed.
*/
export type GitCommitRecordOutcome = "recorded" | "duplicate" | "unavailable" | "uncertain" | "invalid";

/**
How long a commit may wait to be counted. A counter carries the time it is
read, not the time of the commit, so an older one can no longer be placed.
*/
export const MAX_COMMIT_RECORD_AGE_MS = 60 * 60_000;

export type RecordGitCommit = (options: RecordGitCommitOptions) => GitCommitRecordOutcome;

export interface GitCommitChange {
    /**
  The commit object that was actually created. Never a metric dimension.
  */
    readonly commit: string;
    /**
  Distinct paths touched, across added/deleted/modified/renamed.
  */
    readonly filesChanged: number;
    readonly filesAdded: number;
    readonly filesDeleted: number;
    readonly linesAdded: number;
    readonly linesRemoved: number;
    /**
  The actor recovered from the commit's own committer identity, or `null`
  when the commit was not made by an AutoDev agent.
  
  Recovered from git rather than supplied by the caller: the caller is
  observing a workspace it may share with subagents, and cannot know which
  of them made this commit.
  */
    readonly actor: GitCommitActor | null;
    /**
  True when a diff status or line count could not be summarized (for
  example, a binary file or malformed Git output).
  
  Partial is reported rather than absorbed: a smaller "complete" number would
  be indistinguishable from a genuinely small commit.
  */
    readonly partial: boolean;
}

export interface GitCommitChangeOptions {
    readonly repositoryRoot: string;
    /**
  Commit ids, oldest-first. Bounds are enforced by the caller.
  */
    readonly commits: readonly string[];
    /**
  Injected for tests; defaults to a real `git` invocation.
  */
    readonly runGit?: (repositoryRoot: string, arguments_: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string }>;
}

async function defaultRunGit(repositoryRoot: string, arguments_: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string }> {
    const result = await runCommand("git", ["-C", repositoryRoot, ...arguments_], {
        timeoutMs: GIT_TIMEOUT_MS
    });
    return { exitCode: result.status ?? -1, stdout: result.stdout };
}

/**
Parse `git diff-tree --name-status -r -M` output.

Renames are reported as `R<score>\told\tnew`, so the two-path form must be
consumed without counting the old path as a second changed file.
*/
export function parseChangeStatuses(stdout: string): {
    readonly statuses: readonly GitChangeStatus[];
    readonly partial: boolean;
} {
    const statuses: GitChangeStatus[] = [];
    let isPartial = false;
    for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const [rawStatus = ""] = trimmed.split("\t", 1);
        const letter = rawStatus.charAt(0).toUpperCase();
        if (letter === "A") statuses.push("added");
        else if (letter === "D") statuses.push("deleted");
        else if (letter === "R") statuses.push("renamed");
        else if (["M", "T", "C"].includes(letter)) statuses.push("modified");
        // An unrecognised status means git told us about a change we cannot
        // classify, so the commit is partial rather than quietly undercounted.
        else isPartial = true;
    }
    return { statuses, partial: isPartial };
}

/**
Parse `git show --numstat` output into insertions/deletions totals.
*/
export function parseNumstat(stdout: string): {
    readonly linesAdded: number;
    readonly linesRemoved: number;
    readonly partial: boolean;
} {
    let linesAdded = 0;
    let linesRemoved = 0;
    let isPartial = false;
    for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const [added, removed] = trimmed.split("\t", 2);
        if (added === BINARY_NUMSTAT_FIELD || removed === BINARY_NUMSTAT_FIELD) {
            // Git counted the file but not its lines. That is a real change with an
            // unreportable size, so it marks the commit partial.
            isPartial = true;
            continue;
        }
        if (!NUMSTAT_COUNT_PATTERN.test(added ?? "") || !NUMSTAT_COUNT_PATTERN.test(removed ?? "")) {
            isPartial = true;
            continue;
        }
        const parsedAdded = Number(added);
        const parsedRemoved = Number(removed);
        if (!Number.isSafeInteger(parsedAdded) || !Number.isSafeInteger(parsedRemoved)) {
            isPartial = true;
            continue;
        }
        linesAdded += parsedAdded;
        linesRemoved += parsedRemoved;
    }
    return { linesAdded, linesRemoved, partial: isPartial };
}

export interface GitCommitDetailedChange extends GitCommitChange {
    readonly parentSha: string | null;
    readonly filesModified: number;
    readonly filesRenamed: number;
    readonly files: readonly CommitFileChange[];
}

/**
The brace form git uses for a renamed path: `before{old => new}after`.
*/
const GIT_RENAME_BRACE_PATTERN = /^(.*)\{([^{}]*) => ([^{}]*)\}(.*)$/u;

/**
The `--first-parent` history walk every detailed commit read uses.
*/
const GIT_FIRST_PARENT = "--first-parent";

interface ParsedStatusEntry {
    readonly path: string;
    readonly previousPath: string | null;
    readonly status: CommitFileStatus;
}

/**
The mutation a `--name-status` letter describes, or null for a letter this
parser does not know.
*/
function statusForLetter(letter: string): CommitFileStatus | null {
    if (letter === "A") return "added";
    if (letter === "D") return "deleted";
    if (["M", "T", "C"].includes(letter)) return "modified";
    return null;
}

/**
Parse `git show --first-parent --name-status --format= -r -M` into per-file entries.
*/
export function parseDetailedChangeStatuses(stdout: string): {
    readonly entries: readonly ParsedStatusEntry[];
    readonly partial: boolean;
} {
    const entries: ParsedStatusEntry[] = [];
    let isPartial = false;
    for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parts = trimmed.split("\t");
        const rawStatus = parts[0] ?? "";
        const letter = rawStatus.charAt(0).toUpperCase();
        if (letter === "R") {
            const previousPath = safeRepositoryRelativePath(parts[1]);
            const nextPath = safeRepositoryRelativePath(parts[2]);
            if (nextPath) entries.push({ path: nextPath, previousPath, status: "renamed" });
            else isPartial = true;
            continue;
        }
        const status = statusForLetter(letter);
        if (!status) {
            isPartial = true;
            continue;
        }
        const targetPath = safeRepositoryRelativePath(letter === "C" ? parts[2] : parts[1]);
        if (targetPath) entries.push({ path: targetPath, previousPath: null, status });
        else isPartial = true;
    }
    return { entries, partial: isPartial };
}

interface ParsedNumstatEntry {
    readonly path: string;
    readonly linesAdded: number | null;
    readonly linesRemoved: number | null;
    readonly lineStatus: LineMeasurementStatus;
}

function normalizeNumstatPath(rawPath: string): string | null {
    const renameMatch = GIT_RENAME_BRACE_PATTERN.exec(rawPath);
    if (renameMatch) {
        return safeRepositoryRelativePath(`${renameMatch[1] ?? ""}${renameMatch[2] ?? ""}${renameMatch[3] ?? ""}`);
    }
    const arrowIndex = rawPath.indexOf(" => ");
    if (arrowIndex !== -1) {
        return safeRepositoryRelativePath(rawPath.slice(arrowIndex + 4));
    }
    return safeRepositoryRelativePath(rawPath);
}

/**
Parse `git show --first-parent --numstat --format= -M` into per-file line counts.
*/
export function parseDetailedNumstat(stdout: string): {
    readonly byPath: ReadonlyMap<string, ParsedNumstatEntry>;
    readonly linesAdded: number;
    readonly linesRemoved: number;
    readonly partial: boolean;
} {
    const byPath = new Map<string, ParsedNumstatEntry>();
    let linesAdded = 0;
    let linesRemoved = 0;
    let isPartial = false;
    for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const [added, removed, ...rest] = trimmed.split("\t");
        const normalizedPath = normalizeNumstatPath(rest.join("\t"));
        if (added === BINARY_NUMSTAT_FIELD || removed === BINARY_NUMSTAT_FIELD) {
            isPartial = true;
            if (normalizedPath) {
                byPath.set(normalizedPath, { path: normalizedPath, linesAdded: null, linesRemoved: null, lineStatus: "binary" });
            }
            continue;
        }
        if (!NUMSTAT_COUNT_PATTERN.test(added ?? "") || !NUMSTAT_COUNT_PATTERN.test(removed ?? "")) {
            isPartial = true;
            if (normalizedPath) {
                byPath.set(normalizedPath, { path: normalizedPath, linesAdded: null, linesRemoved: null, lineStatus: "unavailable" });
            }
            continue;
        }
        const parsedAdded = Number(added);
        const parsedRemoved = Number(removed);
        if (!Number.isSafeInteger(parsedAdded) || !Number.isSafeInteger(parsedRemoved)) {
            isPartial = true;
            if (normalizedPath) {
                byPath.set(normalizedPath, { path: normalizedPath, linesAdded: null, linesRemoved: null, lineStatus: "unavailable" });
            }
            continue;
        }
        linesAdded += parsedAdded;
        linesRemoved += parsedRemoved;
        if (normalizedPath) {
            byPath.set(normalizedPath, { path: normalizedPath, linesAdded: parsedAdded, linesRemoved: parsedRemoved, lineStatus: "measured" });
        }
    }
    return { byPath, linesAdded, linesRemoved, partial: isPartial };
}

/**
Measure one commit including its bounded per-file status and line detail.
*/
export async function measureGitCommitDetail(
    repositoryRoot: string,
    commit: string,
    runGit: (repositoryRoot: string, arguments_: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string }> = defaultRunGit
): Promise<GitCommitDetailedChange | null> {
    if (!COMMIT_PATTERN.test(commit)) return null;
    const [identity, parent, names, numstat] = await Promise.all([
        runGit(repositoryRoot, ["log", "-1", "--format=%ce", commit]),
        runGit(repositoryRoot, ["rev-parse", "--verify", `${commit}^1`]),
        runGit(repositoryRoot, ["show", GIT_FIRST_PARENT, "--name-status", "--format=", "-r", "-M", commit]),
        runGit(repositoryRoot, ["show", GIT_FIRST_PARENT, "--numstat", "--format=", "-M", commit])
    ]);
    if (names.exitCode !== 0 || numstat.exitCode !== 0) return null;

    const statusResult = parseDetailedChangeStatuses(names.stdout);
    const lineResult = parseDetailedNumstat(numstat.stdout);
    const parentShaRaw = parent.exitCode === 0 ? parent.stdout.trim().toLowerCase() : "";
    const parentSha = COMMIT_PATTERN.test(parentShaRaw) ? parentShaRaw : null;

    const files: CommitFileChange[] = statusResult.entries.slice(0, MAX_COMMIT_FILES_PER_RECORD).map((entry) => {
        const lineInfo = lineResult.byPath.get(entry.path);
        return {
            path: entry.path,
            previousPath: entry.previousPath,
            status: entry.status,
            linesAdded: lineInfo?.linesAdded ?? null,
            linesRemoved: lineInfo?.linesRemoved ?? null,
            lineStatus: lineInfo?.lineStatus ?? "unavailable"
        };
    });

    return {
        commit: commit.toLowerCase(),
        parentSha,
        filesChanged: statusResult.entries.length,
        filesAdded: statusResult.entries.filter((entry) => entry.status === "added").length,
        filesModified: statusResult.entries.filter((entry) => entry.status === "modified").length,
        filesDeleted: statusResult.entries.filter((entry) => entry.status === "deleted").length,
        filesRenamed: statusResult.entries.filter((entry) => entry.status === "renamed").length,
        linesAdded: lineResult.linesAdded,
        linesRemoved: lineResult.linesRemoved,
        actor: gitCommitActorFromEmail(identity.exitCode === 0 ? identity.stdout.trim() : null),
        partial: statusResult.partial || lineResult.partial,
        files
    };
}

/**
Measure the change-output of specific commits.

Returns one observation per commit that git could actually summarize. A
commit that cannot be read is omitted rather than reported as zero changes,
because "git could not tell us" and "this commit changed nothing" are
different facts.
*/
export async function measureGitCommitChanges({
    repositoryRoot,
    commits,
    runGit = defaultRunGit
}: GitCommitChangeOptions): Promise<readonly GitCommitChange[]> {
    const bounded = commits.filter((commit) => COMMIT_PATTERN.test(commit)).slice(0, MAX_COMMITS_PER_OBSERVATION);

    const measured = await mapConcurrentOrdered(bounded, MAX_CONCURRENT_COMMIT_MEASUREMENTS, async (commit) => {
        // The committer email is read from the commit itself, so attribution does
        // not depend on the caller knowing which actor ran in this workspace.
        const [identity, names, numstat] = await Promise.all([
            runGit(repositoryRoot, ["log", "-1", "--format=%ce", commit]),
            runGit(repositoryRoot, ["show", GIT_FIRST_PARENT, "--name-status", "--format=", "-r", "-M", commit]),
            runGit(repositoryRoot, ["show", GIT_FIRST_PARENT, "--numstat", "--format=", commit])
        ]);
        if (names.exitCode !== 0 || numstat.exitCode !== 0) return null;

        const statuses = parseChangeStatuses(names.stdout);
        const lines = parseNumstat(numstat.stdout);
        return {
            commit,
            // Added and deleted files are subsets of changed files, not additions to
            // them: summing all three into one total would double-count.
            filesChanged: statuses.statuses.length,
            filesAdded: statuses.statuses.filter((value) => value === "added").length,
            filesDeleted: statuses.statuses.filter((value) => value === "deleted").length,
            linesAdded: lines.linesAdded,
            linesRemoved: lines.linesRemoved,
            // A human commit has no AutoDev identity and stays unattributed rather
            // than being folded into agent output.
            actor: gitCommitActorFromEmail(identity.exitCode === 0 ? identity.stdout.trim() : null),
            partial: statuses.partial || lines.partial
        };
    });
    return measured.filter((change): change is GitCommitChange => change !== null);
}

/**
The oldest commits created in `range`, oldest-first, bounded per observation.
Git's own `--max-count` keeps the newest ones, which would skip the rest.

An empty range is a normal result meaning "nothing was committed", so it
returns an empty list rather than an error.
*/
export async function listCommitsInRange(
    repositoryRoot: string,
    range: string,
    runGit: (
        repositoryRoot: string,
        arguments_: readonly string[]
    ) => Promise<{
        readonly exitCode: number;
        readonly stdout: string;
    }> = defaultRunGit
): Promise<readonly string[]> {
    if (range.trim().length === 0) return [];
    const result = await runGit(repositoryRoot, ["rev-list", "--reverse", range]);
    if (result.exitCode !== 0) return [];
    return result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => COMMIT_PATTERN.test(line))
        .slice(0, MAX_COMMITS_PER_OBSERVATION);
}
