import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { recoveryDiagnosticsReportSchema } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createBrowserEnrollmentStore } from "../src/mcp/chatgpt-browser-enrollments.ts";
import { createChatgptConversationAliasStore } from "../src/mcp/chatgpt-conversation-aliases.ts";
import { setRouterStatusSource } from "../src/router/status-client.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { chatgptConversationDigest } from "../src/shared/native-session-observation.ts";
import { makeRequest, responseBody, responseRecorder, withControlApiCredential } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);
const SESSION_ID = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";

interface DiagnosticsFixture {
    readonly codexHome: string;
    readonly cleanup: () => void;
}

function fixture(): DiagnosticsFixture {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-control-diagnostics-"));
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
            line("2026-09-18T21:18:00.100Z", "turn_context", {
                model: "autodev/orchestrator"
            }),
            line("2026-09-18T21:18:00.200Z", "event_msg", {
                type: "task_started",
                turn_id: "t1"
            }),
            line("2026-09-18T21:18:06.000Z", "event_msg", {
                type: "task_complete",
                turn_id: "t1",
                last_agent_message: "done"
            })
        ].join("\n")
    );
    return {
        codexHome,
        cleanup: () => rmSync(codexHome, { recursive: true, force: true })
    };
}

function request(url: string, method = "GET"): IncomingMessage {
    const base = makeRequest(method, url);
    Object.assign(base.headers, {
        host: "127.0.0.1",
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": "diagnostics-test"
    });
    return base;
}

async function call(url: string, codexHome: string, method = "GET"): Promise<ReturnType<typeof responseRecorder>> {
    const response = responseRecorder();
    const queryIndex = url.indexOf("?");
    const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
    await didHandleControlApiRequest(request(url, method), response, pathname, {
        codexHome
    });
    const envelope = responseBody(response);
    if (envelope?.ok === true && typeof envelope.data === "object" && envelope.data !== null) {
        (response as { body: string }).body = JSON.stringify(envelope.data);
    }
    return response;
}

const CREDENTIAL = { token: SERVICE_TOKEN, operators: "diagnostics-test" };

test("the generated operation route requires the Control API credential", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = responseRecorder();
        const unauthenticated = Object.assign(makeRequest("GET", "/control/operations/list-recent-sessions"), {
            headers: {
                host: "127.0.0.1",
                authorization: "Bearer not-the-service-token",
                "x-autodev-actor": "diagnostics-test"
            }
        });
        await withControlApiCredential(CREDENTIAL, () =>
            didHandleControlApiRequest(unauthenticated, response, "/control/operations/list-recent-sessions", { codexHome })
        );
        assert.equal(response.statusCode, 401);
    } finally {
        cleanup();
    }
});

test("an authenticated Control API viewer retains detailed diagnostics read authority", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const viewerCredential = { token: SERVICE_TOKEN, viewers: "diagnostics-test" };
        const [recent, session] = await withControlApiCredential(viewerCredential, async () => [
            await call("/control/operations/list-recent-sessions", codexHome),
            await call(`/control/operations/get-session-diagnostics?sessionId=${SESSION_ID}&offline=true`, codexHome)
        ]);
        assert.equal(recent.statusCode, 200);
        assert.equal(responseBody(recent)?.schema, "autodev-session-recent-v1");
        assert.equal(session.statusCode, 200);
        assert.equal(responseBody(session)?.schema, "autodev-session-diagnostics-v3");
        assert.equal(responseBody(session)?.rootSessionId, SESSION_ID);
    } finally {
        cleanup();
    }
});

test("the Incur recent-sessions operation publishes the canonical schema and default", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/list-recent-sessions", codexHome));
        assert.equal(response.statusCode, 200);
        const body = responseBody(response);
        assert.equal(body?.schema, "autodev-session-recent-v1");
        assert.equal(body?.limit, 50);
        const sessions = body?.sessions as { id: string }[];
        assert.equal(sessions[0]?.id, SESSION_ID);
    } finally {
        cleanup();
    }
});

