import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { agentActivity, createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import { nativeHookObservation, transcriptServing } from "../src/hooks/native-session.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { RouterEventRecorder, setDefaultRouterEventRecorder } from "../src/router/events.ts";
import { didHandleObservationRoute } from "../src/router/observation-routes.ts";
import { UsageTracker } from "../src/router/usage.ts";
import { localAdmissionPaths, mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import {
    NATIVE_SESSION_EVENTS_PATH,
    nativeSessionIdentity,
    nativeSessionObservationSchema,
    observedProjectId
} from "../src/shared/native-session-observation.ts";

const nativeWorkspace = mkdtempSync(path.join(tmpdir(), "autodev-native-workspace-"));
const nativeProjectId = observedProjectId(nativeWorkspace);
test.after(() => rmSync(nativeWorkspace, { recursive: true, force: true }));

const input = JSON.stringify({
    session_id: "session-123",
    cwd: nativeWorkspace,
    model: "fixture-model",
    agent_type: "worker",
    prompt: "must not be retained"
});

test("native lifecycle hook projects only bounded observation fields and excludes managed sessions", () => {
    const claude = nativeHookObservation(input, "start", { CLAUDECODE: "1" }, []);
    assert.deepEqual(claude, {
        client: "claude_code",
        sessionId: "session-123",
        event: "start",
        model: "fixture-model",
        // The payload names no transcript, so no provider is reported.
        provider: null,
        workspace: nativeProjectId
    });
    assert.equal(nativeSessionIdentity(claude!), "native:claude_code:session-123");
    assert.equal(nativeHookObservation(input, "start", {}, []), null);
    assert.equal(
        nativeHookObservation(
            input,
            "start",
            {
                CLAUDECODE: "1",
                AUTODEV_SESSION_ID: "managed-session",
                AUTODEV_AGENT_ROLE: "worker"
            },
            []
        ),
        null
    );
    assert.equal(
        nativeHookObservation(
            input,
            "start",
            {
                CLAUDECODE: "1",
                AUTODEV_SESSION_ID: "managed-session"
            },
            []
        ),
        null
    );
    const minimax = nativeHookObservation(input, "start", {}, ["--client=mcode"]);
    assert.equal(minimax?.client, "minimax_code");
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...claude,
            role: "orchestrator"
        }).success,
        false
    );
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...claude,
            sessionId: "../private"
        }).success,
        false
    );
});

test("Antigravity IDE lifecycle hooks report the host conversation UUID", () => {
    const sessionId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
    const payload = (hookEventName: "SessionStart" | "Stop") =>
        JSON.stringify({
            hookEventName,
            conversationId: sessionId,
            cwd: nativeWorkspace,
            artifactDirectoryPath: `/home/test/.gemini/antigravity-ide/brain/${sessionId}`
        });

    const start = nativeHookObservation(payload("SessionStart"), "start", {}, []);
    assert.deepEqual(start, {
        client: "antigravity_ide",
        sessionId,
        event: "start",
        model: null,
        provider: null,
        workspace: nativeProjectId
    });
    assert.equal(nativeSessionObservationSchema.safeParse(start).success, true);
    assert.equal(nativeSessionIdentity(start!), `native:antigravity_ide:${sessionId}`);

    const stop = nativeHookObservation(payload("Stop"), "stop", {}, []);
    assert.equal(stop?.client, "antigravity_ide");
    assert.equal(stop?.sessionId, sessionId);
    assert.equal(stop?.event, "stop");
});

test("a hook reads the host's own transcript for the served model and provider", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-transcript-"));
    const transcript = path.join(directory.path, "session.jsonl");
    writeFileSync(
        transcript,
        [
            JSON.stringify({ type: "assistant", message: { model: "older-model" } }),
            JSON.stringify({
                type: "api-request-route",
                provider: "anthropic",
                credential: "login"
            }),
            JSON.stringify({ type: "user", message: { content: "hi" } }),
            JSON.stringify({
                type: "assistant",
                message: { model: "claude-opus-5-5" }
            }),
            "{ truncated"
        ].join("\n")
    );
    assert.deepEqual(transcriptServing(transcript), {
        model: "claude-opus-5-5",
        provider: "anthropic"
    });
    // The prompt payload names no model, so the transcript supplies it.
    const observation = nativeHookObservation(
        JSON.stringify({
            session_id: "session-456",
            cwd: "/tmp/project",
            transcript_path: transcript
        }),
        "prompt",
        { CLAUDECODE: "1" },
        []
    );
    assert.equal(observation?.model, "claude-opus-5-5");
    assert.equal(observation?.provider, "anthropic");
    // A relative path or a missing file is not read and reports nothing.
    assert.deepEqual(transcriptServing("session.jsonl"), {
        model: null,
        provider: null
    });
    assert.deepEqual(transcriptServing(path.join(directory.path, "missing.jsonl")), { model: null, provider: null });
});

