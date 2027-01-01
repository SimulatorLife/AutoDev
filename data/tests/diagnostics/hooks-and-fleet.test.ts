import assert from "node:assert/strict";
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { isSessionFleetScanResponse } from "@simulatorlife/autodev-core";

import { scanRecentSessions } from "../../src/diagnostics/fleet-scan.ts";
import { countSessionHookDenials, hookDenialsResponse, summarizeHookDenials } from "../../src/diagnostics/hook-denials.ts";
import { listRecentSessionsResponse, rolloutFiles, rolloutRoots } from "../../src/diagnostics/rollout-discovery.ts";
import type { BoundedLogFilesystem } from "../../src/files/bounded-log.ts";
import { fixture, hookLine, OTHER } from "./fixture.ts";

const NOW = Date.parse("2026-09-19T12:00:00.000Z");

test("the PreToolUse denials in the window are aggregated by policy, role and reason", () => {
    const { home, cleanup } = fixture();
    try {
        const logFile = path.join(home, "hooks", "hooks.log");
        writeFileSync(
            logFile,
            [
                hookLine({
                    time: "2026-09-18T21:00:00.000Z",
                    event: "UserPromptSubmit"
                }),
                hookLine({
                    time: "2026-09-18T21:01:00.000Z",
                    event: "PreToolUse",
                    decision: "deny",
                    policy: "no-secrets",
                    role: "worker",
                    reason: "reads a .env file",
                    commandHead: "cat .env"
                }),
                hookLine({
                    time: "2026-09-18T21:02:00.000Z",
                    event: "PreToolUse",
                    decision: "deny",
                    policy: "no-secrets",
                    role: "worker",
                    reason: "reads a .env file",
                    commandHead: "cat .env"
                }),
                hookLine({
                    time: "2026-09-18T21:03:00.000Z",
                    event: "PreToolUse",
                    decision: "allow",
                    policy: "no-secrets",
                    role: "worker"
                }),
                hookLine({
                    time: "2026-08-01T00:00:00.000Z",
                    event: "PreToolUse",
                    decision: "deny",
                    policy: "old-policy",
                    role: "worker"
                })
            ].join("\n")
        );
        const summary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW });
        assert.equal(summary.preToolUseDenials, 2);
        assert.equal(summary.byPolicy["no-secrets"], 2);
        assert.equal(summary.byRole.worker, 2);
        assert.deepEqual(summary.byReason, [{ reason: "reads a .env file", count: 2 }]);
        assert.deepEqual(summary.topCommands, [{ commandHead: "cat .env", policy: "no-secrets", count: 2 }]);
    } finally {
        cleanup();
    }
});

test("a window with no hook log distinguishes missing from an existing empty log", () => {
    const { home, cleanup } = fixture();
    try {
        const missing = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW });
        assert.equal(missing.preToolUseDenials, 0);
        assert.equal(missing.totalLines, 0);
        assert.equal(missing.coverage.status, "missing");
        assert.deepEqual(missing.coverage.reasons, []);

        writeFileSync(path.join(home, "hooks", "hooks.log"), "", "utf8");
        const existingEmpty = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW });
        assert.equal(existingEmpty.preToolUseDenials, 0);
        assert.equal(existingEmpty.totalLines, 0);
        assert.equal(existingEmpty.coverage.status, "complete");
        assert.deepEqual(existingEmpty.coverage.reasons, []);
    } finally {
        cleanup();
    }
});

test("the hook denial response carries the contract's schema", () => {
    const { home, cleanup } = fixture();
    try {
        const response = hookDenialsResponse(home, { sinceDays: 30, nowMs: NOW });
        assert.equal(response.schema, "autodev-session-hook-denials-v2");
        assert.equal(response.summary.sinceDays, 30);
        assert.equal(response.summary.coverage.status, "missing");
        assert.deepEqual(response.summary.coverage.reasons, []);
    } finally {
        cleanup();
    }
});