test("the Incur session-diagnostics operation publishes one session's report", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${SESSION_ID}&offline=true`, codexHome)
        );
        assert.equal(response.statusCode, 200);
        const body = responseBody(response);
        assert.equal(body?.schema, "autodev-session-diagnostics-v3");
        assert.equal(body?.found, true);
        assert.equal(body?.rootSessionId, SESSION_ID);
        assert.equal((body?.threads as unknown[]).length, 1);
    } finally {
        cleanup();
    }
});

test("recovery diagnostics is available through the canonical operation with a default and strict options", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/get-recovery-diagnostics", codexHome));
        assert.equal(response.statusCode, 200);
        const report = responseBody(response);
        assert.ok(report?.summary);
        assert.ok(Array.isArray(report?.xacpxCoordinators));
        assert.ok(Array.isArray(report?.commandLeases));
        assert.ok(report?.specializedTurns);

        const invalidBoolean = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-recovery-diagnostics?dirtyOnly=maybe", codexHome)
        );
        assert.equal(invalidBoolean.statusCode, 400);
        const unknownParameter = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-recovery-diagnostics?unexpected=1", codexHome)
        );
        assert.equal(unknownParameter.statusCode, 400);
    } finally {
        cleanup();
    }
});

test("recovery operation observes both configured roots and retains held recovery guards in dirty-only results", async () => {
    const { codexHome, cleanup } = fixture();
    const runtimeHome = path.join(codexHome, "runtime-home");
    const runtimeRun = path.join(runtimeHome, "run");
    const gatewayRun = path.join(codexHome, "run");
    const previous = process.env.AUTODEV_HOME;
    process.env.AUTODEV_HOME = runtimeHome;
    const runtimeFile = path.join(runtimeRun, "command-same-key.lock");
    const gatewayFile = path.join(gatewayRun, "command-same-key.lock");
    mkdirSync(runtimeRun, { recursive: true, mode: 0o700 });
    mkdirSync(gatewayRun, { recursive: true, mode: 0o700 });
    writeFileSync(runtimeFile, `holder=${process.pid}\nprepared=1\n`, { mode: 0o600 });
    writeFileSync(gatewayFile, `holder=${process.pid}\nprepared=1\n`, { mode: 0o600 });
    const guard = path.join(runtimeRun, "command-same-key.lock.recovery");
    try {
        mkdirSync(guard, { mode: 0o700 });
        const beforeRuntime = readFileSync(runtimeFile);
        const beforeGateway = readFileSync(gatewayFile);
        const read = async (isDirtyOnly: boolean) => {
            const response = await withControlApiCredential(CREDENTIAL, () =>
                call(`/control/operations/get-recovery-diagnostics?dirtyOnly=${String(isDirtyOnly)}`, codexHome)
            );
            assert.equal(response.statusCode, 200);
            const body = responseBody(response);
            assert.equal(
                (body?.summary as { totalCommandLeases?: number } | undefined)?.totalCommandLeases,
                2,
                "both physical command roots must be included"
            );
            assert.equal(
                (body?.summary as { blockedCommandLeases?: number } | undefined)?.blockedCommandLeases,
                1,
                "held recovery guard must remain a blocker"
            );
            assert.ok(body?.commandLeaseRoots, "the response must carry root coverage");
            return recoveryDiagnosticsReportSchema.parse(body);
        };
        const all = await read(false);
        assert.equal(all.summary.totalCommandLeases, 2);
        assert.equal(all.summary.blockedCommandLeases, 1);
        assert.deepEqual(all.commandLeaseRoots, [
            { rootIndex: 1, status: "observed", active: 0, unresolved: 1, notLaunched: 0, settled: 0 },
            { rootIndex: 2, status: "observed", active: 1, unresolved: 0, notLaunched: 0, settled: 0 }
        ]);
        assert.deepEqual(
            all.commandLeases.map(({ rootIndex, state, processEvidence }) => ({ rootIndex, state, processEvidence })),
            [
                { rootIndex: 1, state: "held", processEvidence: "unresolved" },
                { rootIndex: 2, state: "held", processEvidence: "active" }
            ]
        );
        const dirty = await read(true);
        assert.deepEqual(dirty.summary, all.summary);
        assert.deepEqual(dirty.commandLeaseRoots, all.commandLeaseRoots);
        assert.deepEqual(dirty.commandLeases, [all.commandLeases[0]]);
        assert.doesNotMatch(JSON.stringify(dirty.commandLeaseRoots), /runtime-home/u);
        assert.deepEqual(readFileSync(runtimeFile), beforeRuntime);
        assert.deepEqual(readFileSync(gatewayFile), beforeGateway);
    } finally {
        if (existsSync(guard)) rmSync(guard, { recursive: true });
        rmSync(runtimeFile, { force: true });
        rmSync(gatewayFile, { force: true });
        if (previous === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previous;
        cleanup();
    }
});

test("recovery operation distinguishes absent and redirected command state roots without writes", async () => {
    const { codexHome, cleanup } = fixture();
    const runtimeHome = path.join(codexHome, "runtime-home");
    const runtimeRun = path.join(runtimeHome, "run");
    const gatewayRun = path.join(codexHome, "run");
    const redirected = path.join(codexHome, "not-command-state");
    const previous = process.env.AUTODEV_HOME;
    process.env.AUTODEV_HOME = runtimeHome;
    try {
        mkdirSync(redirected);
        writeFileSync(path.join(redirected, "marker"), "untouched");
        symlinkSync(redirected, gatewayRun, "junction");
        const response = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/get-recovery-diagnostics", codexHome));
        assert.equal(response.statusCode, 200);
        const body = responseBody(response);
        assert.ok(body?.commandLeaseRoots, "the response must carry root coverage");
        const report = recoveryDiagnosticsReportSchema.parse(body);
        assert.deepEqual(report.commandLeaseRoots, [
            { rootIndex: 1, status: "absent", active: 0, unresolved: 0, notLaunched: 0, settled: 0 },
            { rootIndex: 2, status: "unreadable", active: 0, unresolved: 0, notLaunched: 0, settled: 0 }
        ]);
        assert.equal(existsSync(runtimeRun), false);
        assert.equal(readFileSync(path.join(redirected, "marker"), "utf8"), "untouched");
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previous;
        cleanup();
    }
});

test("delegated task lookup validates its ID and returns an unresolved outcome for missing evidence", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const unresolved = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-delegated-task-lookup?taskId=task-fc1d24ba-803", codexHome)
        );
        assert.equal(unresolved.statusCode, 200);
        assert.deepEqual(responseBody(unresolved), { status: "unresolved" });

        const invalid = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-delegated-task-lookup?taskId=not-a-task", codexHome)
        );
        assert.equal(invalid.statusCode, 400);
    } finally {
        cleanup();
    }
});

test("an id that matched no rollout is a found:false report, not a 404", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-session-diagnostics?sessionId=01a0b6ff-0000-7000-8000-000000000009&offline=true", codexHome)
        );
        assert.equal(response.statusCode, 200);
        assert.equal(responseBody(response)?.found, false);
    } finally {
        cleanup();
    }
});

test("an invalid session identity is a 400", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-session-diagnostics?sessionId=bad%2Fsession", codexHome)
        );
        assert.equal(response.statusCode, 400);
    } finally {
        cleanup();
    }
});

test("an unknown query parameter is a 400, not a silently ignored one", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/list-recent-sessions?unexpected=1", codexHome));
        assert.equal(response.statusCode, 400);
    } finally {
        cleanup();
    }
});

test("an out-of-range parameter is a 400", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/list-recent-sessions?limit=9999", codexHome));
        assert.equal(response.statusCode, 400);
    } finally {
        cleanup();
    }
});

test("the events and items pages are bounded and paginated", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const response = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${SESSION_ID}&offline=true&includeEvents=true&eventsLimit=1`, codexHome)
        );
        assert.equal(response.statusCode, 200);
        const page = responseBody(response)?.eventsPage as {
            items: unknown[];
            limit: number;
            offset: number;
            hasMore: boolean;
        };
        assert.equal(page.limit, 1);
        assert.equal(page.offset, 0);
        assert.equal(page.items.length <= 1, true);
    } finally {
        cleanup();
    }
});

