import assert from "node:assert/strict";
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempDisposableSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { renderSessionDiagnosticsReport, sessionDiagnosticsReportSchema } from "@simulatorlife/autodev-core";

import { readClaudeNativeTranscript } from "../../src/diagnostics/claude-native-transcript-file.ts";
import { buildSessionDiagnosticsReport } from "../../src/diagnostics/session-report.ts";

const SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ID = `native:claude_code:${SESSION}`;
const OTHER = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
const AT = "2026-12-27T03:00:00.000Z";
const SECRET = "fixture raw private message and tool body";
const posixOnly = { skip: process.platform === "win32" };

function fixture(home: string) {
    const projects = path.join(home, ".claude", "projects");
    mkdirSync(projects, { recursive: true, mode: 0o700 });
    const project = path.join(projects, "-fixture-workspace");
    mkdirSync(project, { mode: 0o755 });
    const file = path.join(project, `${SESSION}.jsonl`);
    return { projects, project, file };
}

function row(requestId = "request-one", sessionId = SESSION): string {
    return (
        JSON.stringify({
            type: "assistant",
            sessionId,
            entrypoint: "claude-desktop",
            isSidechain: false,
            timestamp: AT,
            version: "2.1.358",
            requestId,
            message: {
                id: `message-${requestId}`,
                stop_reason: "tool_use",
                content: SECRET,
                usage: { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 3 }
            }
        }) + "\n"
    );
}

test("exact private project snapshot, cache invalidation, and duplicate refusal", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-transcript-"));
    const { projects, project, file } = fixture(home.path);
    writeFileSync(file, row(), { mode: 0o644 });
    writeFileSync(path.join(project, `${OTHER}.jsonl`), row("foreign", OTHER));
    const first = readClaudeNativeTranscript(projects, SESSION);
    assert.equal(first.status, "observed");
    assert.equal(first.requests?.usage.totalTokens, 5);
    assert.doesNotMatch(JSON.stringify(first), /fixture raw|request-one|message-request|fixture-workspace/u);
    assert.deepEqual(readClaudeNativeTranscript(projects, SESSION), first);
    appendFileSync(file, row("request-two"));
    assert.equal(readClaudeNativeTranscript(projects, SESSION).requests?.usage.totalTokens, 10);

    truncateSync(file, 0);
    appendFileSync(file, row("request-three"));
    const rewritten = readClaudeNativeTranscript(projects, SESSION);
    assert.equal(rewritten.status, "observed");
    assert.equal(rewritten.requests?.requests, 1);
    assert.equal(rewritten.requests?.usage.totalTokens, 5);

    const replaced = file + ".replaced";
    renameSync(file, replaced);
    writeFileSync(file, row("request-three"), { mode: 0o644 });
    assert.equal(readClaudeNativeTranscript(projects, SESSION).requests?.requests, 1);
    const duplicate = path.join(projects, "-different-project");
    mkdirSync(duplicate);
    writeFileSync(path.join(duplicate, `${SESSION}.jsonl`), row("duplicate"));
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
    assert.equal(readClaudeNativeTranscript(projects, "../escape").status, "unavailable");
});

test("incremental snapshots defer an unfinished JSONL tail and fold it once when completed", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-incremental-tail-"));
    const { projects, file } = fixture(home.path);
    writeFileSync(file, row(), { mode: 0o644 });
    appendFileSync(file, row("request-two").slice(0, -1));
    const partial = readClaudeNativeTranscript(projects, SESSION);
    assert.equal(partial.status, "partial");
    assert.equal(partial.requests?.requests, 1);
    assert.equal(partial.requests?.usage.totalTokens, null);

    appendFileSync(file, "\n");
    const complete = readClaudeNativeTranscript(projects, SESSION);
    assert.equal(complete.status, "observed");
    assert.equal(complete.requests?.requests, 2);
    assert.equal(complete.requests?.usage.totalTokens, 10);
});

test("incomplete and oversized JSONL lines cannot claim complete snapshot evidence", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-partial-"));
    const { projects, file } = fixture(home.path);
    writeFileSync(file, row() + "x".repeat(1024 * 1024 + 1) + "\n" + row("second") + '{"incomplete":');
    const partial = readClaudeNativeTranscript(projects, SESSION);
    assert.equal(partial.status, "partial");
    assert.equal(partial.requests?.requests, 2);
    assert.equal(partial.requests?.usage.totalTokens, null);
    assert.equal(partial.requests?.usage.input.tokens, 4);
});

