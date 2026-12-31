/**
A launch receipt of a game that started: one install, one dev server.
*/
import type { PlaytestLaunchReceipt } from "../../src/playtesting/index.ts";

const DIGEST = "a".repeat(64);

export const readyLaunchReceipt: PlaytestLaunchReceipt = {
    schema: "autodev-playtest-launch-receipt-v3",
    snapshot: { source: "commit", commit: "b".repeat(40), dirty: false, contentDigest: DIGEST, fileCount: 12, bytes: 4096, omittedCount: 1 },
    candidates: [
        {
            candidate: { kind: "script", packagePath: ".", script: "dev", install: true, buildScript: null },
            reason: "The README says to run the dev script.",
            evidence: ["README.md", "package.json"]
        }
    ],
    attemptLimit: 3,
    listenConstraint: {
        mechanism: "runtime-preload",
        preloads: { node: DIGEST, python: DIGEST },
        rewrittenHosts: ["unspecified", "0.0.0.0", "::", "::0"],
        ipv4Loopback: "127.0.0.1",
        ipv6Loopback: "::1",
        backstop: "listens-beyond-loopback"
    },
    attempts: [
        {
            ordinal: 1,
            considered: {
                candidate: { kind: "script", packagePath: ".", script: "dev", install: true, buildScript: null },
                reason: "The README says to run the dev script.",
                evidence: ["README.md", "package.json"]
            },
            packageManager: { name: "pnpm", root: ".", lockfile: "pnpm-lock.yaml" },
            steps: [
                {
                    kind: "install",
                    packagePath: ".",
                    script: null,
                    outcome: "succeeded",
                    exitStatus: 0,
                    durationMs: 4000,
                    log: { logId: "attempt-1-install", sha256: DIGEST, bytes: 100, truncated: false }
                },
                {
                    kind: "serve",
                    packagePath: ".",
                    script: "dev",
                    outcome: "running",
                    exitStatus: null,
                    durationMs: 900,
                    log: { logId: "attempt-1-serve", sha256: DIGEST, bytes: 80, truncated: false }
                }
            ],
            result: { status: "ready", origin: "http://127.0.0.1:5173", entryPath: "/", addressSource: "announced", httpStatus: 200 },
            startedAt: "2026-12-26T10:00:00.000Z",
            durationMs: 5000
        }
    ],
    conclusion: null,
    result: "ready",
    startedAt: "2026-12-26T10:00:00.000Z",
    durationMs: 5200
};