test("the hook denials and the fleet scan are available as Incur operations", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const hooks = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/list-hook-denials?sinceDays=7", codexHome));
        assert.equal(hooks.statusCode, 200);
        assert.equal(responseBody(hooks)?.schema, "autodev-session-hook-denials-v2");

        const scan = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/get-recent-session-scan?limit=5", codexHome));
        assert.equal(scan.statusCode, 200);
        assert.equal(responseBody(scan)?.schema, "autodev-session-fleet-scan-v2");
    } finally {
        cleanup();
    }
});

const CHATGPT_LOOKUP = "/control/operations/get-chatgpt-conversation-lookup";
const BROWSER_A = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const BROWSER_B = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e";

test("ChatGPT lookup uses only retained challenge-verified identity and rejects ambiguous aliases", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const root = path.join(mcpGatewayDirectory(codexHome), "goals");
        const store = createBrowserEnrollmentStore(root);
        const lookup = (conversationId: string) =>
            withControlApiCredential(CREDENTIAL, () => call(`${CHATGPT_LOOKUP}?${new URLSearchParams({ conversationId })}`, codexHome));
        const begin = (browserConversationId: string) =>
            store.begin({
                browserConversationId,
                openCliSession: "autodev-goal-000000000001",
                contextId: null,
                pageId: "PAGE-LOOKUP"
            });
        const identity = "private-authenticated-platform-identity";
        const key = chatgptConversationDigest(identity);
        const entry = begin(BROWSER_A);
        assert.deepEqual(responseBody(await lookup(BROWSER_A)), { status: "unresolved" });
        assert.ok(store.confirm(entry.challenge, { conversationKey: key, conversationIdentity: identity, role: "orchestrator" }));
        const expected = { status: "resolved", sessionId: `native:chatgpt:${key}` };
        const uppercase = await lookup(BROWSER_A.toUpperCase());
        assert.deepEqual(responseBody(uppercase), expected);
        assert.deepEqual(responseBody(await lookup(BROWSER_B)), { status: "unresolved" });
        store.revoke(entry.enrollment.id, "Tab closed");
        assert.deepEqual(responseBody(await lookup(BROWSER_A)), expected);
        // A second UUID proven against the same platform identity is ambiguous.
        const other = begin(BROWSER_B);
        assert.ok(store.confirm(other.challenge, { conversationKey: key, conversationIdentity: identity, role: "orchestrator" }));
        assert.deepEqual(responseBody(await lookup(BROWSER_A)), { status: "conflict" });
        assert.deepEqual(responseBody(await lookup(BROWSER_B)), { status: "conflict" });
    } finally {
        cleanup();
    }
});