test("summarizeHookDenials preserves exact counts with out-of-order timestamps, CRLF, malformed rows, Unicode, and unterminated last line", () => {
    const { home, cleanup } = fixture();
    try {
        const logFile = path.join(home, "hooks", "hooks.log");
        const content = [
            hookLine({
                time: "2026-09-18T23:00:00.000Z",
                event: "PreToolUse",
                decision: "deny",
                policy: "no-secrets",
                role: "worker",
                reason: "blocks 日本語 secret 🚀",
                commandHead: "cat .env.日本語"
            }),
            "{malformed-json",
            hookLine({
                time: "2026-08-01T00:00:00.000Z",
                event: "PreToolUse",
                decision: "deny",
                policy: "old-policy",
                role: "worker"
            }),
            hookLine({
                time: "2026-09-17T01:00:00.000Z",
                event: "PreToolUse",
                decision: "deny",
                policy: "no-secrets",
                role: "reviewer",
                reason: "blocks 日本語 secret 🚀",
                commandHead: "cat .env.日本語"
            })
        ].join("\r\n");
        writeFileSync(logFile, content, "utf8");

        const summary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW });
        assert.equal(summary.coverage.status, "complete");
        assert.deepEqual(summary.coverage.reasons, []);
        assert.equal(summary.totalLines, 4);
        assert.equal(summary.preToolUseDenials, 2);
        assert.deepEqual(summary.byPolicy, { "no-secrets": 2 });
        assert.deepEqual(summary.byRole, { worker: 1, reviewer: 1 });
        assert.deepEqual(summary.byReason, [{ reason: "blocks 日本語 secret 🚀", count: 2 }]);
        assert.deepEqual(summary.topCommands, [{ commandHead: "cat .env.日本語", policy: "no-secrets", count: 2 }]);
    } finally {
        cleanup();
    }
});

