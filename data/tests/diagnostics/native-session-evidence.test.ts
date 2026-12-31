import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { renderSessionDiagnosticsReport } from "@simulatorlife/autodev-core";

import { readNativeSessionEvidence } from "../../src/diagnostics/native-session-evidence.ts";
import { buildSessionDiagnosticsReport } from "../../src/diagnostics/session-report.ts";
import { fixture as diagnosticsFixture, routerEvent } from "./fixture.ts";

const SESSION_ID = "3a42e3d2-a0ef-4a73-a743-2f4d45a20001";
const OTHER_SESSION_ID = "3a42e3d2-a0ef-4a73-a743-2f4d45a20002";
const BASE_TIME = Date.parse("2026-12-29T10:00:00.000Z");

function nativeEvent(sessionId: string, offsetMs: number, outcome: string, metadata: Record<string, unknown> = {}): string {
    return routerEvent(new Date(BASE_TIME + offsetMs).toISOString(), {
        phase: "native_session",
        origin: "native_session",
        clientSurface: "antigravity_ide",
        thread: `native:antigravity_ide:${sessionId}`,
        requestedModel: null,
        provider: null,
        model: "gemini-3.6-flash-medium",
        workspace: null,
        outcome,
        ...metadata
    });
}

function temporaryLog(): { directory: string; routerLog: string } {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-native-session-evidence-"));
    return {
        directory,
        routerLog: path.join(directory, "router.log")
    };
}