test("native transcript observation refuses redirected file leaves and nonregular files", { skip: process.platform === "win32" }, () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-transcript-"));
    const transcript = path.join(directory.path, "other-session.jsonl");
    const link = path.join(directory.path, "redirected.jsonl");
    const folder = path.join(directory.path, "folder.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { model: "other-session-model" } }));
    symlinkSync(transcript, link);
    mkdirSync(folder);
    const unavailable = { model: null, provider: null };
    assert.equal(transcriptServing(transcript).model, "other-session-model");
    assert.deepEqual(transcriptServing(link), unavailable);
    assert.deepEqual(transcriptServing(folder), unavailable);
});

test("a FIFO-shaped transcript path cannot block native lifecycle observation", { skip: process.platform === "win32" }, () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-transcript-"));
    const fifo = path.join(directory.path, "session.jsonl");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const entrypoint = new URL("../src/hooks/native-session.ts", import.meta.url).href;
    const script =
        "import { transcriptServing } from " + JSON.stringify(entrypoint) + "; console.log(JSON.stringify(transcriptServing(process.argv[1])));";
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, fifo], { timeout: 10_000, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { model: null, provider: null });
});

test("a host's declared client marker names the client it projects for", () => {
    assert.equal(nativeHookObservation(input, "start", {}, ["--client=mcode"])?.client, "minimax_code");
    // A declaration outranks the launch environment: it names the host the
    // projection was written for.
    assert.equal(nativeHookObservation(input, "start", { CLAUDECODE: "1" }, ["--client=mcode"])?.client, "minimax_code");
    // An unrecognised marker names no client rather than guessing one.
    assert.equal(nativeHookObservation(input, "start", {}, ["--client=unknown"])?.client ?? null, null);
});

test("Copilot CLI lifecycle payloads produce content-free native session observations", () => {
    const observation = nativeHookObservation(
        JSON.stringify({
            sessionId: "copilot-session-123",
            cwd: nativeWorkspace,
            prompt: "private prompt text"
        }),
        "prompt",
        {},
        ["--client=copilot_cli"]
    );
    assert.deepEqual(observation, {
        client: "copilot_cli",
        sessionId: "copilot-session-123",
        event: "prompt",
        model: null,
        provider: null,
        workspace: nativeProjectId
    });
    assert.equal(JSON.stringify(observation).includes("private prompt text"), false);
    assert.equal(nativeSessionIdentity(observation!), "native:copilot_cli:copilot-session-123");
});

test("Copilot CLI lifecycle observations appear in the shared live-session view", () => {
    const tracker = createAgentActivityTracker();
    const usage = new UsageTracker({ activityTracker: tracker });
    const sessionId = "copilot-session-456";
    const observe = (event: "start" | "prompt" | "stop" | "end") => {
        const eventPayload = {
            start: { source: "new", initialPrompt: "not retained" },
            prompt: { prompt: "not retained" },
            stop: {
                transcriptPath: "/workspace/copilot-project/transcript.jsonl",
                stopReason: "end_turn"
            },
            end: { reason: "complete" }
        }[event];
        const observation = nativeHookObservation(
            JSON.stringify({
                sessionId,
                cwd: nativeWorkspace,
                ...eventPayload
            }),
            event,
            {},
            ["--client=copilot_cli"]
        );
        assert.ok(observation);
        tracker.observeNativeSession(observation);
        return nativeSessionIdentity(observation);
    };

    const identity = observe("prompt");
    const row = usage.listLiveSessions()?.identitiesObserved.find((item) => item.sessionId === identity);
    assert.equal(row?.clientSurface, "copilot_cli");
    assert.equal(row?.state, "active");
    assert.equal(tracker.getRecord(identity!)?.workspace, nativeProjectId);
    assert.equal(tracker.getRecord(identity!)?.model, null);
    observe("stop");
    assert.equal(tracker.getState(identity!), "user_wait");
    observe("end");
    assert.equal(tracker.getState(identity!), "finished");
});