test("summarizeHookDenials reports explicit partial coverage on oversized lines, byte/line/aggregate budgets, sparse logs, and rotation", () => {
    const { home, cleanup } = fixture();
    try {
        const logFile = path.join(home, "hooks", "hooks.log");
        const validRow = hookLine({
            time: "2026-09-18T21:00:00.000Z",
            event: "PreToolUse",
            decision: "deny",
            policy: "p1",
            role: "r1",
            reason: "reason-1",
            commandHead: "cmd-1"
        });
        const oversizedRow = JSON.stringify({
            time: "2026-09-18T21:01:00.000Z",
            event: "PreToolUse",
            decision: "deny",
            policy: "p2",
            role: "r2",
            reason: "x".repeat(500)
        });
        writeFileSync(logFile, `${validRow}\n${oversizedRow}\n${validRow}\n`, "utf8");

        const oversizedSummary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW, maxLineBytes: 256 });
        assert.equal(oversizedSummary.coverage.status, "partial");
        assert.equal(oversizedSummary.coverage.oversizedLines, 1);
        assert.deepEqual(oversizedSummary.coverage.reasons, ["oversized_line"]);
        assert.equal(oversizedSummary.preToolUseDenials, 2);

        const byteBudgetSummary = summarizeHookDenials(home, {
            sinceDays: 7,
            nowMs: NOW,
            maxBytes: Buffer.byteLength(validRow, "utf8") + 10
        });
        assert.equal(byteBudgetSummary.coverage.status, "partial");
        assert.ok(byteBudgetSummary.coverage.reasons.includes("byte_budget"));
        assert.equal(byteBudgetSummary.preToolUseDenials, 1);

        const lineBudgetSummary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW, maxLines: 1 });
        assert.equal(lineBudgetSummary.coverage.status, "partial");
        assert.deepEqual(lineBudgetSummary.coverage.reasons, ["line_budget"]);
        assert.equal(lineBudgetSummary.preToolUseDenials, 1);

        const uniqueRows = [
            hookLine({
                time: "2026-09-18T21:00:00.000Z",
                event: "PreToolUse",
                decision: "deny",
                policy: "p1",
                role: "r1",
                reason: "a",
                commandHead: "c1"
            }),
            hookLine({
                time: "2026-09-18T21:01:00.000Z",
                event: "PreToolUse",
                decision: "deny",
                policy: "p2",
                role: "r2",
                reason: "b",
                commandHead: "c2"
            }),
            hookLine({
                time: "2026-09-18T21:02:00.000Z",
                event: "PreToolUse",
                decision: "deny",
                policy: "p3",
                role: "r3",
                reason: "c",
                commandHead: "c3"
            })
        ].join("\n");
        writeFileSync(logFile, `${uniqueRows}\n`, "utf8");
        const cardinalitySummary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW, maxAggregateEntries: 2 });
        assert.equal(cardinalitySummary.coverage.status, "partial");
        assert.deepEqual(cardinalitySummary.coverage.reasons, ["aggregate_cardinality_budget"]);
        assert.equal(cardinalitySummary.preToolUseDenials, 3);
        assert.equal(Object.keys(cardinalitySummary.byPolicy).length, 2);
        assert.equal(Object.keys(cardinalitySummary.byRole).length, 2);

        // Sparse large log exceeds default 64 MiB byte budget cleanly without exhausting memory.
        writeFileSync(logFile, `${validRow}\n`, "utf8");
        truncateSync(logFile, 70 * 1024 * 1024);
        const sparseSummary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW });
        assert.equal(sparseSummary.coverage.status, "partial");
        assert.ok(sparseSummary.coverage.reasons.includes("byte_budget"));
        assert.equal(sparseSummary.coverage.fileBytes, 70 * 1024 * 1024);

        // Log rotation/truncation to a fresh smaller file produces a complete summary of the new file.
        writeFileSync(logFile, `${validRow}\n`, "utf8");
        const rotatedSummary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW });
        assert.equal(rotatedSummary.coverage.status, "complete");
        assert.equal(rotatedSummary.preToolUseDenials, 1);

        // Concurrent growth during read is detected deterministically and reported as partial coverage.
        let statsCount = 0;
        const mutatingFilesystem: BoundedLogFilesystem = {
            openSync,
            closeSync,
            readSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                statsCount += 1;
                if (statsCount === 1) appendFileSync(logFile, `${validRow}\n`, "utf8");
                return stat;
            }) as typeof fstatSync
        };
        const changedSummary = summarizeHookDenials(home, { sinceDays: 7, nowMs: NOW, filesystem: mutatingFilesystem });
        assert.equal(changedSummary.coverage.status, "partial");
        assert.deepEqual(changedSummary.coverage.reasons, ["file_changed_during_read"]);
    } finally {
        cleanup();
    }
});

test("the fleet scan aggregates the newest sessions into one row each", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const scan = scanRecentSessions({
            codexHome: home,
            routerLog,
            limit: 10
        });
        assert.equal(scan.schema, "autodev-session-fleet-scan-v2");
        assert.ok(scan.totals.sessions >= 2);
        const root = scan.sessions.find((session) => session.id === "01a0b662-0000-7000-8000-000000000001");
        assert.ok(root);
        assert.equal(root.threads, 2);
        assert.equal(root.toolFailures, 1);
        assert.equal(root.topFailureCategory, "transport-closed");
        assert.equal(root.routerRequests, 2);
        assert.equal(root.routerFailures, 1);
        assert.equal(root.clientSurface, "codex_desktop");
        const other = scan.sessions.find((session) => session.id === OTHER);
        assert.equal(other?.clientSurface, null);
    } finally {
        cleanup();
    }
});

test("the fleet scan's totals are the sum of its rows", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const scan = scanRecentSessions({
            codexHome: home,
            routerLog,
            limit: 10
        });
        const observedTokens = scan.sessions.flatMap((row) => row.totalTokens ?? []);
        assert.equal(scan.totals.totalTokens, observedTokens.length > 0 ? observedTokens.reduce((sum, count) => sum + count, 0) : null);
        assert.equal(
            scan.totals.threads,
            scan.sessions.reduce((sum, session) => sum + (session.threads ?? 0), 0)
        );
    } finally {
        cleanup();
    }
});

