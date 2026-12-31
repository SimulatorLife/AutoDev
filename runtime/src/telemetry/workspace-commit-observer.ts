/**
Bounded per-workspace Git commit observer.

Section 10 of docs/autodev-console-target-state.md ("Git change metrics")
requires that one observation be emitted per commit an AutoDev-managed
agent actually creates, attributed to the commit's own committer rather
than to the observing Runtime. This module is the producer side of that
contract for the common case where the Runtime has the workspace at
hand: it watches one workspace (a checked-out repository rooted at a
specific path), records a baseline HEAD when the turn starts, and on
demand lists and measures whatever commits the agent added before the
turn ended.

The observer is deliberately narrow:

- one workspace, one repository root, one observer;
- the actor is read from the commit's own committer identity via
  `gitCommitActorFromEmail`; the observer never accepts a role or
  provider from the caller, because the caller is a Runtime that may
  share the workspace with subagents and therefore cannot know who
  made the commit;
- the observer reports exact commit objects; cross-producer metric
  deduplication is owned by `recordGitCommit`, which claims the SHA
  before emitting its counters;
- a commit is settled, not only seen: the caller hands `observe()` the
  emitter, and the baseline stays put while a commit could not be
  recorded, so the next observe() offers it again;
- failures are reported, not absorbed: a commit git cannot read is
  listed in the observation's `unmeasured` field and the baseline does
  not advance past it, so the next observe() retries instead of
  silently dropping evidence.

The observer never writes to the workspace, never edits git config, and
never mutates the operator's own commits: it only runs read-only git
commands via the shared telemetry helper. Process environment changes
for the agent's committer identity are not this module's concern --
those belong to the agent that actually executes `git commit`.
*/

import path from "node:path";

import { runCommand } from "@simulatorlife/autodev-data/subprocess";
import PQueue from "p-queue";

import {
    type GitCommitChange,
    listCommitsInRange,
    MAX_COMMIT_RECORD_AGE_MS,
    measureGitCommitChanges,
    type RecordGitCommit,
    type RecordGitCommitOptions
} from "./git-change-metrics.ts";
import { safeAutoDevelopmentWorkspaceKey } from "./resource-context/index.ts";

/**
Timeout for each read-only git invocation (ms).
*/
const OBSERVE_GIT_TIMEOUT_MS = 10_000;
/**
Git commit SHA pattern, copied from the shared git-change-metrics helper.
*/
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/iu;

/**
A single read-only git invocation. Injected for tests.
*/
type RunGit = (
    repositoryRoot: string,
    arguments_: readonly string[]
) => Promise<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr?: string;
}>;

export interface WorkspaceCommitObserverOptions {
    /**
  The opaque workspace key, source-confirmed.
  
  Validated through `safeAutoDevelopmentWorkspaceKey`: a path, URL, empty
  string, or reserved word is rejected at construction time. A key
  that fails the validator is a caller error rather than a runtime
  failure, and would produce a metric dimension the rest of the
  pipeline is required to drop.
  */
    readonly workspaceKey: string;
    /**
  Absolute path of the directory the agent works in.
  
  It does not have to be the root of the checkout: the observer resolves
  the repository that contains it, and measures every commit from that
  root.
  */
    readonly repositoryRoot: string;
    /**
  Injected clock for deterministic tests.
  */
    readonly clock?: () => number;
    /**
  Injected git runner for tests; defaults to a real read-only git call.
  */
    readonly runGit?: RunGit;
}

interface WorkspaceCommitBaseline {
    readonly workspaceKey: string;
    readonly repositoryRoot: string;
    /**
  HEAD sha at baseline time, or null when the repo has no commits yet.
  */
    readonly head: string | null;
    readonly observedAt: number;
}

