import assert from "node:assert/strict";
import {
    appendFileSync,
    lstatSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    realpathSync,
    renameSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { agentActivity, createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import { createNativeTurnHeartbeat } from "../src/agents/native-turn-heartbeat.ts";
import { nativeCodexHookObservation } from "../src/hooks/native-session.ts";
import { RouterEventRecorder, setDefaultRouterEventRecorder } from "../src/router/events.ts";
import { didHandleObservationRoute } from "../src/router/observation-routes.ts";
import { UsageTracker } from "../src/router/usage.ts";
import { CODEX_HOST_ARGUMENT } from "../src/shared/codex-host-argument.ts";
import { localAdmissionPaths, mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { NATIVE_SESSION_EVENTS_PATH, nativeSessionObservationSchema } from "../src/shared/native-session-observation.ts";

const sessionId = "01924ba1-0123-7000-8000-000000000001";
const turnId = "01924ba1-0123-7000-8000-000000000002";
const transcriptPath = "/private/fixture/.codex/sessions/rollout-2026-12-30T00-00-00-" + sessionId + ".jsonl";
const payload = {
    session_id: sessionId,
    turn_id: turnId,
    transcript_path: transcriptPath,
    hook_event_name: "UserPromptSubmit",
    model: "unverified-model",
    provider: "spoofed-provider",
    prompt: "not retained"
};
test("native Codex hook projects only the exact root lifecycle receipt", () => {
    const observation = nativeCodexHookObservation(JSON.stringify(payload), "prompt", {}, [CODEX_HOST_ARGUMENT], 100);
    assert.deepEqual(observation, {
        kind: "codex_root_hook",
        sessionId,
        event: "prompt",
        transcriptPath,
        observedAt: 100,
        turnId,
        workspace: null
    });
    assert.equal(
        nativeCodexHookObservation(
            JSON.stringify({ ...payload, agent_id: "child", agent_type: "explorer" }),
            "prompt",
            {},
            [CODEX_HOST_ARGUMENT],
            100
        ),
        null
    );
    assert.equal(nativeCodexHookObservation(JSON.stringify(payload), "prompt", { AUTODEV_SESSION_ID: "managed" }, [CODEX_HOST_ARGUMENT], 100), null);
    assert.equal(nativeCodexHookObservation(JSON.stringify(payload), "prompt", { AUTODEV_AGENT_ROLE: "worker" }, [CODEX_HOST_ARGUMENT], 100), null);
    assert.equal(nativeCodexHookObservation(JSON.stringify(payload), "prompt", {}, [], 100), null);
    assert.equal(nativeCodexHookObservation(JSON.stringify(payload), "stop", {}, [CODEX_HOST_ARGUMENT], 100), null);
    assert.equal(nativeCodexHookObservation(JSON.stringify({ ...payload, turn_id: undefined }), "prompt", {}, [CODEX_HOST_ARGUMENT], 100), null);
    assert.equal(nativeCodexHookObservation(JSON.stringify({ ...payload, transcript_path: null }), "prompt", {}, [CODEX_HOST_ARGUMENT], 100), null);
});

test("verified Codex lifecycle is ordered by capture time and exact turn, with one raw root identity", () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const receipt = (event: "start" | "prompt" | "stop" | "end", observedAt: number, id?: string, provider: "codex" | null = "codex") =>
        tracker.observeNativeSession(
            nativeSessionObservationSchema.parse({
                client: "codex_desktop",
                sessionId,
                event,
                observedAt,
                ...(id && { turnId: id }),
                provider,
                model: null,
                workspace: null
            })
        );
    assert.ok(receipt("prompt", 100, "turn-one"));
    assert.equal(tracker.getRecord(sessionId)?.role, "orchestrator");
    assert.equal(tracker.getState(sessionId), "active");
    const usage = new UsageTracker({ activityTracker: tracker });
    assert.equal(usage.projectLiveAgents(now).byProvider.codex, 1);
    now++;
    assert.ok(receipt("stop", 101, "turn-one"));
    assert.equal(tracker.getState(sessionId), "user_wait");
    now++;
    assert.equal(receipt("prompt", 102, "turn-one"), null);
    assert.ok(receipt("prompt", 102, "turn-two"));
    now++;
    assert.equal(receipt("stop", 103, "turn-one"), null);
    assert.equal(receipt("start", 99), null);
    assert.equal(tracker.getState(sessionId), "active");
    assert.equal(tracker.listLiveSessions().identitiesObserved.length, 1);
    now++;
    assert.ok(receipt("stop", 104, "turn-two", null));
    assert.equal(tracker.getRecord(sessionId)?.provider, null);
    assert.equal(usage.projectLiveAgents(now).byProvider.codex, undefined);
    now++;
    assert.ok(receipt("end", 105));
    assert.equal(tracker.getState(sessionId), "finished");
    now++;
    assert.equal(receipt("prompt", 103, "late"), null);
    assert.ok(receipt("start", 106));
    now++;
    assert.ok(receipt("prompt", 107, "turn-three"));
    assert.equal(tracker.getState(sessionId), "active");
    now += 51;
    assert.equal(tracker.listLiveSessions().identitiesObserved.length, 0);
    assert.equal(receipt("prompt", 107, "stale"), null);
    const managed = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    managed.beginRequest(sessionId, { sessionId, role: "worker", origin: "subagent", provider: "codex", requestId: "actual-managed" });
    const before = managed.getRecord(sessionId);
    assert.equal(
        managed.observeNativeSession(
            nativeSessionObservationSchema.parse({
                client: "codex_desktop",
                sessionId,
                event: "prompt",
                observedAt: now,
                turnId: "manual-turn",
                provider: "codex",
                model: null,
                workspace: null
            })
        ),
        null
    );
    assert.deepEqual(managed.getRecord(sessionId), before);
});

test("exact terminal receipts dominate reordered prompts and allow another turn at the same timestamp", () => {
    let now = 1000;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 300 });
    const receipt = (event: "prompt" | "stop", id: string, at = now) =>
        tracker.observeNativeSession(
            nativeSessionObservationSchema.parse({
                client: "codex_desktop",
                sessionId,
                event,
                turnId: id,
                observedAt: at,
                provider: event === "stop" ? null : "codex",
                model: null,
                workspace: null
            })
        );
    assert.ok(receipt("stop", "one"));
    assert.equal(receipt("prompt", "one"), null);
    assert.ok(receipt("prompt", "two"));
    assert.equal(receipt("stop", "three"), null, "terminal evidence for a different exact turn cannot stop the current one");
    assert.equal(receipt("prompt", "three"), null, "the delayed start of that stopped ID cannot replace the active turn");
    assert.equal(tracker.getState(sessionId), "active");
    assert.ok(receipt("stop", "two"));
    assert.equal(
        tracker.listObservedTurns().some((turn) => turn.isActive),
        false
    );
    assert.ok(receipt("prompt", "four"));
    assert.equal(receipt("stop", "two"), null);
    assert.equal(tracker.getState(sessionId), "active");
    now += 301;
    assert.equal(receipt("prompt", "four", 1000), null);
});

