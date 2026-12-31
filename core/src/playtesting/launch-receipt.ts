import { isPlaytestLaunchOrigin } from "./launch-request.ts";

/**
Versioned record of how Runtime tried to start a game from a snapshot. A URL
launch has none: Runtime starts nothing for it.
*/
export const PLAYTEST_LAUNCH_RECEIPT_SCHEMA = "autodev-playtest-launch-receipt-v3" as const;

/**
The media type of a stored launch-step log: redacted, bounded, untrusted text.
*/
export const PLAYTEST_LAUNCH_LOG_MEDIA_TYPE = "text/plain; charset=utf-8" as const;

export const PLAYTEST_PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;
export type PlaytestPackageManager = (typeof PLAYTEST_PACKAGE_MANAGERS)[number];

/**
The content that was launched. `commit` is the checkout's HEAD: the exact
build for a commit source, and only the base of a working-tree source.
*/
export interface PlaytestLaunchSnapshot {
    readonly source: "commit" | "working-tree";
    /**
  Null for a working tree whose repository has no commit yet.
  */
    readonly commit: string | null;
    readonly dirty: boolean;
    /**
  SHA-256 over every path, mode and content in the snapshot.
  */
    readonly contentDigest: string;
    readonly fileCount: number;
    readonly bytes: number;
    /**
  How many entries of the source were left out (credential files, links that
  leave the snapshot, submodules).
  */
    readonly omittedCount: number;
}

/**
One declared way to start the game. It names only things the snapshot
declares: never a command line. Paths are snapshot-relative, `.` is its root.
*/
export type PlaytestLaunchCandidate =
    | {
          readonly kind: "script";
          readonly packagePath: string;
          readonly script: string;
          /**
      Whether a frozen-lockfile install runs first.
      */
          readonly install: boolean;
          /**
      A declared script of the same package that runs before `script`.
      */
          readonly buildScript: string | null;
      }
    | {
          readonly kind: "static";
          /**
      The directory Runtime serves: in the snapshot, or build output.
      */
          readonly directory: string;
          /**
      The HTML entry document, relative to `directory`.
      */
          readonly entry: string;
          readonly build: { readonly packagePath: string; readonly install: boolean; readonly script: string } | null;
      };

/**
A candidate as the agent considered it, with the files that support it.
*/
export interface PlaytestConsideredLaunchCandidate {
    readonly candidate: PlaytestLaunchCandidate;
    readonly reason: string;
    readonly evidence: readonly string[];
}

/**
Bounded, redacted process output. The text itself is not in the receipt.
*/
export interface PlaytestLaunchLogReference {
    readonly logId: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly truncated: boolean;
}

export const PLAYTEST_LAUNCH_STEP_KINDS = ["install", "build", "serve"] as const;
export type PlaytestLaunchStepKind = (typeof PLAYTEST_LAUNCH_STEP_KINDS)[number];

export const PLAYTEST_LAUNCH_STEP_OUTCOMES = ["running", "succeeded", "failed", "timeout", "resource-limit", "stopped"] as const;
export type PlaytestLaunchStepOutcome = (typeof PLAYTEST_LAUNCH_STEP_OUTCOMES)[number];

/**
One process Runtime ran for an attempt. `stopped` means Runtime ended it; a
server that is still being played is `running`.
*/
export interface PlaytestLaunchStep {
    readonly kind: PlaytestLaunchStepKind;
    readonly packagePath: string;
    /**
  Null for an install, which runs no declared script.
  */
    readonly script: string | null;
    readonly outcome: PlaytestLaunchStepOutcome;
    readonly exitStatus: number | null;
    readonly durationMs: number;
    readonly log: PlaytestLaunchLogReference;
}

export const PLAYTEST_LAUNCH_FAILURE_REASONS = [
    "package-manager-undetermined",
    "package-manager-ambiguous",
    "package-manager-missing",
    "lockfile-missing",
    "registry-not-granted",
    "install-failed",
    "build-failed",
    "static-entry-missing",
    "exited-before-ready",
    "listens-beyond-loopback",
    "resource-limit",
    "sandbox-failed",
    "cancelled"
] as const;
export type PlaytestLaunchFailureReason = (typeof PLAYTEST_LAUNCH_FAILURE_REASONS)[number];

export const PLAYTEST_LAUNCH_TIMEOUT_PHASES = ["install", "build", "readiness"] as const;
export type PlaytestLaunchTimeoutPhase = (typeof PLAYTEST_LAUNCH_TIMEOUT_PHASES)[number];

/**
How one attempt ended. `origin` is loopback, and Runtime verified that this
attempt's own process (or its own file server) listens on it.
*/
export type PlaytestLaunchAttemptResult =
    | {
          readonly status: "ready";
          readonly origin: string;
          readonly entryPath: string;
          /**
      How the address was chosen among the process's own listening sockets.
      */
          readonly addressSource: "announced" | "listening-socket" | "runtime-file-server";
          readonly httpStatus: number;
      }
    | {
          readonly status: "launch-failed";
          readonly reason: PlaytestLaunchFailureReason;
          readonly message: string;
          readonly exitStatus: number | null;
      }
    | { readonly status: "timeout"; readonly phase: PlaytestLaunchTimeoutPhase; readonly message: string };