export type WorkspaceCommitError =
    /**
  The process-local registry reached its fixed observer bound.
  */
    | { readonly kind: "observer_limit"; readonly reason: string }
    /**
  The repository's HEAD could not be read.
  */
    | { readonly kind: "head_unreadable"; readonly reason: string }
    /**
  The `git rev-list` call that enumerates new commits returned nothing.
  */
    | { readonly kind: "list_failed"; readonly reason: string }
    /**
  One or more commits were listed but git refused to summarize them.
  The baseline does not advance until a subsequent observe() can
  measure them; this preserves the "never silently advance past
  commits that were not measured" rule.
  */
    | {
          readonly kind: "unmeasured_commits";
          readonly commits: readonly {
              readonly commit: string;
              readonly reason: string;
          }[];
      }
    /**
  Measured commits the emitter could not take yet. They consumed nothing,
  so the baseline is held and the next observe() offers them again.
  */
    | { readonly kind: "recording_unavailable"; readonly commits: readonly string[] }
    /**
  Commits that waited longer than `MAX_COMMIT_RECORD_AGE_MS` to be recorded
  and are missing from the counters.
  */
    | { readonly kind: "record_expired"; readonly commits: readonly string[] };

export interface WorkspaceCommitObservation {
    readonly workspaceKey: string;
    readonly repositoryRoot: string;
    /**
  True on the first observation, when there is no prior baseline.
  */
    readonly isBaseline: boolean;
    /**
  Cursor HEAD when this observation began; null for an empty repo.
  */
    readonly baselineHead: string | null;
    /**
  HEAD at the moment of this observe(); null for an empty repo.
  */
    readonly currentHead: string | null;
    readonly observedAt: number;
    /**
  Commits the observer measured AND that carry a source-confirmed
  AutoDev committer identity (the commit's email was recovered via
  `gitCommitActorFromEmail`). These are the only commits the
  observer will vouch for as AutoDev agent work. The parent should
  record each entry through `gitCommitObservationToRecordOptions`,
  which throws on a non-AutoDev commit so an operator commit cannot
  be blended onto a role.
  */
    readonly recordableCommits: readonly GitCommitChange[];
    /**
  Commits the observer measured that do NOT carry an AutoDev
  committer identity. The observer has no positive evidence the
  commit is AutoDev work -- it could be the operator, a pre-AutoDev
  commit already on the branch, a tool that bypassed the AutoDev
  identity environment, or a subagent that committed without it.
  
  Exposed for diagnostics only. The parent must NOT record these as
  AutoDev agent output (`actorFromCommitIdentity: true`). The
  AutoDev `unattributed` dimension value is reserved for a producer
  that independently knows a commit is its work but cannot prove
  the actor; the Runtime observer is not that producer.
  */
    readonly observedButNotRecordable: readonly GitCommitChange[];
    /**
  Commits git listed but could not fully summarize.
  */
    readonly unmeasured: readonly {
        readonly commit: string;
        readonly reason: string;
    }[];
    /**
  First failure that prevents this observation from advancing, or null.
  */
    readonly error: WorkspaceCommitError | null;
}

export interface WorkspaceCommitObserver {
    readonly workspaceKey: string;
    readonly repositoryRoot: string;
    isInitialized(): boolean;
    /**
  Capture the current HEAD as the new baseline.
  */
    initialize(): Promise<WorkspaceCommitBaseline>;
    /**
  Measure and return the commits reachable from the baseline.
  
  If the observer has not been initialized, the first call records the
  baseline and reports empty `recordableCommits` and `observedButNotRecordable` arrays -- the first observation
  is always a baseline. Subsequent calls list commits since the
  baseline, and measure them through the existing Git helper. The
  cursor ensures this observer does not repeat its own range; the
  telemetry emitter owns cross-producer idempotency by commit SHA.
  
  Each recordable commit is offered to `recordGitCommit` before the
  cursor moves. One it reports `unavailable` holds the cursor; every
  other outcome settles the commit, and it is not offered again.

  Concurrent observe() calls on the same observer are serialized so a
  caller can fire one per provider attempt without racing its own
  state. Independent observers may report the same immutable commit;
  this is expected, since the telemetry emitter is the single owner
  of cross-producer deduplication.
  */
    observe(recordGitCommit?: RecordGitCommit): Promise<WorkspaceCommitObservation>;
    /**
  Test seam: drop this observer's cursor.
  */
    reset(): void;
}