test("snapshot byte cap keeps verified prefix evidence partial", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-byte-cap-"));
    const { projects, file } = fixture(home.path);
    writeFileSync(file, row());
    truncateSync(file, 64 * 1024 * 1024 + 1);
    const result = readClaudeNativeTranscript(projects, SESSION);
    assert.equal(result.status, "partial");
    assert.equal(result.requests?.requests, 1);
    assert.equal(result.requests?.usage.totalTokens, null);
});

test("incomplete bounded directory discovery refuses even an otherwise matching file", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-directory-cap-"));
    const { projects, file } = fixture(home.path);
    writeFileSync(file, row());
    for (let index = 0; index < 1024; index += 1) writeFileSync(path.join(projects, `other-${index}`), "");
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
});

test("private root, owner-only writable directories/files, hardlinks and symlinks fail closed", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-unsafe-"));
    const { projects, project, file } = fixture(home.path);
    writeFileSync(file, row(), { mode: 0o644 });
    chmodSync(projects, 0o755);
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
    chmodSync(projects, 0o700);
    chmodSync(project, 0o777);
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
    chmodSync(project, 0o755);
    chmodSync(file, 0o666);
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
    chmodSync(file, 0o644);
    const moved = path.join(home.path, "other-file");
    renameSync(file, moved);
    linkSync(moved, file);
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
    renameSync(file, file + ".hardlink");
    symlinkSync(moved, file);
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
});

test("a redirected project directory cannot grant access to an otherwise private file", posixOnly, () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-redirect-"));
    const { projects, project, file } = fixture(home.path);
    writeFileSync(file, row());
    const outside = path.join(home.path, "outside");
    renameSync(project, outside);
    symlinkSync(outside, project);
    assert.equal(readClaudeNativeTranscript(projects, SESSION).status, "unavailable");
});

function observedEvent(id = ID, clientSurface = "claude_code") {
    return (
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp: AT,
            thread: id,
            outcome: "start",
            clientSurface
        }) + "\n"
    );
}

test("whole observed Claude-native root report alone receives transcript evidence, not scoped or managed reports", posixOnly, async () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-report-"));
    const { projects, file } = fixture(home.path);
    writeFileSync(file, row());
    const log = path.join(home.path, "router.log");
    writeFileSync(log, observedEvent());
    const options = {
        id: ID,
        codexHome: home.path,
        routerLog: log,
        claudeProjectsRoot: projects,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    };
    const unobserved = await buildSessionDiagnosticsReport({ ...options, routerLog: path.join(home.path, "missing-router.log") });
    assert.equal(unobserved.nativeSession?.transcript, undefined);
    const report = await buildSessionDiagnosticsReport(options);
    assert.equal(sessionDiagnosticsReportSchema.safeParse(report).success, true);
    assert.equal(report.rootSessionId, ID);
    assert.equal(report.nativeSession?.transcript?.requests?.usage.totalTokens, 5);
    assert.equal(report.aggregates.totalTokens, 0);
    assert.equal(report.aggregates.routerRequests, 0);
    assert.equal(report.aggregates.nativeUsage?.coverage, "observed");
    assert.deepEqual(report.aggregates.nativeUsage?.sources, ["claude_project_transcript"]);
    assert.equal(report.aggregates.nativeUsage?.requests, 1);
    assert.equal(report.aggregates.nativeUsage?.usage.totalTokens, 5);
    assert.equal(report.router.length, 0);
    assert.equal(report.threads.length, 0);
    const text = renderSessionDiagnosticsReport(report);
    assert.match(text, /Claude Desktop transcript evidence: observed/u);
    assert.match(text, /provider requests=1/u);
    assert.match(text, /native tokens coverage=observed total=5/u);
    assert.doesNotMatch(text, /Native transcript and per-turn diagnostics not observed|fixture raw/u);
    assert.doesNotMatch(JSON.stringify(report), /fixture raw|request-one|message-request|fixture-workspace/u);
    assert.deepEqual((await buildSessionDiagnosticsReport({ ...options, id: SESSION })).nativeSession?.transcript, report.nativeSession?.transcript);
    assert.equal((await buildSessionDiagnosticsReport({ ...options, threadId: ID })).nativeSession?.transcript, undefined);
    assert.equal((await buildSessionDiagnosticsReport({ ...options, threadId: ID })).aggregates.nativeUsage?.coverage, "unavailable");
    assert.equal((await buildSessionDiagnosticsReport({ ...options, threadId: ID })).aggregates.nativeUsage?.usage.totalTokens, null);
    assert.equal(
        (
            await buildSessionDiagnosticsReport({
                ...options,
                taskScope: {
                    taskId: "fixture-task",
                    parentSessionId: "fixture-parent",
                    workerSession: ID,
                    startedAt: AT,
                    endedAt: AT,
                    sharedWorker: false
                }
            })
        ).nativeSession?.transcript,
        undefined
    );

    // Same UUID observed by a second host makes the raw alias ambiguous.
    appendFileSync(log, observedEvent(`native:antigravity_ide:${SESSION}`, "antigravity_ide"));
    assert.equal((await buildSessionDiagnosticsReport({ ...options, id: SESSION })).nativeSession?.transcript, undefined);
    assert.equal((await buildSessionDiagnosticsReport({ ...options, id: `native:antigravity_ide:${SESSION}` })).nativeSession?.transcript, undefined);
    const run = path.join(home.path, "run");
    mkdirSync(run, { mode: 0o700 });
    writeFileSync(
        path.join(run, "acp-pins.json"),
        JSON.stringify({
            schema: "autodev-acp-pins-v1",
            pid: process.pid,
            updatedAt: AT,
            pins: [
                {
                    sessionId: "managed-session",
                    parentSessionId: null,
                    acpSessionId: SESSION,
                    role: "worker",
                    provider: "anthropic",
                    model: "fixture-model",
                    reasoningEffort: null,
                    transport: "acp",
                    cwd: home.path,
                    createdAt: AT,
                    updatedAt: AT,
                    closedAt: null
                }
            ]
        }),
        { mode: 0o600 }
    );
    assert.equal((await buildSessionDiagnosticsReport(options)).nativeSession?.transcript, undefined);
    assert.equal((await buildSessionDiagnosticsReport({ ...options, id: "managed-session" })).nativeSession?.transcript, undefined);
});