test("native lifecycle sessions displace stale rollouts in one bounded, ordered fleet cohort", () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const files = rolloutRoots(home).flatMap((root) => rolloutFiles(root));
        for (const file of files) {
            const at = new Date("2026-09-19T00:00:00.000Z");
            utimesSync(file, at, at);
        }
        const nativeId = "native:claude_code:latest-native";
        const native = (timestamp: string, outcome: string) =>
            JSON.stringify({
                schema: "autodev-router-event-v1",
                phase: "native_session",
                origin: "native_session",
                timestamp,
                thread: nativeId,
                outcome,
                clientSurface: "claude_code",
                model: "fixture-model",
                workspace: "example"
            });
        appendFileSync(routerLog, `\n${native("2026-09-20T12:00:00.000Z", "start")}\n${native("2026-09-20T12:01:00.000Z", "stop")}\n`);
        for (const limit of [1, 2, 10]) {
            const recent = listRecentSessionsResponse(rolloutRoots(home), limit, routerLog, home);
            const scan = scanRecentSessions({ codexHome: home, routerLog, limit });
            assert.deepEqual(
                scan.sessions.map(({ id }) => id),
                recent.sessions.map(({ id }) => id)
            );
            assert.equal(scan.totals.sessions, recent.sessions.length);
            assert.equal(scan.sessions[0]?.id, nativeId);
            assert.equal(scan.sessions[0]?.toolFailures, null);
            assert.equal(scan.totals.rolloutSessionsObserved, scan.sessions.length - 1);
            if (limit !== 1) continue;
            assert.equal(scan.totals.threads, null);
            assert.equal(scan.totals.totalTokens, null);
            assert.equal(scan.totals.toolFailuresByCategory, null);
            assert.equal(scan.totals.routerSkippedByReason, null);
        }
    } finally {
        cleanup();
    }
});