test("ChatGPT lookup refuses malformed input, unauthorized requests and unavailable or inconsistent evidence", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const lookup = (conversationId: string) =>
            withControlApiCredential(CREDENTIAL, () => call(`${CHATGPT_LOOKUP}?${new URLSearchParams({ conversationId })}`, codexHome));
        assert.equal((await lookup("-".repeat(36))).statusCode, 400);
        assert.equal(
            (await lookup(`https://chatgpt.com/c/${BROWSER_A}`)).statusCode,
            200,
            "the canonical operation accepts supported ChatGPT conversation URLs"
        );
        assert.ok(
            (
                await withControlApiCredential(CREDENTIAL, () =>
                    call(`${CHATGPT_LOOKUP}?${new URLSearchParams({ conversationId: BROWSER_A })}`, codexHome, "POST")
                )
            ).statusCode >= 400
        );
        const denied = responseRecorder();
        const unauthorized = request(`${CHATGPT_LOOKUP}?conversationId=${BROWSER_A}`);
        unauthorized.headers.authorization = "Bearer invalid";
        await withControlApiCredential(CREDENTIAL, () => didHandleControlApiRequest(unauthorized, denied, CHATGPT_LOOKUP, { codexHome }));
        assert.equal(denied.statusCode, 401);
        const root = path.join(mcpGatewayDirectory(codexHome), "goals");
        const store = createBrowserEnrollmentStore(root);
        const entry = store.begin({
            browserConversationId: BROWSER_A,
            openCliSession: "autodev-goal-000000000001",
            contextId: null,
            pageId: "PAGE-LOOKUP"
        });
        const identity = "private-inconsistent-identity";
        assert.ok(store.confirm(entry.challenge, { conversationKey: "0".repeat(24), conversationIdentity: identity, role: "orchestrator" }));
        const inconsistent = await lookup(BROWSER_A);
        assert.equal(inconsistent.statusCode, 503);
        assert.doesNotMatch(inconsistent.body, /private-inconsistent-identity/u);
        writeFileSync(path.join(root, "browser-tabs.json"), JSON.stringify({ version: 99, enrollments: [] }), { mode: 0o600 });
        assert.equal((await lookup(BROWSER_A)).statusCode, 503);
    } finally {
        cleanup();
    }
});