async function defaultRunGit(
    repositoryRoot: string,
    arguments_: readonly string[]
): Promise<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
}> {
    const result = await runCommand("git", ["-C", repositoryRoot, ...arguments_], {
        timeoutMs: OBSERVE_GIT_TIMEOUT_MS
    });
    return {
        exitCode: result.status ?? -1,
        stdout: result.stdout,
        stderr: result.stderr
    };
}

/**
The set of stderr fragments git emits when `git rev-parse --verify
HEAD` is called on an initialized repository with no commits yet
(the "unborn HEAD" state). Anything else is treated as a real
failure so corruption, "fatal: not a git repository", and similar
errors do not get reported as a fabricated empty baseline.
*/
const UNBORN_HEAD_STDERR_PATTERNS: readonly string[] = [
    "ambiguous argument 'HEAD'",
    "Needed a single revision",
    "bad revision 'HEAD'",
    "invalid object name 'HEAD'"
];

function isUnbornHeadStderr(stderr: string): boolean {
    for (const pattern of UNBORN_HEAD_STDERR_PATTERNS) {
        if (stderr.includes(pattern)) return true;
    }
    return false;
}

/**
Resolve the repository root that contains the given directory.

A session's workspace is the directory the agent works in, which is not
always the root of the checkout it commits into. Measuring from a
subdirectory is not equivalent to measuring from the root: `diff.relative`
makes git report only the paths under the current directory, so a commit
that touched anything above it would be measured as smaller than it is.
Git knows the root, so git is asked for it.

Returns null when the directory is not inside a repository, in which case
the caller keeps the directory it was given and lets the ordinary
repository checks report the failure.
*/
async function readRepositoryTopLevel(directory: string, runGit: RunGit): Promise<string | null> {
    const result = await runGit(directory, ["rev-parse", "--show-toplevel"]);
    if (result.exitCode !== 0) return null;
    const toplevel = result.stdout.trim();
    return toplevel ? path.resolve(toplevel) : null;
}

async function readHead(repositoryRoot: string, runGit: RunGit): Promise<{ readonly head: string | null; readonly error: string | null }> {
    // Step 1: verify the path is actually a git working tree. A
    // non-repo directory ("fatal: not a git repository") and a missing
    // git binary (no stderr) both fail here, and both must surface as
    // head-unreadable rather than be mistaken for an empty repo.
    const repositoryCheck = await runGit(repositoryRoot, ["rev-parse", "--git-dir"]);
    if (repositoryCheck.exitCode !== 0) {
        const stderr = typeof repositoryCheck.stderr === "string" ? repositoryCheck.stderr.trim() : "";
        return {
            head: null,
            error: stderr.length > 0 ? `path is not a git working tree: ${stderr}` : "git rev-parse --git-dir failed with no output"
        };
    }

    // Step 2: read HEAD. Only the known unborn-HEAD stderr pattern
    // is treated as the empty-repo baseline; every other failure is
    // reported as head-unreadable so the caller never gets a
    // fabricated zero.
    const result = await runGit(repositoryRoot, ["rev-parse", "--verify", "HEAD"]);
    if (result.exitCode !== 0) {
        const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
        if (isUnbornHeadStderr(stderr)) {
            return { head: null, error: null };
        }
        return {
            head: null,
            error: stderr.length > 0 ? `git rev-parse --verify HEAD failed: ${stderr}` : "git rev-parse --verify HEAD failed with no output"
        };
    }
    const trimmed = result.stdout.trim();
    if (COMMIT_SHA_PATTERN.test(trimmed)) return { head: trimmed, error: null };
    return {
        head: null,
        error: `git rev-parse HEAD returned an unrecognized value: ${JSON.stringify(trimmed)}`
    };
}