export interface PlaytestLaunchAttempt {
    readonly ordinal: number;
    readonly considered: PlaytestConsideredLaunchCandidate;
    readonly packageManager: { readonly name: PlaytestPackageManager; readonly root: string; readonly lockfile: string | null } | null;
    readonly steps: readonly PlaytestLaunchStep[];
    readonly result: PlaytestLaunchAttemptResult;
    readonly startedAt: string;
    readonly durationMs: number;
}

/**
The agent's finding that nothing the repository declares can be played here.
*/
export interface PlaytestLaunchConclusion {
    readonly result: "launch-not-found" | "unsupported-platform";
    readonly explanation: string;
    readonly evidence: readonly string[];
}

/**
How Runtime kept the game's servers on loopback. A Node or Python process listens on
loopback when it asks for every interface or for none: Runtime loads its
listen preload into each one before the game's code, and leaves an explicit
host, a path, a file descriptor and a handle as the game wrote them. Any
listener seen beyond loopback anyway -- a process that cleared the preload, a
native binary, a server of another runtime -- ends the attempt as
`listens-beyond-loopback`.
*/
export interface PlaytestLaunchListenConstraint {
    readonly mechanism: "runtime-preload";
    /**
  SHA-256 of each preload Runtime loaded, so a reader can tell which rules ran.
  */
    readonly preloads: { readonly node: string; readonly python: string };
    /**
  The requested hosts that are rewritten, as the preloads name them.
  */
    readonly rewrittenHosts: readonly ["unspecified", "0.0.0.0", "::", "::0"];
    readonly ipv4Loopback: "127.0.0.1";
    /**
  Where an IPv6-only listener, or a UDP6 socket, is placed instead.
  */
    readonly ipv6Loopback: "::1";
    readonly backstop: "listens-beyond-loopback";
}

export const PLAYTEST_LAUNCH_RESULTS = ["ready", "launch-failed", "timeout", "launch-not-found", "unsupported-platform"] as const;
export type PlaytestLaunchResult = (typeof PLAYTEST_LAUNCH_RESULTS)[number];

export interface PlaytestLaunchReceipt {
    readonly schema: typeof PLAYTEST_LAUNCH_RECEIPT_SCHEMA;
    readonly snapshot: PlaytestLaunchSnapshot;
    /**
  Every distinct candidate that was tried or ruled out, in the order given.
  */
    readonly candidates: readonly PlaytestConsideredLaunchCandidate[];
    readonly attemptLimit: number;
    readonly listenConstraint: PlaytestLaunchListenConstraint;
    readonly attempts: readonly PlaytestLaunchAttempt[];
    readonly conclusion: PlaytestLaunchConclusion | null;
    /**
  The conclusion, else the last attempt's status.
  */
    readonly result: PlaytestLaunchResult;
    readonly startedAt: string;
    readonly durationMs: number;
}

const UNSAFE_PATH_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);

/**
True for a normalized snapshot-relative path. `.` names the root.
*/
export function isPlaytestSnapshotPath(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > 1024 || value.includes("\\") || value.includes("\0")) return false;
    return value === "." || value.split("/").every((segment) => !UNSAFE_PATH_SEGMENTS.has(segment));
}

/**
The result a receipt with these attempts and this conclusion records, or null
when nothing happened that a receipt could state.
*/
export function playtestLaunchResult(
    attempts: readonly Pick<PlaytestLaunchAttempt, "result">[],
    conclusion: PlaytestLaunchConclusion | null
): PlaytestLaunchResult | null {
    return conclusion?.result ?? attempts.at(-1)?.result.status ?? null;
}

/**
Rules that span fields: attempts are numbered, bounded and stay on loopback,
and the stated result is the one the attempts and conclusion support.
*/
export function assertPlaytestLaunchReceipt(receipt: PlaytestLaunchReceipt): void {
    if (receipt.attempts.length > receipt.attemptLimit) throw new TypeError("A launch receipt has more attempts than its limit.");
    if (receipt.attempts.some((attempt, index) => attempt.ordinal !== index + 1)) throw new TypeError("Launch attempts must be numbered in order.");
    if (receipt.result !== playtestLaunchResult(receipt.attempts, receipt.conclusion)) {
        throw new TypeError("A launch receipt must state the result of its last attempt or conclusion.");
    }
    if (receipt.conclusion !== null && receipt.attempts.at(-1)?.result.status === "ready") {
        throw new TypeError("A launch that is ready cannot be concluded as impossible.");
    }
    for (const { result } of receipt.attempts) {
        if (result.status === "ready" && (!result.origin.startsWith("http://") || !isPlaytestLaunchOrigin(result.origin))) {
            throw new TypeError("A launched game must be served on loopback.");
        }
    }
    if (receipt.snapshot.source === "commit" && (receipt.snapshot.commit === null || receipt.snapshot.dirty)) {
        throw new TypeError("A commit snapshot must name a commit and cannot be dirty.");
    }
}