test(
    "fleet scan aggregates observed native usage without double counting Codex rollouts or conflating partial with zero",
    { skip: process.platform === "win32" },
    () => {
        const { home, routerLog, cleanup } = fixture();
        try {
            const projects = path.join(home, ".claude", "projects");
            const project = path.join(projects, "-fleet-workspace");
            mkdirSync(projects, { recursive: true, mode: 0o700 });
            mkdirSync(project, { mode: 0o755 });

            const observedUuid = "11111111-2222-4333-8444-555555555555";
            const zeroUuid = "22222222-2222-4333-8444-555555555555";
            const partialUuid = "33333333-2222-4333-8444-555555555555";
            const managedUuid = "44444444-2222-4333-8444-555555555555";
            const observedId = `native:claude_code:${observedUuid}`;
            const zeroId = `native:claude_code:${zeroUuid}`;
            const partialId = `native:claude_code:${partialUuid}`;
            const managedId = `native:claude_code:${managedUuid}`;

            const nativeEvent = (thread: string, timestamp: string) =>
                JSON.stringify({
                    schema: "autodev-router-event-v1",
                    phase: "native_session",
                    origin: "native_session",
                    timestamp,
                    thread,
                    outcome: "start",
                    clientSurface: "claude_code"
                });
            const assistantRow = (
                sessionId: string,
                requestId: string,
                usage: { input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number }
            ) =>
                JSON.stringify({
                    type: "assistant",
                    sessionId,
                    entrypoint: "claude-desktop",
                    isSidechain: false,
                    timestamp: "2026-09-20T12:00:00.000Z",
                    version: "2.1.358",
                    requestId,
                    message: { id: `msg-${requestId}`, stop_reason: "end_turn", usage }
                }) + "\n";

            writeFileSync(
                path.join(project, `${observedUuid}.jsonl`),
                assistantRow(observedUuid, "req-obs", {
                    input_tokens: 10,
                    cache_read_input_tokens: 20,
                    cache_creation_input_tokens: 5,
                    output_tokens: 15
                }),
                { mode: 0o644 }
            );
            writeFileSync(
                path.join(project, `${zeroUuid}.jsonl`),
                assistantRow(zeroUuid, "req-zero", {
                    input_tokens: 0,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    output_tokens: 0
                }),
                { mode: 0o644 }
            );
            writeFileSync(
                path.join(project, `${managedUuid}.jsonl`),
                assistantRow(managedUuid, "req-managed", {
                    input_tokens: 999,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    output_tokens: 1
                }),
                { mode: 0o644 }
            );
            mkdirSync(path.join(home, "run"), { recursive: true, mode: 0o700 });
            chmodSync(path.join(home, "run"), 0o700);
            writeFileSync(
                path.join(home, "run", "acp-pins.json"),
                JSON.stringify({
                    schema: "autodev-acp-pins-v1",
                    pid: process.pid,
                    updatedAt: "2026-09-20T12:00:00.000Z",
                    pins: [
                        {
                            sessionId: "managed-child-session",
                            parentSessionId: null,
                            acpSessionId: managedUuid,
                            role: "worker",
                            provider: "anthropic",
                            model: "fixture-model",
                            reasoningEffort: null,
                            transport: "acp",
                            cwd: home,
                            createdAt: "2026-09-20T12:00:00.000Z",
                            updatedAt: "2026-09-20T12:00:00.000Z",
                            closedAt: null
                        }
                    ]
                }),
                { mode: 0o600 }
            );

            appendFileSync(
                routerLog,
                `\n${nativeEvent(observedId, "2026-09-20T12:00:00.000Z")}\n${nativeEvent(zeroId, "2026-09-20T12:01:00.000Z")}\n${nativeEvent(managedId, "2026-09-20T12:02:00.000Z")}\n`
            );

            const baseline = scanRecentSessions({ codexHome: home, routerLog, limit: 10 });
            const scan = scanRecentSessions({ codexHome: home, routerLog, limit: 10, claudeProjectsRoot: projects });
            assert.equal(isSessionFleetScanResponse(scan), true);
            // Existing rollout token and Router accounting are preserved without double counting.
            assert.equal(scan.totals.totalTokens, baseline.totals.totalTokens);
            assert.equal(scan.totals.routerSessionsObserved, baseline.totals.routerSessionsObserved);
            assert.equal(scan.totals.nativeUsage?.coverage, "observed");
            assert.equal(scan.totals.nativeUsage?.sessionsObserved, 2);
            assert.equal(scan.totals.nativeUsage?.sessionsPartial, 0);
            assert.equal(scan.totals.nativeUsage?.usage.totalTokens, 50);
            assert.equal(scan.sessions.find((row) => row.id === observedId)?.nativeUsage?.usage.totalTokens, 50);
            assert.equal(scan.sessions.find((row) => row.id === zeroId)?.nativeUsage?.usage.totalTokens, 0);
            assert.equal(scan.sessions.find((row) => row.id === managedId)?.nativeUsage, undefined);
            assert.equal(scan.sessions.find((row) => row.rolloutCoverage === "observed")?.nativeUsage, undefined);

            // Adding a partial native transcript degrades fleet native totalTokens to null rather than treating unknown as zero.
            writeFileSync(
                path.join(project, `${partialUuid}.jsonl`),
                assistantRow(partialUuid, "req-partial", {
                    input_tokens: 7,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    output_tokens: 3
                }) + '{"incomplete":',
                { mode: 0o644 }
            );
            appendFileSync(routerLog, `${nativeEvent(partialId, "2026-09-20T12:03:00.000Z")}\n`);
            const partialScan = scanRecentSessions({ codexHome: home, routerLog, limit: 10, claudeProjectsRoot: projects });
            assert.equal(isSessionFleetScanResponse(partialScan), true);
            assert.equal(partialScan.totals.nativeUsage?.coverage, "partial");
            assert.equal(partialScan.totals.nativeUsage?.sessionsObserved, 2);
            assert.equal(partialScan.totals.nativeUsage?.sessionsPartial, 1);
            assert.equal(partialScan.totals.nativeUsage?.usage.totalTokens, null);
            assert.equal(partialScan.totals.nativeUsage?.usage.input.tokens, 17);
            assert.equal(partialScan.sessions.find((row) => row.id === partialId)?.nativeUsage?.coverage, "partial");
            assert.equal(partialScan.sessions.find((row) => row.id === partialId)?.nativeUsage?.usage.totalTokens, null);
        } finally {
            cleanup();
        }
    }
);