/**
Build safe `RecordGitCommitOptions` from one measured change in an
observation.

This is the integration seam between the observer and the existing
`recordGitCommit` emitter: `observe()` offers each recordable commit
through it.

The helper throws on a change whose `actor` is `null`, so an
operator commit (a human commit, a pre-AutoDev commit, a tool that
bypassed the AutoDev identity environment) cannot be recorded as
AutoDev agent output by accident. The AutoDev `unattributed`
dimension value is reserved for a producer that independently
knows a commit is its work but cannot prove the actor from the
commit; the observer is not that producer. `model` is always
`null` because the observer never accepts session or model
context.
*/
export function gitCommitObservationToRecordOptions(
    observation: Pick<WorkspaceCommitObservation, "workspaceKey">,
    change: GitCommitChange
): RecordGitCommitOptions {
    if (change.actor === null) {
        throw new TypeError(
            "gitCommitObservationToRecordOptions called with a non-AutoDev commit; " +
                "iterate observation.recordableCommits instead of " +
                "observation.observedButNotRecordable when forwarding to recordGitCommit"
        );
    }
    return {
        commit: change.commit,
        filesChanged: change.filesChanged,
        filesAdded: change.filesAdded,
        filesDeleted: change.filesDeleted,
        linesAdded: change.linesAdded,
        linesRemoved: change.linesRemoved,
        partial: change.partial,
        workspace: { key: observation.workspaceKey },
        role: change.actor.role,
        provider: change.actor.provider,
        model: null,
        actorFromCommitIdentity: true
    };
}

/**
What became of the commits between the baseline and HEAD, while a commit
among them keeps the baseline where it is.
*/
class CommitSettlement {
    readonly #waitingSince = new Map<string, number>();
    readonly #settled = new Set<string>();