test("Antigravity evidence incrementally reports model invocations and session-level operations", () => {
    const fixture = temporaryLog();
    try {
        writeFileSync(
            fixture.routerLog,
            [
                nativeEvent(SESSION_ID, 0, "start"),
                nativeEvent(SESSION_ID, 1, "prompt", { turnBoundary: "invocation_start" }),
                nativeEvent(OTHER_SESSION_ID, 2, "prompt", { turnBoundary: "invocation_start" })
            ].join("\n") + "\n"
        );

        const initial = readNativeSessionEvidence(fixture.routerLog);
        const initialSession = initial.find((session) => session.id.endsWith(SESSION_ID));
        assert.equal(initialSession?.invocationEvidence?.totalStarts, 1);
        assert.equal(initialSession?.invocationEvidence?.coverage, "partial");
        assert.equal(initial.find((session) => session.id.endsWith(OTHER_SESSION_ID))?.invocationEvidence?.totalStarts, 1);

        appendFileSync(
            fixture.routerLog,
            [
                nativeEvent(SESSION_ID, 3, "stop", { turnBoundary: "invocation_end" }),
                nativeEvent(SESSION_ID, 4, "tool_start", {
                    operationCategory: "shell",
                    toolCall: { name: "private-name", arguments: "private-args" }
                }),
                nativeEvent(SESSION_ID, 5, "tool_stop", { operationCategory: "shell", toolCall: { name: "private-name", result: "private-output" } }),
                nativeEvent(SESSION_ID, 6, "prompt", { turnBoundary: "invocation_start" }),
                nativeEvent(SESSION_ID, 7, "stop", { turnBoundary: "invocation_end" }),
                // The end of the turn names no model call, so nothing is missing.
                nativeEvent(SESSION_ID, 8, "stop")
            ].join("\n") + "\n"
        );

        const resumed = readNativeSessionEvidence(fixture.routerLog);
        const session = resumed.find((entry) => entry.id.endsWith(SESSION_ID));
        const invocationEvidence = session?.invocationEvidence;
        assert.ok(invocationEvidence);
        assert.equal(invocationEvidence.coverage, "observed");
        assert.equal(invocationEvidence.totalStarts, 2);
        assert.deepEqual(
            invocationEvidence.segments.map((segment) => segment.boundary),
            ["ended_by_post_invocation", "ended_by_post_invocation"]
        );
        assert.equal(invocationEvidence.operations.coverage, "observed");
        assert.equal(invocationEvidence.operations.totalOperations, 1);
        assert.equal(invocationEvidence.operations.byCategory.shell, 1);
        assert.equal(JSON.stringify(invocationEvidence).includes("private-"), false);

        const coldLog = path.join(fixture.directory, "router-cold.log");
        writeFileSync(coldLog, readFileSync(fixture.routerLog, "utf8"));
        const cold = readNativeSessionEvidence(coldLog).find((entry) => entry.id.endsWith(SESSION_ID));
        assert.deepEqual(cold?.invocationEvidence, invocationEvidence);
    } finally {
        rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("Antigravity invocation evidence is exposed only for the exact whole native session", async () => {
    const fixture = diagnosticsFixture();
    try {
        writeFileSync(
            fixture.routerLog,
            [
                nativeEvent(SESSION_ID, 1, "start"),
                nativeEvent(SESSION_ID, 2, "prompt", { turnBoundary: "invocation_start" }),
                nativeEvent(SESSION_ID, 3, "stop", { turnBoundary: "invocation_end" }),
                nativeEvent(SESSION_ID, 4, "tool_start", { operationCategory: "shell" }),
                nativeEvent(SESSION_ID, 5, "tool_stop", { operationCategory: "shell" })
            ].join("\n") + "\n"
        );
        const options = {
            id: `native:antigravity_ide:${SESSION_ID}`,
            codexHome: fixture.home,
            routerLog: fixture.routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0
        } as const;
        const report = await buildSessionDiagnosticsReport(options);
        assert.equal(report.nativeSession?.invocationEvidence?.operations.totalOperations, 1);
        const text = renderSessionDiagnosticsReport(report);
        assert.match(text, /Antigravity model invocations coverage=observed/u);
        assert.match(text, /session tool operations coverage=observed starts=1/u);
        assert.match(text, /model invocations, not human turns/u);

        const threadReport = await buildSessionDiagnosticsReport({ ...options, threadId: "unrelated-thread" });
        assert.equal(threadReport.nativeSession?.invocationEvidence, undefined);
    } finally {
        fixture.cleanup();
    }
});

test("duplicate and incomplete Antigravity hook rows remain bounded and partial", () => {
    const fixture = temporaryLog();
    try {
        const duplicatedStart = nativeEvent(SESSION_ID, 2, "tool_start", { operationCategory: "file_read" });
        writeFileSync(
            fixture.routerLog,
            [
                nativeEvent(SESSION_ID, 1, "prompt", { turnBoundary: "invocation_start" }),
                duplicatedStart,
                duplicatedStart,
                nativeEvent(SESSION_ID, 3, "tool_stop", { operationCategory: "file_read" }),
                nativeEvent(SESSION_ID, 4, "stop", { turnBoundary: "invocation_end" }),
                nativeEvent(SESSION_ID, 5, "tool_start")
            ].join("\n") + "\n"
        );

        const evidence = readNativeSessionEvidence(fixture.routerLog).find((entry) => entry.id.endsWith(SESSION_ID))?.invocationEvidence;
        assert.ok(evidence);
        assert.equal(evidence.coverage, "partial");
        assert.equal(evidence.operations.coverage, "partial");
        assert.equal(evidence.operations.totalOperations, 1);
        assert.equal(evidence.operations.unidentifiedOperations, 1);
    } finally {
        rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("Antigravity invocation output caps retained segments and marks truncation", () => {
    const fixture = temporaryLog();
    try {
        const lines = Array.from({ length: 1025 }, (_, index) => nativeEvent(SESSION_ID, index + 1, "prompt", { turnBoundary: "invocation_start" }));
        writeFileSync(fixture.routerLog, lines.join("\n") + "\n");

        const evidence = readNativeSessionEvidence(fixture.routerLog).find((entry) => entry.id.endsWith(SESSION_ID))?.invocationEvidence;
        assert.ok(evidence);
        assert.equal(evidence.truncated, true);
        assert.equal(evidence.segments.length, 1024);
        assert.equal(evidence.totalStarts, 1025);
        assert.equal(evidence.coverage, "partial");
    } finally {
        rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("each Antigravity host's invocations are read, and its session stays open after a turn", () => {
    const fixture = temporaryLog();
    try {
        for (const clientSurface of ["antigravity_app", "antigravity_cli"]) {
            const host = { clientSurface, thread: `native:${clientSurface}:${SESSION_ID}` };
            appendFileSync(
                fixture.routerLog,
                `${nativeEvent(SESSION_ID, 0, "prompt", { ...host, turnBoundary: "invocation_start" })}\n${nativeEvent(SESSION_ID, 1, "stop", host)}\n`
            );
        }
        const sessions = readNativeSessionEvidence(fixture.routerLog);
        assert.deepEqual(
            sessions.map(({ id, clientSurface, endedAt, invocationEvidence }) => [id, clientSurface, endedAt, invocationEvidence?.totalStarts]),
            ["antigravity_app", "antigravity_cli"].map((client) => [`native:${client}:${SESSION_ID}`, client, null, 1])
        );
    } finally {
        rmSync(fixture.directory, { recursive: true, force: true });
    }
});