test("session report and CLI text expose redacted per-turn segments without mixing into managed rollups", posixOnly, async () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-project-turns-report-"));
    const { projects, file } = fixture(home.path);
    const t0 = "2026-12-27T03:00:00.000Z";
    const t1 = "2026-12-27T03:00:05.000Z";
    const t2 = "2026-12-27T03:01:00.000Z";
    const t3 = "2026-12-27T03:01:10.000Z";
    const lines = [
        JSON.stringify({
            type: "user",
            sessionId: SESSION,
            entrypoint: "claude-desktop",
            isSidechain: false,
            timestamp: t0,
            version: "2.1.358",
            uuid: "private-user-turn-1",
            turnOrigin: "human",
            message: { content: SECRET }
        }),
        JSON.stringify({
            type: "assistant",
            sessionId: SESSION,
            entrypoint: "claude-desktop",
            isSidechain: false,
            timestamp: t1,
            version: "2.1.358",
            requestId: "private-req-turn-1",
            message: {
                id: "private-msg-turn-1",
                model: "claude-sonnet-4-6",
                stop_reason: "end_turn",
                usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 15 },
                content: [
                    { type: "tool_use", id: "toolu_secret_1", name: "Read", input: { file_path: SECRET } },
                    { type: "tool_use", id: "toolu_secret_2", name: "mcp__private_srv__private_op", input: { body: SECRET } }
                ]
            }
        }),
        JSON.stringify({
            type: "user",
            sessionId: SESSION,
            entrypoint: "claude-desktop",
            isSidechain: false,
            timestamp: t2,
            version: "2.1.358",
            uuid: "private-user-turn-2",
            turnOrigin: "host_synthetic",
            message: { content: SECRET }
        }),
        JSON.stringify({
            type: "assistant",
            sessionId: SESSION,
            entrypoint: "claude-desktop",
            isSidechain: false,
            timestamp: t3,
            version: "2.1.358",
            requestId: "private-req-turn-2",
            provider: "anthropic",
            message: {
                id: "private-msg-turn-2",
                model: "claude-opus-4-6",
                stop_reason: "end_turn",
                usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
                content: []
            }
        })
    ];
    writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o644 });
    const log = path.join(home.path, "router.log");
    writeFileSync(log, observedEvent());
    const report = await buildSessionDiagnosticsReport({
        id: ID,
        codexHome: home.path,
        routerLog: log,
        claudeProjectsRoot: projects,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });
    assert.equal(sessionDiagnosticsReportSchema.safeParse(report).success, true);
    assert.equal(report.aggregates.totalTokens, 0);
    assert.equal(report.aggregates.turnsTotal, 0);
    assert.equal(report.aggregates.routerRequests, 0);
    assert.equal(report.aggregates.nativeUsage?.coverage, "observed");
    assert.equal(report.aggregates.nativeUsage?.turnsObserved, 2);
    assert.equal(report.aggregates.nativeUsage?.requests, 2);
    assert.equal(report.aggregates.nativeUsage?.usage.totalTokens, 50);
    assert.equal(report.aggregates.nativeUsage?.usage.input.tokens, 10);
    assert.equal(report.aggregates.nativeUsage?.usage.cacheReadInput.tokens, 20);
    assert.equal(report.aggregates.nativeUsage?.usage.cacheCreationInput.tokens, 5);
    assert.equal(report.aggregates.nativeUsage?.usage.output.tokens, 15);
    assert.equal(report.nativeSession?.transcript?.turns?.coverage, "observed");
    assert.equal(report.nativeSession?.transcript?.turns?.segments.length, 2);

    const text = renderSessionDiagnosticsReport(report);
    assert.match(text, /per-turn segments coverage=observed starts=2 shown=2/u);
    assert.match(
        text,
        /turn #1 origin=human boundary=ended_by_next_start started=2026-12-27T03:00:00\.000Z window=2026-12-27T03:00:05\.000Z→2026-12-27T03:00:05\.000Z provider=- models=claude-sonnet-4-6 requests=1 \(ok=1 err=0 unk=0\) tokens=50 \(observed\) ops=2 \(observed file_read=1 mcp=1\)/u
    );
    assert.match(
        text,
        /turn #2 origin=host_synthetic boundary=open started=2026-12-27T03:01:00\.000Z window=2026-12-27T03:01:10\.000Z→2026-12-27T03:01:10\.000Z provider=anthropic models=claude-opus-4-6 requests=1 \(ok=1 err=0 unk=0\) tokens=0 \(observed\) ops=0 \(observed\)/u
    );
    assert.doesNotMatch(
        `${text}\n${JSON.stringify(report)}`,
        /fixture raw|private-user-turn|private-req-turn|private-msg-turn|toolu_secret|private_srv|private_op/u
    );
});