    /**
    Offer every commit that is not settled yet, and report the ones the
    counters are missing.
    */
    offer(
        changes: readonly GitCommitChange[],
        now: number,
        record: (change: GitCommitChange) => ReturnType<RecordGitCommit>
    ): WorkspaceCommitError | null {
        const expired: string[] = [];
        const waiting: string[] = [];
        for (const change of changes) {
            const { commit } = change;
            if (this.#settled.has(commit)) continue;
            const since = this.#waitingSince.get(commit) ?? now;
            const isExpired = now - since > MAX_COMMIT_RECORD_AGE_MS;
            if (isExpired) expired.push(commit);
            if (isExpired || record(change) !== "unavailable") {
                this.#settled.add(commit);
                continue;
            }
            this.#waitingSince.set(commit, since);
            waiting.push(commit);
        }
        if (expired.length > 0) return { kind: "record_expired", commits: expired };
        return waiting.length > 0 ? { kind: "recording_unavailable", commits: waiting } : null;
    }

    isSettled(changes: readonly GitCommitChange[]): boolean {
        return changes.every(({ commit }) => this.#settled.has(commit));
    }

    clear(): void {
        this.#waitingSince.clear();
        this.#settled.clear();
    }
}

export function createWorkspaceCommitObserver(options: WorkspaceCommitObserverOptions): WorkspaceCommitObserver {
    const safeKey = safeAutoDevelopmentWorkspaceKey(options.workspaceKey);
    if (!safeKey) {
        throw new TypeError(`workspaceKey is not a bounded, source-confirmed metric value: ${JSON.stringify(options.workspaceKey)}`);
    }
    if (typeof options.repositoryRoot !== "string" || !options.repositoryRoot) {
        throw new TypeError(`repositoryRoot must be a non-empty string: ${JSON.stringify(options.repositoryRoot)}`);
    }
    const repositoryRoot = options.repositoryRoot;
    const runGit: RunGit = options.runGit ?? defaultRunGit;
    const clock = options.clock ?? Date.now;

    let isInitialized = false;
    let baselineHead: string | null = null;
    const settlement = new CommitSettlement();
    // The directory the session works in is not necessarily the repository
    // root: an agent whose workspace is a subdirectory of the checkout commits
    // into the repository above it. Measuring from the subdirectory is not
    // equivalent -- `diff.relative` makes git report only the paths under the
    // current directory, which would undercount the files and lines of every
    // commit that touched anything outside it. The repository root is
    // therefore resolved once, from the directory the caller supplied, and
    // every measurement is taken from there.
    let resolvedRepositoryRoot: string | null = null;
    const resolveRepositoryRoot = async (): Promise<string> => {
        if (resolvedRepositoryRoot !== null) return resolvedRepositoryRoot;
        const toplevel = await readRepositoryTopLevel(repositoryRoot, runGit);
        // eslint-disable-next-line require-atomic-updates -- chain serializes all observer state transitions.
        resolvedRepositoryRoot = toplevel ?? repositoryRoot;
        return resolvedRepositoryRoot;
    };
    // A serialized queue so concurrent observe() / initialize() calls on
    // the same observer run in submission order without racing their own
    // state or letting a failed call poison the queue.
    let queue = new PQueue({ concurrency: 1 });

    const runInitialize = async (): Promise<WorkspaceCommitBaseline> => {
        const root = await resolveRepositoryRoot();
        const { head, error } = await readHead(root, runGit);
        if (error) {
            throw new Error(`workspace-commit-observer: cannot read HEAD at ${JSON.stringify(root)}: ${error}`);
        }
        baselineHead = head;
        isInitialized = true;
        return {
            workspaceKey: safeKey,
            repositoryRoot: root,
            head,
            observedAt: clock()
        };
    };

    const runObserve = async (recordGitCommit?: RecordGitCommit): Promise<WorkspaceCommitObservation> => {
        const root = await resolveRepositoryRoot();
        if (!isInitialized) {
            // First observation is a baseline; capture HEAD now and report
            // zero new commits. The caller has not yet given us a turn-end
            // signal, so there is nothing to enumerate yet.
            const { head, error } = await readHead(root, runGit);
            if (error) {
                return {
                    workspaceKey: safeKey,
                    repositoryRoot: root,
                    isBaseline: true,
                    baselineHead: null,
                    currentHead: null,
                    observedAt: clock(),
                    recordableCommits: [],
                    observedButNotRecordable: [],
                    unmeasured: [],
                    error: { kind: "head_unreadable", reason: error }
                };
            }
            // Calls are serialized through `queue`; no observer operation can
            // reassign these fields while this read has yielded at the Git call.
            baselineHead = head;
            // eslint-disable-next-line require-atomic-updates -- queue serializes all observer state transitions.
            isInitialized = true;
            return {
                workspaceKey: safeKey,
                repositoryRoot: root,
                isBaseline: true,
                baselineHead: head,
                currentHead: head,
                observedAt: clock(),
                recordableCommits: [],
                observedButNotRecordable: [],
                unmeasured: [],
                error: null
            };
        }

        const headRead = await readHead(root, runGit);
        if (headRead.error) {
            return {
                workspaceKey: safeKey,
                repositoryRoot: root,
                isBaseline: false,
                baselineHead,
                currentHead: null,
                observedAt: clock(),
                recordableCommits: [],
                observedButNotRecordable: [],
                unmeasured: [],
                error: { kind: "head_unreadable", reason: headRead.error }
            };
        }
        const currentHead = headRead.head;

        if (currentHead === baselineHead) {
            // No work, and no need to ask git again. A fabricated "no new
            // commits" is acceptable here because it is the only consistent
            // reading of `currentHead === baselineHead`.
            return {
                workspaceKey: safeKey,
                repositoryRoot: root,
                isBaseline: false,
                baselineHead,
                currentHead,
                observedAt: clock(),
                recordableCommits: [],
                observedButNotRecordable: [],
                unmeasured: [],
                error: null
            };
        }

        // The baseline this observation started from. The cursor advances
        // below through the commits it measured, but the reported baseline
        // stays the one the observation began at, so a caller reading it
        // learns where the scan began rather than where it ended.
        const observationBaselineHead = baselineHead;

        const range = baselineHead === null ? (currentHead ?? "") : `${baselineHead}..${currentHead ?? ""}`;
        const listed = await listCommitsInRange(root, range, runGit);

        if (listed.length === 0) {
            // listCommitsInRange returns [] both for an empty range and for a
            // failed git call. We already handled the equal-HEAD case above,
            // so an empty listing here means git could not enumerate the
            // range -- a real failure that must not silently advance.
            return {
                workspaceKey: safeKey,
                repositoryRoot: root,
                isBaseline: false,
                baselineHead,
                currentHead,
                observedAt: clock(),
                recordableCommits: [],
                observedButNotRecordable: [],
                unmeasured: [],
                error: {
                    kind: "list_failed",
                    reason: `git rev-list ${JSON.stringify(range)} returned no commits`
                }
            };
        }

        const measured = await measureGitCommitChanges({
            repositoryRoot: root,
            commits: listed,
            runGit
        });

        const measuredByCommit = new Map(measured.map((change) => [change.commit, change] as const));
        const recordableCommits: GitCommitChange[] = [];
        const observedButNotRecordable: GitCommitChange[] = [];
        const unmeasured: { commit: string; reason: string }[] = [];
        for (const commit of listed) {
            const change = measuredByCommit.get(commit);
            if (change) {
                // Split measured commits by whether they carry a verified
                // AutoDev committer identity. An actor of `null` means git
                // confirmed the commit exists but the observer cannot vouch
                // for it as agent work, so the parent must not record it as
                // AutoDev output.
                if (change.actor === null) {
                    observedButNotRecordable.push(change);
                } else {
                    recordableCommits.push(change);
                }
            } else {
                unmeasured.push({
                    commit,
                    reason: "git could not read this commit"
                });
            }
        }

        const settlementError = recordGitCommit
            ? settlement.offer(recordableCommits, clock(), (change) =>
                  recordGitCommit(gitCommitObservationToRecordOptions({ workspaceKey: safeKey }, change))
              )
            : null;

        if (unmeasured.length > 0) {
            // The "never advance past unmeasured commits" rule: hold the
            // baseline where it was so the next observe() retries these
            // commits, even though other commits in the same range did get
            // measured and recorded.
            return {
                workspaceKey: safeKey,
                repositoryRoot: root,
                isBaseline: false,
                baselineHead: observationBaselineHead,
                currentHead,
                observedAt: clock(),
                recordableCommits,
                observedButNotRecordable,
                unmeasured,
                error: { kind: "unmeasured_commits", commits: unmeasured }
            };
        }

        // Advance the cursor only through commits that were measured. The
        // list helper bounds one scan, so a long range is drained in later
        // observations rather than skipping commits beyond the cap.
        const isSettled = !recordGitCommit || settlement.isSettled(recordableCommits);
        const lastListed = isSettled ? listed.at(-1) : undefined;
        if (lastListed) {
            // Calls are serialized through `queue`; a concurrent observation
            // cannot advance the cursor between the Git reads and this update.
            // eslint-disable-next-line require-atomic-updates -- queue serializes all cursor reads and writes.
            baselineHead = lastListed;
            settlement.clear();
        }
        return {
            workspaceKey: safeKey,
            repositoryRoot: root,
            isBaseline: false,
            baselineHead: observationBaselineHead,
            currentHead,
            observedAt: clock(),
            recordableCommits,
            observedButNotRecordable,
            unmeasured: [],
            error: settlementError
        };
    };

    return {
        workspaceKey: safeKey,
        repositoryRoot,
        isInitialized: () => isInitialized,
        initialize: () => queue.add(runInitialize),
        observe: (recordGitCommit) => queue.add(() => runObserve(recordGitCommit)),
        reset: () => {
            isInitialized = false;
            baselineHead = null;
            settlement.clear();
            queue = new PQueue({ concurrency: 1 });
        }
    };
}