test("standalone sessions share the live projection without becoming managed requests", () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const claude = nativeHookObservation(input, "start", { CLAUDECODE: "1" }, [])!;
    const minimax = nativeHookObservation(input, "start", {}, ["--client=mcode"])!;
    tracker.observeNativeSession(claude);
    tracker.observeNativeSession(minimax);
    assert.deepEqual(
        usage.listLiveSessions(now)?.identitiesObserved.map((row) => [row.clientSurface, row.state, row.provider, row.role]),
        [
            ["claude_code", "user_wait", null, null],
            ["minimax_code", "user_wait", null, null]
        ]
    );
    now += 1;
    tracker.observeNativeSession({ ...claude, event: "prompt", model: null });
    const id = nativeSessionIdentity(claude)!;
    assert.equal(tracker.getRecord(id)?.model, "fixture-model");
    assert.equal(tracker.getState(id), "active");
    tracker.observeNativeSession({ ...claude, event: "stop" });
    assert.equal(tracker.getState(id), "user_wait");
    tracker.observeNativeSession({ ...claude, event: "end" });
    assert.equal(tracker.getState(id), "finished");
    tracker.observeNativeSession({ ...claude, event: "stop" });
    assert.equal(tracker.getState(id), "finished");
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 1);
    now += 100;
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 0);
    tracker.observeNativeSession({ ...claude, event: "start" });
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 1);
});

test("external ChatGPT tool activity is correlated across overlapping calls, isolated and TTL-bound", async () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const events: string[] = [];
    const observer = createChatgptSessionObserver(async (observation) => {
        events.push(observation.event);
        tracker.observeNativeSession(nativeSessionObservationSchema.parse(observation));
    });
    const key = "a".repeat(24);
    const first = observer.begin(key)!;
    const second = observer.begin(key)!;
    const other = observer.begin("b".repeat(24))!;
    assert.equal(observer.begin("raw-private-identifier"), undefined);
    await setImmediate();
    assert.equal(first.sessionId, "native:chatgpt:" + key);
    assert.equal(second.sessionId, first.sessionId);
    assert.notEqual(other.sessionId, first.sessionId);
    const row = usage.listLiveSessions(now)?.identitiesObserved.find((candidate) => candidate.sessionId === first.sessionId);
    assert.equal(row?.provider, "opencli-chatgpt");
    assert.equal(row?.clientSurface, "chatgpt");
    assert.equal(row?.state, "active");
    assert.equal(row?.model, null);
    first.finish();
    first.finish();
    await setImmediate();
    assert.equal(tracker.getState(first.sessionId), "active");
    second.finish();
    await setImmediate();
    assert.equal(tracker.getState(first.sessionId), "user_wait");
    assert.equal(tracker.getState(other.sessionId), "active");
    other.finish();
    await setImmediate();
    assert.deepEqual(events, ["tool_start", "tool_start", "tool_stop", "tool_stop"]);
    now += 100;
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 0);
    const resumed = observer.begin(key)!;
    await setImmediate();
    assert.equal(tracker.getState(resumed.sessionId), "active");
    resumed.finish();
    await setImmediate();
});

test("ChatGPT workspace observations preserve ordering, enrich overlapping calls, and follow explicit switches", async () => {
    const tracker = createAgentActivityTracker();
    const events: Array<[string, string | null]> = [];
    const observer = createChatgptSessionObserver(async (observation) => {
        const validated = nativeSessionObservationSchema.parse(observation);
        events.push([validated.event, validated.workspace]);
        tracker.observeNativeSession(validated);
    });
    const key = "c".repeat(24);
    const control = observer.begin(key)!;
    const admitted = observer.begin(key, "AutoDev")!;
    await setImmediate();
    assert.equal(tracker.getRecord(admitted.sessionId)?.workspace, "AutoDev");
    admitted.finish();
    control.finish();
    await setImmediate();
    const racing = observer.begin(key, "RacingGame")!;
    await setImmediate();
    assert.equal(racing.sessionId, admitted.sessionId);
    assert.equal(tracker.getRecord(racing.sessionId)?.workspace, "RacingGame");
    racing.finish();
    await setImmediate();
    const invalid = observer.begin("d".repeat(24), "/private/project")!;
    invalid.finish();
    await setImmediate();
    assert.deepEqual(events, [
        ["tool_start", null],
        ["tool_start", "AutoDev"],
        ["tool_stop", "AutoDev"],
        ["tool_start", "RacingGame"],
        ["tool_stop", "RacingGame"],
        ["tool_start", null],
        ["tool_stop", null]
    ]);
});