test("one session's hook denials are counted by policy, and only a log that reaches back far enough is observed", () => {
    const { home, cleanup } = fixture();
    try {
        const window = { session: "mine", role: "worker", startExclusive: "2026-09-18T10:00:00.000Z", endExclusive: "2026-09-18T11:00:00.000Z" };
        assert.deepEqual(countSessionHookDenials(home, window), { coverage: "unavailable", byPolicy: null }, "no log is not zero denials");

        const denial = (time: string, policy = "read-only", session = "mine", role = "worker", origin = "runtime") =>
            hookLine({ time, event: "PreToolUse", decision: "deny", policy, session, role, origin, reason: "private", commandHead: "private" });
        const write = (...lines: readonly string[]) => {
            mkdirSync(path.join(home, "hooks"), { recursive: true });
            writeFileSync(path.join(home, "hooks", "hooks.log"), lines.join("\n") + "\n");
        };
        const inside = [
            denial("2026-09-18T10:30:00.000Z"),
            denial("2026-09-18T10:31:00.000Z", "read-only", "theirs"),
            denial("2026-09-18T11:00:00.000Z")
        ];
        const earlier = denial("2026-09-18T09:00:00.000Z");

        write(...inside);
        assert.deepEqual(countSessionHookDenials(home, window), { coverage: "partial", byPolicy: { "read-only": 1 } }, "earlier rows may be gone");
        write(earlier, ...inside);
        assert.deepEqual(countSessionHookDenials(home, window), { coverage: "observed", byPolicy: { "read-only": 1 } });
        write(earlier);
        assert.deepEqual(
            countSessionHookDenials(home, window),
            { coverage: "unavailable", byPolicy: null },
            "a best-effort denial-only log does not prove zero"
        );
        write(
            earlier,
            ...inside,
            denial("2026-09-18T10:32:00.000Z", "read-only", "mine", "explorer"),
            denial("2026-09-18T10:33:00.000Z", "read-only", "mine", "worker", "unmanaged")
        );
        assert.deepEqual(countSessionHookDenials(home, window), { coverage: "partial", byPolicy: { "read-only": 1 } });
        write(earlier, ...inside, denial("2026-09-18T10:32:00.000Z", "unlisted-policy"));
        assert.deepEqual(countSessionHookDenials(home, window), { coverage: "partial", byPolicy: { "read-only": 1 } });
        write(earlier, ...inside, "{cut");
        assert.equal(countSessionHookDenials(home, window).coverage, "partial");
        write(earlier, ...inside);
        assert.equal(countSessionHookDenials(home, window, { maxLines: 2 }).coverage, "partial");
        let isChanged = false;
        const filesystem: BoundedLogFilesystem = {
            openSync,
            closeSync,
            fstatSync,
            readSync: ((...arguments_: Parameters<typeof readSync>) => {
                const bytes = Reflect.apply(readSync, undefined, arguments_);
                if (!isChanged) {
                    isChanged = true;
                    appendFileSync(path.join(home, "hooks", "hooks.log"), "\n");
                }
                return bytes;
            }) as typeof readSync
        };
        assert.equal(
            countSessionHookDenials(home, window, { filesystem }).coverage,
            "partial",
            "a changing inode is not a qualified complete observation"
        );
    } finally {
        cleanup();
    }
});