test("the live router status is read in-process, not over loopback", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        setRouterStatusSource(() => ({
            agents: { canonicalLiveCount: 3, byState: { running: 3 } },
            providers: {}
        }));
        const response = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${SESSION_ID}`, codexHome)
        );
        assert.equal(response.statusCode, 200);
        const live = responseBody(response)?.live as {
            router: { reachable: boolean; canonicalLiveCount: number | null };
        } | null;
        assert.equal(live?.router.reachable, true);
        assert.equal(live?.router.canonicalLiveCount, 3);
    } finally {
        setRouterStatusSource(null);
        cleanup();
    }
});

test("ChatGPT lookup uses durable verified aliases independently of goal-tab enrollments and supports managed OpenCLI mappings", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const lookup = (uuid: string) => withControlApiCredential(CREDENTIAL, () => call(`${CHATGPT_LOOKUP}?conversationId=${uuid}`, codexHome));
        const gatewayDirectory = mcpGatewayDirectory(codexHome);
        const aliases = createChatgptConversationAliasStore(gatewayDirectory);
        const key = chatgptConversationDigest("ordinary-chatgpt-session-identity");

        // Diagnostics-only challenge verification persists an alias without creating any goal-tab enrollment.
        const verification = aliases.beginVerification(BROWSER_A);
        assert.deepEqual(responseBody(await lookup(BROWSER_A)), { status: "unresolved" });
        const confirmed = aliases.confirmVerification(verification.challenge, { conversationKey: key, role: "orchestrator" });
        assert.ok(confirmed);
        assert.equal(confirmed.provenance, "diagnostics_verification");
        assert.deepEqual(responseBody(await lookup(BROWSER_A)), { status: "resolved", sessionId: `native:chatgpt:${key}` });
        assert.equal(createBrowserEnrollmentStore(path.join(gatewayDirectory, "goals")).list().length, 0);

        // Verified managed OpenCLI ChatGPT conversation mappings also resolve cleanly.
        const runDirectory = path.join(codexHome, "run");
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        const managedSessionId = "01a1b8f6-4440-7213-aec6-9d0f72acb3a7";
        writeFileSync(
            path.join(runDirectory, "opencli-conversations.json"),
            JSON.stringify({
                schema: "autodev-opencli-conversations-v1",
                entries: [[`chatgpt:${managedSessionId}:${"b".repeat(64)}`, BROWSER_B]]
            }),
            { mode: 0o600 }
        );
        assert.deepEqual(responseBody(await lookup(BROWSER_B)), { status: "resolved", sessionId: managedSessionId });

        // Corrupt alias store fails closed with 503 unavailable rather than unresolved.
        writeFileSync(path.join(gatewayDirectory, "conversation-aliases.json"), "{invalid", { mode: 0o600 });
        assert.equal((await lookup(BROWSER_A)).statusCode, 503);
    } finally {
        cleanup();
    }
});

test("delegated task lookup requires the Control API credential", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const denied = responseRecorder();
        const unauthorized = request("/control/operations/get-delegated-task-lookup?taskId=task-fc1d24ba-803");
        unauthorized.headers.authorization = "Bearer invalid";
        await withControlApiCredential(CREDENTIAL, () =>
            didHandleControlApiRequest(unauthorized, denied, "/control/operations/get-delegated-task-lookup", { codexHome })
        );
        assert.equal(denied.statusCode, 401);
    } finally {
        cleanup();
    }
});

test("a session route scoped to a delegated task answers for the task's window", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const journal = path.join(codexHome, "run", "xacpx-coordinators");
        const workspace = path.join(realpathSync(codexHome), "ws");
        mkdirSync(workspace, { recursive: true });
        const coordinator = "coord-a";
        const worker = "child-worker-00000001";
        const taskId = "task-fc1d24ba-803";
        const directory = path.join(journal, createHash("sha256").update(coordinator).digest("hex"));
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(
            path.join(directory, "checkpoint.json"),
            JSON.stringify({
                version: 1,
                coordinatorSession: coordinator,
                workspaceRoot: workspace,
                createdAt: "2026-09-18T21:18:00.000Z",
                mayHaveExecuted: false,
                tasks: [
                    {
                        taskId,
                        sourceHandle: coordinator,
                        sourceKind: "coordinator",
                        coordinatorSession: coordinator,
                        workerSession: worker,
                        workspace,
                        cwd: workspace,
                        targetAgent: "codex",
                        role: "worker",
                        task: "PRIVATE PROMPT",
                        status: "running",
                        summary: "PRIVATE SUMMARY",
                        resultText: "PRIVATE OUTPUT",
                        createdAt: "2026-09-18T21:18:00.000Z",
                        updatedAt: "2026-09-18T21:19:00.000Z",
                        eventSeq: 1,
                        events: []
                    }
                ],
                groups: [],
                peers: []
            }),
            { mode: 0o600 }
        );

        const taskLookup = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-delegated-task-lookup?taskId=${taskId}`, codexHome)
        );
        assert.equal(taskLookup.statusCode, 200);
        const taskLookupBody = responseBody(taskLookup) as { status: string; task?: { taskId: string } };
        assert.equal(taskLookupBody.status, "resolved");
        assert.equal(taskLookupBody.task?.taskId, taskId);
        assert.doesNotMatch(taskLookup.body, /PRIVATE/u);

        const response = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${worker}&offline=true&taskScope=${taskId}`, codexHome)
        );
        assert.equal(response.statusCode, 200);
        const body = responseBody(response) as { scope?: { kind?: string; id?: string } };
        assert.equal(body.scope?.kind, "task");
        assert.equal(body.scope?.id, taskId);
        // The task's scope never carries the delegation's own content.
        assert.doesNotMatch(response.body, /PRIVATE/u);

        const unknown = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${worker}&offline=true&taskScope=task-unknown-01`, codexHome)
        );
        assert.ok(unknown.statusCode >= 400);
        const mismatched = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${SESSION_ID}&offline=true&taskScope=${taskId}`, codexHome)
        );
        assert.ok(mismatched.statusCode >= 400);
        const invalid = await withControlApiCredential(CREDENTIAL, () =>
            call(`/control/operations/get-session-diagnostics?sessionId=${worker}&offline=true&taskScope=not-a-task`, codexHome)
        );
        assert.equal(invalid.statusCode, 400);
    } finally {
        cleanup();
    }
});

test("the canonical change-attribution operation supports date bounds, CSV filters, and pagination", async () => {
    const { codexHome, cleanup } = fixture();
    try {
        const runDirectory = path.join(codexHome, "run");
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        const base = {
            schema: "autodev-change-attribution-v1",
            worktreeId: "fedcba9876543210fedcba9876543210",
            repositoryRootDigest: "0123456789abcdef0123456789abcdef",
            sessionId: SESSION_ID,
            taskId: null,
            parentSessionId: null,
            goalId: null,
            role: "worker",
            provider: "claude",
            model: "claude-sonnet",
            requestId: "req-1",
            clientSurface: "cli",
            kind: "file_mutation",
            source: "mcp_filesystem",
            tool: "edit_file",
            operation: "modified",
            previousPath: null,
            linesAdded: 4,
            linesRemoved: 1,
            lineStatus: "measured"
        };
        writeFileSync(
            path.join(runDirectory, "change-attribution.jsonl"),
            [
                JSON.stringify({ ...base, eventId: "evt-ws-alpha", timestamp: "2026-12-08T15:30:00.000Z", workspaceKey: "Alpha", path: "a.ts" }),
                JSON.stringify({ ...base, eventId: "evt-ws-beta", timestamp: "2026-12-08T16:00:00.000Z", workspaceKey: "Beta", path: "b.ts" }),
                JSON.stringify({ ...base, eventId: "evt-ws-gamma", timestamp: "2026-12-08T17:00:00.000Z", workspaceKey: "Gamma", path: "c.ts" })
            ].join("\n") + "\n",
            { mode: 0o600 }
        );

        const attributionPath = "/control/operations/get-change-attribution";
        const denied = responseRecorder();
        const unauthorized = request(attributionPath);
        unauthorized.headers.authorization = "Bearer invalid";
        await withControlApiCredential(CREDENTIAL, () => didHandleControlApiRequest(unauthorized, denied, attributionPath, { codexHome }));
        assert.equal(denied.statusCode, 401);

        // Date-only `until=2026-12-08` includes that whole day; CSV workspace filters preserve both requested workspaces.
        const filtered = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-change-attribution?since=2026-12-08&until=2026-12-08&workspace=Alpha%2CBeta&limit=1&offset=1", codexHome)
        );
        assert.equal(filtered.statusCode, 200);
        const body = responseBody(filtered) as {
            inclusive: { distinctFilesTouched: number };
            eventsPage: { total: number; offset: number; limit: number; hasMore: boolean; items: { eventId: string }[] };
        };
        assert.equal(body.inclusive.distinctFilesTouched, 2);
        assert.equal(body.eventsPage.total, 2);
        assert.equal(body.eventsPage.offset, 1);
        assert.equal(body.eventsPage.limit, 1);
        assert.equal(body.eventsPage.hasMore, false);
        assert.equal(body.eventsPage.items[0]?.eventId, "evt-ws-alpha");

        const alpha = await withControlApiCredential(CREDENTIAL, () => call("/control/operations/get-change-attribution?workspace=Alpha", codexHome));
        assert.equal(alpha.statusCode, 200);
        assert.equal((responseBody(alpha) as { inclusive: { distinctFilesTouched: number } }).inclusive.distinctFilesTouched, 1);

        const inverted = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-change-attribution?since=2026-12-09&until=2026-12-08", codexHome)
        );
        assert.equal(inverted.statusCode, 400);

        const unknownParameter = await withControlApiCredential(CREDENTIAL, () =>
            call("/control/operations/get-change-attribution?bogus=1", codexHome)
        );
        assert.equal(unknownParameter.statusCode, 400);
    } finally {
        cleanup();
    }
});