test("a verified binding snapshot clears unknown project and prevents bare overlapping heartbeats restoring it", async () => {
    const tracker = createAgentActivityTracker();
    const key = "e".repeat(24);
    const { promise: firstPosted, resolve: releaseFirst } = Promise.withResolvers<void>();
    const observer = createChatgptSessionObserver(async (observation) => {
        if (observation.workspace === "original" && observation.event === "tool_start") await firstPosted;
        tracker.observeNativeSession(nativeSessionObservationSchema.parse(observation));
    });
    const original = observer.begin(key, "original", { role: "orchestrator", session: "binding-original" })!;
    const changed = observer.begin(key, null, { role: "orchestrator", session: "binding-unknown" })!;
    const heartbeat = observer.begin(key, "original")!;
    original.finish();
    changed.finish();
    heartbeat.finish();
    releaseFirst();
    await setImmediate();
    assert.equal(tracker.getRecord(original.sessionId)?.workspace, null);
    const later = observer.begin(key)!;
    await setImmediate();
    assert.equal(tracker.getRecord(later.sessionId)?.workspace, null);
    later.finish();
    await setImmediate();
    const assigned = observer.begin(key, "next", { role: "orchestrator", session: "binding-next" })!;
    await setImmediate();
    assert.equal(tracker.getRecord(assigned.sessionId)?.workspace, "next");
    assigned.finish();
    await setImmediate();
});

test("ChatGPT observations accept bounded workspace labels but not native lifecycle, model or raw paths", () => {
    const observation = {
        client: "chatgpt",
        sessionId: "a".repeat(24),
        event: "tool_start",
        model: null,
        provider: null,
        workspace: null
    };
    assert.equal(nativeSessionObservationSchema.safeParse(observation).success, true);
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...observation,
            workspace: "project"
        }).success,
        true
    );
    for (const override of [
        { event: "prompt" },
        { event: "end" },
        { model: "gpt-6" },
        { provider: "openai" },
        { workspace: "/private/project" },
        { workspace: "x".repeat(129) },
        { sessionId: "raw" },
        { client: "claude_code" }
    ]) {
        assert.equal(nativeSessionObservationSchema.safeParse({ ...observation, ...override }).success, false);
    }
});

test("authenticated native observations persist the same observed provider as the live session", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-provider-"));
    const key = "a".repeat(64);
    const files = localAdmissionPaths(root.path);
    mkdirSync(mcpGatewayDirectory(root.path), { mode: 0o700 });
    writeFileSync(files.keyFile, key, { mode: 0o600 });
    writeFileSync(files.secretFile, "b".repeat(64), { mode: 0o600 });
    const log = path.join(root.path, "router.log");
    setDefaultRouterEventRecorder(new RouterEventRecorder({ logger: (event) => appendFileSync(log, `${JSON.stringify(event)}\n`) }));
    const server = createServer((request, response) => {
        void didHandleObservationRoute(NATIVE_SESSION_EVENTS_PATH, request, response, {
            codexHome: root.path,
            async readRequestBody(request_) {
                const chunks: Buffer[] = [];
                for await (const chunk of request_) chunks.push(Buffer.from(chunk));
                return Buffer.concat(chunks).toString("utf8");
            },
            recordLiveFeedEvent() {}
        });
    });
    try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const url = `http://127.0.0.1:${address.port}${NATIVE_SESSION_EVENTS_PATH}`;
        const observe = async (sessionId: string, provider: string | null, event: "prompt" | "stop", authorization = key) => {
            const response = await fetch(url, {
                method: "POST",
                headers: { authorization: `Bearer ${authorization}`, "content-type": "application/json" },
                body: JSON.stringify({ client: "claude_code", sessionId, event, model: "fixture-model", provider, workspace: "fixture" })
            });
            return response.status;
        };
        assert.equal(await observe("provider-observed", "anthropic", "prompt"), 200);
        assert.equal(await observe("provider-observed", null, "stop"), 200);
        assert.equal(await observe("provider-unknown", null, "prompt"), 200);
        assert.equal(await observe("provider-forged", "fixture-provider", "prompt", "0".repeat(64)), 401);
        const live = agentActivity.listLiveSessions().identitiesObserved;
        assert.equal(live.find((row) => row.sessionId === "native:claude_code:provider-observed")?.provider, "anthropic");
        assert.equal(live.find((row) => row.sessionId === "native:claude_code:provider-unknown")?.provider, null);
        const events = readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { phase: string; thread: string; provider?: string | null });
        assert.ok(events.every((row) => row.phase === "native_session"));
        assert.deepEqual(
            events.map((row) => [row.thread, row.provider]),
            [
                ["native:claude_code:provider-observed", "anthropic"],
                ["native:claude_code:provider-observed", null],
                ["native:claude_code:provider-unknown", null]
            ]
        );
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        agentActivity.reset();
        setDefaultRouterEventRecorder(null);
    }
});
