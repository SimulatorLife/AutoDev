import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_DEFAULT,
    type SessionDiagnosticsReport
} from "@simulatorlife/autodev-core";

import { compareSessionInvestigations } from "../src/mcp/autodev-investigation-compare.ts";
import type { AutoDevelopmentDiagnosticsQuery } from "../src/operations/autodev.ts";
import { AutoDevelopmentDiagnosticsError, readAutoDevelopmentDiagnostics } from "../src/operations/autodev-diagnostics.ts";

const SESSION_ID = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";

interface DiagnosticsFixture {
    readonly codexHome: string;
    readonly cleanup: () => void;
}

function fixture(): DiagnosticsFixture {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-operation-diagnostics-"));
    const day = path.join(codexHome, "sessions", "2026", "09", "18");
    mkdirSync(day, { recursive: true });
    const line = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload });
    writeFileSync(
        path.join(day, `rollout-2026-09-18T17-00-00-${SESSION_ID}.jsonl`),
        [
            line("2026-09-18T21:18:00.000Z", "session_meta", {
                id: SESSION_ID,
                session_id: SESSION_ID,
                thread_source: "user",
                cwd: "/tmp/repo"
            }),
            line("2026-09-18T21:18:00.100Z", "turn_context", { model: "autodev/orchestrator" }),
            line("2026-09-18T21:18:00.200Z", "event_msg", { type: "task_started", turn_id: "t1" }),
            line("2026-09-18T21:18:06.000Z", "event_msg", { type: "task_complete", turn_id: "t1", last_agent_message: "done" })
        ].join("\n")
    );
    return {
        codexHome,
        cleanup: () => rmSync(codexHome, { recursive: true, force: true })
    };
}

function sessionQuery(sessionId = SESSION_ID): Extract<AutoDevelopmentDiagnosticsQuery, { readonly kind: "session" }> {
    return {
        kind: "session",
        sessionId,
        includeEfficiency: true,
        includeFailures: false,
        allFailures: false,
        includeItems: false,
        itemsLimit: SESSION_ITEMS_PAGE_DEFAULT,
        itemsOffset: 0,
        includeEvents: false,
        eventsLimit: SESSION_EVENTS_PAGE_DEFAULT,
        eventsOffset: 0,
        changesLimit: CHANGE_ATTRIBUTION_PAGE_DEFAULT,
        changesOffset: 0,
        offline: true
    };
}

test("Incur diagnostics read session, recent, scan and hook data directly from the Runtime data engine", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const environment = { CODEX_HOME: codexHome };
        const [session, recent, scan, hooks] = await Promise.all([
            readAutoDevelopmentDiagnostics(sessionQuery(), { environment }),
            readAutoDevelopmentDiagnostics({ kind: "recent", limit: 4 }, { environment }),
            readAutoDevelopmentDiagnostics({ kind: "scan", limit: 4 }, { environment }),
            readAutoDevelopmentDiagnostics({ kind: "hooks", sinceDays: 7 }, { environment })
        ]);

        assert.equal((session as { found: boolean }).found, true);
        assert.equal((session as { rootSessionId: string }).rootSessionId, SESSION_ID);
        assert.equal((recent as { schema: string }).schema, "autodev-session-recent-v1");
        assert.equal((recent as { sessions: Array<{ id: string }> }).sessions[0]?.id, SESSION_ID);
        assert.equal((scan as { schema: string }).schema, "autodev-session-fleet-scan-v1");
        assert.equal((hooks as { schema: string }).schema, "autodev-session-hook-denials-v1");
    } finally {
        cleanup();
    }
});

test("Incur diagnostics reject invalid session and delegated task identities in the Runtime engine", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        await assert.rejects(
            readAutoDevelopmentDiagnostics(sessionQuery("bad/session"), { environment: { CODEX_HOME: codexHome } }),
            (error: unknown) => error instanceof AutoDevelopmentDiagnosticsError && error.code === "autodev_control_api_invalid_session_id"
        );
        await assert.rejects(
            readAutoDevelopmentDiagnostics({ ...sessionQuery(), taskScope: "invalid" }, { environment: { CODEX_HOME: codexHome } }),
            (error: unknown) => error instanceof AutoDevelopmentDiagnosticsError && error.code === "autodev_control_api_invalid_task_id"
        );
    } finally {
        cleanup();
    }
});

test("investigation comparisons preserve missingness and report descriptive deltas", () => {
    const before = {
        threads: [
            {
                investigation: {
                    observed: true,
                    toolCalls: 8,
                    tokens: 100,
                    filesRead: 3,
                    repeatedReads: 1,
                    searches: 4,
                    repeatedSearches: 1,
                    context: { ccc: 2, graph: 1, lsp: 0 }
                }
            },
            { investigation: { observed: false } }
        ]
    } as unknown as SessionDiagnosticsReport;
    const after = {
        threads: [
            {
                investigation: {
                    observed: true,
                    toolCalls: 5,
                    tokens: 80,
                    filesRead: 3,
                    repeatedReads: 0,
                    searches: 2,
                    repeatedSearches: 0,
                    context: { ccc: 1, graph: 1, lsp: 0 }
                }
            }
        ]
    } as unknown as SessionDiagnosticsReport;

    const result = compareSessionInvestigations(before, after);
    assert.equal(result.before.threads, 2);
    assert.equal(result.before.unavailableThreads, 1);
    assert.equal(result.before.metrics.toolCalls.missing, 1);
    assert.equal(result.deltas.toolCalls.total, -3);
    assert.equal(result.deltas.tokens.mean, -20);
    assert.equal(result.deltas.lsp.total, 0);
    assert.match(result.note, /do not establish causation/u);
});

test("diagnostic Incur inputs preserve the canonical report operations", () => {
    const queries: AutoDevelopmentDiagnosticsQuery[] = [
        { kind: "recent", limit: 10 },
        { kind: "scan", limit: 10 },
        { kind: "hooks", sinceDays: 7 },
        sessionQuery("session-1")
    ];
    assert.deepEqual(
        queries.map((query) => query.kind),
        ["recent", "scan", "hooks", "session"]
    );
});