test("session aggregates.nativeUsage distinguishes observed-zero, partial, and unavailable native transcripts", posixOnly, async () => {
    using home = mkdtempDisposableSync(path.join(tmpdir(), "native-usage-states-"));
    const { projects, file } = fixture(home.path);
    const log = path.join(home.path, "router.log");
    writeFileSync(log, observedEvent());
    const baseOptions = {
        id: ID,
        codexHome: home.path,
        routerLog: log,
        claudeProjectsRoot: projects,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    };

    // Unavailable when transcript file is absent.
    const unavailableReport = await buildSessionDiagnosticsReport(baseOptions);
    assert.equal(sessionDiagnosticsReportSchema.safeParse(unavailableReport).success, true);
    assert.equal(unavailableReport.aggregates.nativeUsage?.coverage, "unavailable");
    assert.equal(unavailableReport.aggregates.nativeUsage?.usage.totalTokens, null);
    assert.equal(unavailableReport.aggregates.nativeUsage?.usage.input.tokens, null);

    // Observed-zero when all four token components are explicitly zero in a complete snapshot.
    writeFileSync(
        file,
        JSON.stringify({
            type: "assistant",
            sessionId: SESSION,
            entrypoint: "claude-desktop",
            isSidechain: false,
            timestamp: AT,
            version: "2.1.358",
            requestId: "req-zero",
            message: {
                id: "msg-zero",
                stop_reason: "end_turn",
                usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
            }
        }) + "\n",
        { mode: 0o644 }
    );
    const zeroReport = await buildSessionDiagnosticsReport(baseOptions);
    assert.equal(sessionDiagnosticsReportSchema.safeParse(zeroReport).success, true);
    assert.equal(zeroReport.aggregates.nativeUsage?.coverage, "observed");
    assert.equal(zeroReport.aggregates.nativeUsage?.usage.totalTokens, 0);
    assert.equal(zeroReport.aggregates.nativeUsage?.usage.input.tokens, 0);

    // Partial when an incomplete trailing JSONL line prevents complete snapshot coverage.
    appendFileSync(file, '{"incomplete":');
    const partialReport = await buildSessionDiagnosticsReport(baseOptions);
    assert.equal(sessionDiagnosticsReportSchema.safeParse(partialReport).success, true);
    assert.equal(partialReport.aggregates.nativeUsage?.coverage, "partial");
    assert.equal(partialReport.aggregates.nativeUsage?.usage.totalTokens, null);
    assert.equal(partialReport.aggregates.nativeUsage?.usage.input.tokens, 0);
});