test("a mirrored canonical activity snapshot cannot republish exact native capacity", () => {
    const tracker = createAgentActivityTracker({ now: () => 1000, ttlMs: 300 });
    const projection = [
        {
            subject: sessionId,
            clientSurface: "codex_desktop" as const,
            provider: "codex" as const,
            workspace: null,
            state: "active" as const,
            startedAt: 900,
            updatedAt: 990,
            ttlMs: 300
        }
    ];
    const published: unknown[] = [];
    tracker.setObservedTurnsListener((turns) => {
        published.push(turns);
    }, false);
    tracker.replaceNativeCodexActivity(projection);
    assert.equal(tracker.getState(sessionId), "active");
    assert.deepEqual(published, []);
    tracker.observeNativeSession(
        nativeSessionObservationSchema.parse({
            client: "chatgpt",
            sessionId: "a".repeat(24),
            event: "tool_start",
            provider: null,
            model: null,
            workspace: null
        })
    );
    assert.deepEqual(published.at(-1), [
        {
            subject: `native:chatgpt:${"a".repeat(24)}`,
            provider: "opencli-chatgpt",
            isActive: true,
            observedAt: 1000,
            expiresAt: 1300
        }
    ]);
    tracker.replaceNativeCodexActivity([]);
    assert.equal(tracker.getState(sessionId), null);
    assert.equal(tracker.getState(`native:chatgpt:${"a".repeat(24)}`), "active");
});

test("observed turns are published on every change, under the managed session a conversation belongs to", () => {
    let now = 1000;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 300 });
    const published: unknown[] = [];
    tracker.setObservedTurnsListener((turns) => {
        published.push(turns);
    });
    const observe = (fields: Record<string, unknown>, managedSubject: string | null = null) =>
        tracker.observeNativeSession(nativeSessionObservationSchema.parse({ model: null, workspace: null, ...fields }), managedSubject);
    const codex = { client: "codex_desktop", sessionId, provider: "codex" };
    observe({ ...codex, event: "prompt", observedAt: 990, turnId: "one" });
    const active = { subject: sessionId, provider: "codex", isActive: true, observedAt: 990, expiresAt: 1290 };
    assert.deepEqual(published.at(-1), [active]);
    now = 1100;
    tracker.touch(sessionId);
    assert.deepEqual(published.at(-1), [{ ...active, expiresAt: 1400 }], "renewal extends the turn without reordering it");
    observe({ ...codex, event: "stop", observedAt: 1100, turnId: "one" });
    assert.deepEqual(published.at(-1), [{ ...active, isActive: false, observedAt: 1100, expiresAt: 1400 }]);
    now = 1500;
    observe({ client: "chatgpt", sessionId: "a".repeat(24), event: "tool_start", provider: null }, "managed-worker");
    assert.deepEqual(published.at(-1), [
        { subject: "managed-worker", provider: "opencli-chatgpt", isActive: true, observedAt: 1500, expiresAt: 1800 }
    ]);
    const count = published.length;
    tracker.beginRequest("managed", { sessionId: "managed", provider: "codex", requestId: "one" });
    tracker.touch("managed");
    assert.equal(published.length, count, "managed work already holds a reservation");
});

test("a turn longer than the activity TTL stays live only while its own rollout grows", () => {
    using fixture = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-codex-heartbeat-"));
    const file = path.join(fixture.path, "rollout-fixture-" + sessionId + ".jsonl");
    let now = 1000;
    const wroteAt = (milliseconds: number) => utimesSync(file, milliseconds / 1000, milliseconds / 1000);
    writeFileSync(file, "header");
    wroteAt(now);
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 300 });
    const heartbeat = createNativeTurnHeartbeat(tracker, { intervalMs: 60_000, now: () => now });
    const prompt = (turn: string) => {
        tracker.observeNativeSession(
            nativeSessionObservationSchema.parse({
                client: "codex_desktop",
                sessionId,
                event: "prompt",
                observedAt: now,
                turnId: turn,
                provider: "codex",
                model: null,
                workspace: null
            })
        );
        const stat = lstatSync(file, { bigint: true });
        heartbeat.follow(sessionId, file, { dev: String(stat.dev), ino: String(stat.ino) });
    };
    const usage = new UsageTracker({ activityTracker: tracker });
    try {
        prompt("long-turn");
        for (let step = 0; step < 10; step++) {
            now += 200;
            wroteAt(now);
            heartbeat.beat();
            assert.equal(usage.projectLiveAgents(now).byProvider.codex, 1);
        }
        now += 200;
        heartbeat.beat();
        now += 101;
        heartbeat.beat();
        assert.equal(tracker.getState(sessionId), "stale", "beats without file growth never extend a dead turn");
        wroteAt(now);
        heartbeat.beat();
        assert.equal(tracker.getState(sessionId), "stale", "an expired turn is not revived by a later write");

        prompt("replaced-file");
        assert.equal(tracker.getState(sessionId), "active");
        const replacement = file + ".next";
        writeFileSync(replacement, "other");
        renameSync(replacement, file);
        now += 200;
        wroteAt(now);
        heartbeat.beat();
        now += 101;
        assert.equal(tracker.getState(sessionId), "stale", "another file at the same path is no evidence");
    } finally {
        heartbeat.release(sessionId);
    }
});

test("authenticated HTTP intake derives Codex surface and account from the private root, never caller fields", async () => {
    using fixture = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-codex-hook-"));
    const root = realpathSync(fixture.path);
    const files = localAdmissionPaths(root);
    const key = "a".repeat(64);
    mkdirSync(mcpGatewayDirectory(root), { mode: 0o700 });
    writeFileSync(files.keyFile, key, { mode: 0o600 });
    writeFileSync(files.secretFile, "b".repeat(64), { mode: 0o600 });
    const sessions = path.join(root, "sessions");
    mkdirSync(sessions, { mode: 0o700 });
    const file = path.join(sessions, "rollout-fixture-" + sessionId + ".jsonl");
    const meta = {
        id: sessionId,
        originator: "Codex Desktop",
        model_provider: "openai",
        account_scoped: true,
        creator_account_id: "fixture-account"
    };
    const writeHeader = (account: string) =>
        writeFileSync(
            file,
            JSON.stringify({
                type: "session_meta",
                timestamp: "2026-12-30T00:00:00Z",
                payload: { ...meta, creator_account_id: account }
            }) + "\n",
            { mode: 0o600 }
        );
    writeHeader("fixture-account");
    const auth = path.join(root, "auth.json");
    writeFileSync(auth, JSON.stringify({ tokens: { access_token: "test-only", account_id: "fixture-account" } }), { mode: 0o600 });
    const previousHome = process.env.CODEX_HOME;
    const previousAuth = process.env.CODEX_ROUTER_AUTH_FILE;
    process.env.CODEX_HOME = root;
    process.env.CODEX_ROUTER_AUTH_FILE = auth;
    const log = path.join(root, "router.log");
    setDefaultRouterEventRecorder(new RouterEventRecorder({ logger: (event) => appendFileSync(log, JSON.stringify(event) + "\n") }));
    const server = createServer((request, response) => {
        void didHandleObservationRoute(NATIVE_SESSION_EVENTS_PATH, request, response, {
            codexHome: root,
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
        const submit = async (body: unknown, authorization = key) =>
            (
                await fetch(url, {
                    method: "POST",
                    headers: { authorization: `Bearer ${authorization}`, "content-type": "application/json" },
                    body: JSON.stringify(body)
                })
            ).status;
        const receipt = {
            kind: "codex_root_hook",
            sessionId,
            event: "prompt",
            transcriptPath: file,
            observedAt: Date.now(),
            turnId,
            workspace: null
        };
        assert.equal(await submit(receipt, "0".repeat(64)), 401);
        assert.equal(await submit({ ...receipt, provider: "codex" }), 400);
        assert.equal(
            await submit({
                client: "codex_desktop",
                sessionId,
                event: "prompt",
                observedAt: Date.now(),
                turnId,
                provider: "codex",
                model: null,
                workspace: null
            }),
            400
        );
        assert.equal(await submit({ ...receipt, transcriptPath: path.join(root, "missing.jsonl") }), 400);
        assert.equal(await submit(receipt), 200);
        assert.equal(agentActivity.getRecord(sessionId)?.clientSurface, "codex_desktop");
        assert.equal(agentActivity.getRecord(sessionId)?.provider, "codex");
        assert.equal(agentActivity.getRecord(sessionId)?.role, "orchestrator");
        assert.equal(agentActivity.getState(sessionId), "active");
        assert.equal(await submit(receipt), 409);
        writeHeader("other-account");
        assert.equal(await submit({ ...receipt, event: "stop", observedAt: Date.now() }), 200);
        assert.equal(agentActivity.getRecord(sessionId)?.provider, null);
        assert.equal(agentActivity.getState(sessionId), "user_wait");
        const text = readFileSync(log, "utf8");
        assert.ok(!text.includes("fixture-account") && !text.includes("other-account") && !text.includes(file) && !text.includes(turnId));
        const events = text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.deepEqual(
            events.map(({ thread, clientSurface, provider, role, outcome }) => [thread, clientSurface, provider, role, outcome]),
            [
                [sessionId, "codex_desktop", "codex", "orchestrator", "prompt"],
                [sessionId, "codex_desktop", null, "orchestrator", "stop"]
            ]
        );
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        agentActivity.reset();
        setDefaultRouterEventRecorder(null);
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
        if (previousAuth === undefined) delete process.env.CODEX_ROUTER_AUTH_FILE;
        else process.env.CODEX_ROUTER_AUTH_FILE = previousAuth;
    }
});
