import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    CHATGPT_GOALS_SCHEMA_ID,
    type ChatgptGoalsStatus,
    chatgptGoalsStatusSchema,
    CONTROL_API_OPERATIONS_PATH,
    LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";
import { buildSessionDiagnosticsReport } from "@simulatorlife/autodev-data/diagnostics";

import { getOperationHistory } from "../src/control-api/operation-audit.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createBrowserEnrollmentStore } from "../src/mcp/chatgpt-browser-enrollments.ts";
import { applyGatewayOperatorGoalAction, listGatewayOperatorGoals } from "../src/mcp/chatgpt-goal-operator.ts";
import { createGoalProbePermits, GOAL_UI_URI } from "../src/mcp/chatgpt-goal-ui.ts";
import { chatgptGoalSetInputSchema, chatgptGoalUpdateInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import { createWorkspaceLease } from "../src/mcp/commands-main.ts";
import { admitExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import { ensureLocalAdmission, gatewayXacpxCoordinatorSession } from "../src/mcp/gateway-admission.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { installControlApiCredential } from "./support/control-api-harness.ts";

const GOAL_TITLE_COLLATOR = new Intl.Collator();

async function operationData<T>(response: Response): Promise<T> {
    const envelope = (await response.json()) as { readonly ok?: boolean; readonly data?: T };
    assert.equal(envelope.ok, true);
    return envelope.data as T;
}

async function withControlServer(codexHome: string, token: string, run: (baseUrl: string) => Promise<void>): Promise<void> {
    const restoreCredential = installControlApiCredential({ token, viewers: "viewer", operators: LOCAL_CONTROL_API_ACTOR });
    const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        void (async () => {
            const handled = await didHandleControlApiRequest(request, response, url.pathname, { codexHome });
            if (!handled) {
                response.writeHead(404).end();
            }
        })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
        await run(`http://127.0.0.1:${String(address.port)}`);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        restoreCredential();
    }
}

test("Incur goal operations enforce authentication, revision fencing, operator actions, and error mapping", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goals-"));
    const codexHome = path.join(root.path, ".codex");
    const goalsDirectory = path.join(mcpGatewayDirectory(codexHome), "goals");
    const store = createChatgptGoalStore(goalsDirectory);
    const scope = {
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace: "/Users/operator/Projects/AutoDev",
        session: "session-control-01"
    };
    store.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "control-api-goal-set1",
            title: "Control API goal",
            rawCommand: "/goal Preserve the recorded objective",
            acceptanceCriteria: ["Passes"],
            remainingWork: ["Step 1"]
        })
    );

    const token = "test-control-api-token-goals";
    const headers = {
        authorization: `Bearer ${token}`,
        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
        "content-type": "application/json"
    };

    await withControlServer(codexHome, token, async (baseUrl) => {
        const operations = `${baseUrl}${CONTROL_API_OPERATIONS_PATH}`;
        const statusEndpoint = `${operations}/get-chatgpt-goal-status`;
        const operationEndpoint = (name: string) => `${operations}/${name}`;

        const retiredRoute = await fetch(`${baseUrl}/control/mcp-gateway/goals`, { headers });
        assert.equal(retiredRoute.status, 404, "the dedicated goals route has no compatibility handler");

        // Reads are available to any authenticated actor; writes are operator-only.
        const unauth = await fetch(statusEndpoint);
        assert.equal(unauth.status, 401);
        const viewerHeaders = { ...headers, "x-autodev-actor": "viewer" };
        const viewerRead = await fetch(statusEndpoint, { headers: viewerHeaders });
        assert.equal(viewerRead.status, 200);
        const viewerMutation = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers: viewerHeaders,
            body: JSON.stringify({ recordKey: "a".repeat(64), expectedRevision: 1 })
        });
        assert.equal(viewerMutation.status, 403);

        // This generated read operation accepts GET only.
        const del = await fetch(statusEndpoint, { method: "DELETE", headers });
        assert.equal(del.status, 405);
        assert.equal(del.headers.get("allow"), "GET");

        // GET returns active goal.
        const initialResp = await fetch(statusEndpoint, { headers });
        assert.equal(initialResp.status, 200);
        const initial = await operationData<{
            schema: string;
            automaticContinuationTransport: string;
            userConfirmedContinuationTransport: string;
            userConfirmedContinuationRoles: string[];
            goals: Array<{
                recordKey: string;
                revision: number;
                status: string;
                title: string;
                objective: string | null;
            }>;
        }>(initialResp);
        assert.equal(initial.schema, CHATGPT_GOALS_SCHEMA_ID);
        assert.equal(initial.automaticContinuationTransport, "unqualified");
        assert.equal(initial.userConfirmedContinuationTransport, "unavailable");
        assert.deepEqual(initial.userConfirmedContinuationRoles, []);
        assert.equal(initial.goals.length, 1);
        const recordKey = initial.goals[0]!.recordKey;
        assert.equal(initial.goals[0]!.title, "Control API goal");
        assert.equal(initial.goals[0]!.objective, "Preserve the recorded objective");

        const invalidRecord = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey: "invalid", expectedRevision: 1 })
        });
        assert.equal(invalidRecord.status, 400);

        const missingRecord = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey: "b".repeat(64), expectedRevision: 1 })
        });
        assert.equal(missingRecord.status, 404);

        // POST pause succeeds and advances revision.
        const pausedResp = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 1, reason: "Operator check" })
        });
        assert.equal(pausedResp.status, 200);
        const paused = await operationData<typeof initial>(pausedResp);
        assert.equal(paused.goals[0]!.status, "paused");
        assert.equal(paused.goals[0]!.revision, 2);

        // Stale revision fails with 409 conflict.
        const conflict = await fetch(operationEndpoint("resume-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 1 })
        });
        assert.equal(conflict.status, 409);

        const orphanedResume = await fetch(operationEndpoint("resume-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 2 })
        });
        assert.equal(orphanedResume.status, 409);
        assert.match(await orphanedResume.text(), /requires the goal's current workspace binding/u);

        const clear = (reason?: string) =>
            fetch(operationEndpoint("archive-chatgpt-goal"), {
                method: "POST",
                headers,
                body: JSON.stringify({ recordKey, expectedRevision: 2, ...(reason && { reason }) })
            });
        const missingAttestation = await clear();
        assert.equal(missingAttestation.status, 400);
        assert.equal(store.get(scope).goal?.status, "paused");
        const oversized = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 2, reason: "x".repeat(33_000) })
        });
        assert.equal(oversized.status, 413);

        const clearedResp = await clear("Inspected the old workspace and confirmed all work settled.");
        assert.equal(clearedResp.status, 200);
        const cleared = await operationData<typeof initial>(clearedResp);
        assert.equal(cleared.goals.length, 0);
        assert.partialDeepStrictEqual(store.getLastOperatorClear(recordKey), {
            source: "operator_attestation",
            revision: 3,
            reason: "Inspected the old workspace and confirmed all work settled.",
            goal: { title: "Control API goal", status: "paused" }
        });
        const receiptResponse = await fetch(`${operationEndpoint("get-chatgpt-goal-receipt")}?recordKey=${encodeURIComponent(recordKey)}`, {
            headers
        });
        assert.equal(receiptResponse.status, 200);
        assert.partialDeepStrictEqual((await operationData<{ readonly receipt: unknown }>(receiptResponse)).receipt, {
            revision: 3,
            reason: "Inspected the old workspace and confirmed all work settled."
        });

        store.set(
            scope,
            chatgptGoalSetInputSchema.parse({
                expectedRevision: 3,
                idempotencyKey: "control-api-new-goal",
                title: "Start a distinct goal"
            })
        );
        assert.equal(store.getLastOperatorClear(recordKey)?.goal.title, "Control API goal");
        assert.ok(
            getOperationHistory("/control/mcp-gateway/goals").some(
                (record) => record.action === "update_chatgpt_goals" && record.resource === "/control/mcp-gateway/goals" && record.outcome === "ok"
            ),
            "goal mutations keep their established audit identity"
        );

        writeFileSync(path.join(goalsDirectory, `${recordKey}.json`), "{");
        const unavailable = await fetch(statusEndpoint, { headers });
        assert.equal(unavailable.status, 503, "unreadable goal state keeps its established unavailable status");
    });
});

test("global ChatGPT goal operations execute the same fixture-backed CLI, MCP, and authenticated HTTP contract", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-global-goal-parity-"));

    const seedFixture = (codexHome: string) => {
        const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
        const addGoal = (title: string, conversationDigit: string, session: string) => {
            const scope = {
                conversationKey: conversationDigit.repeat(24),
                role: "orchestrator",
                workspace: process.cwd(),
                session
            };
            const initial = store.set(
                scope,
                chatgptGoalSetInputSchema.parse({
                    expectedRevision: 0,
                    idempotencyKey: `global-goal-parity-${session}`,
                    title,
                    rawCommand: `/goal ${title}`,
                    acceptanceCriteria: ["The operator transition is recorded"],
                    remainingWork: ["Verify the transition"]
                })
            );
            const record = store.listOperatorGoals().find((candidate) => candidate.goal.title === title);
            assert.ok(record, `the fixture stores ${title}`);
            assert.equal(initial.revision, 1);
            return { scope, recordKey: record.recordKey, revision: initial.revision };
        };

        const archive = addGoal("Archive parity goal", "1", "session-parity-archive");
        const cancel = addGoal("Cancel parity goal", "2", "session-parity-cancel");
        const reconciliation = addGoal("Reconcile parity goal", "3", "session-parity-reconcile");
        const attempt = store.beginContinuationDispatch(reconciliation.scope, {
            expectedRevision: reconciliation.revision,
            mode: "user_confirmed",
            transportState: "user_confirmed_only"
        });
        assert.ok(attempt.dispatched, "the fixture creates a continuation dispatch");
        const claim = store.settleContinuationDispatch(reconciliation.scope, {
            dispatchId: attempt.dispatchId,
            outcome: "claimed"
        });
        assert.ok(claim.settlementToken, "the fixture claims the continuation dispatch");
        const ambiguous = store.settleContinuationDispatch(reconciliation.scope, {
            dispatchId: attempt.dispatchId,
            outcome: "ambiguous",
            settlementToken: claim.settlementToken
        });
        assert.equal(ambiguous.settled, true);
        assert.equal(store.get(reconciliation.scope).goal?.inFlightDispatch?.status, "ambiguous");

        return {
            codexHome,
            store,
            archive,
            cancel,
            reconciliation: {
                ...reconciliation,
                dispatchId: attempt.dispatchId,
                expectedRevision: store.get(reconciliation.scope).revision
            }
        };
    };

    const cliFixture = seedFixture(path.join(root.path, "cli", ".codex"));
    const mcpFixture = seedFixture(path.join(root.path, "mcp", ".codex"));
    const httpFixture = seedFixture(path.join(root.path, "http", ".codex"));
    const environmentFor = (codexHome: string): NodeJS.ProcessEnv => ({
        ...process.env,
        HOME: root.path,
        CODEX_HOME: codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: process.cwd(),
        AUTODEV_INTERNAL_REPO_ROOT: process.cwd()
    });
    const cli = createAutoDevelopmentCli({
        environment: environmentFor(cliFixture.codexHome),
        operatorActor: LOCAL_CONTROL_API_ACTOR
    });
    const mcpCli = createAutoDevelopmentCli({
        environment: environmentFor(mcpFixture.codexHome),
        operatorActor: LOCAL_CONTROL_API_ACTOR
    });

    type SurfaceResult = {
        readonly ok: boolean;
        readonly data?: unknown;
        readonly text: string;
        readonly httpStatus?: number;
        readonly cliExitCode?: number | null;
        readonly mcpIsError?: boolean;
    };
    type Invoke = (name: string, input: Record<string, string | number>) => Promise<SurfaceResult>;

    const unwrap = (value: unknown): unknown => {
        if (value !== null && typeof value === "object" && "ok" in value && "data" in value && value.ok === true) {
            return value.data;
        }
        return value;
    };

    const invokeCli: Invoke = async (name, input) => {
        const argv = [
            name,
            ...Object.entries(input).flatMap(([key, value]) => [
                `--${key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`,
                String(value)
            ]),
            "--json"
        ];
        const chunks: string[] = [];
        let exitCode: number | null = null;
        await cli.serve(argv, {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                chunks.push(chunk);
            }
        });
        const text = chunks.join("");
        const parsed = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
        const data = unwrap(parsed);
        return {
            ok: exitCode === null ? parsed === null || typeof parsed !== "object" || !("ok" in parsed) || parsed.ok !== false : exitCode === 0,
            ...(data !== undefined && { data }),
            text,
            cliExitCode: exitCode
        };
    };

    const invokeMcp =
        (targetCli: ReturnType<typeof createAutoDevelopmentCli>): Invoke =>
        async (name, input) => {
            const response = await targetCli.fetch(
                new Request("http://autodev.test/mcp", {
                    method: "POST",
                    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "tools/call",
                        params: { name, arguments: input }
                    })
                })
            );
            const text = await response.text();
            const envelope = text
                ? (JSON.parse(text) as {
                      readonly result?: {
                          readonly content?: readonly { readonly type?: string; readonly text?: string }[];
                          readonly structuredContent?: unknown;
                          readonly isError?: boolean;
                      };
                  })
                : {};
            const result = envelope.result;
            const content = result?.content?.find((item) => item.type === "text")?.text;
            let data = result?.structuredContent;
            if (data === undefined && content !== undefined) {
                try {
                    data = JSON.parse(content) as unknown;
                } catch {
                    data = undefined;
                }
            }
            data = unwrap(data);
            const isError = !response.ok || result === undefined || result.isError === true;
            return {
                ok: !isError,
                ...(data !== undefined && { data }),
                text: content ?? text,
                mcpIsError: isError
            };
        };

    const invokeHttp =
        (baseUrl: string, token: string): Invoke =>
        async (name, input) => {
            const endpoint = `${baseUrl}${CONTROL_API_OPERATIONS_PATH}/${name}`;
            const headers = {
                authorization: `Bearer ${token}`,
                "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
                "content-type": "application/json"
            };
            const request =
                name === "get-chatgpt-goal-receipt"
                    ? new Request(`${endpoint}?recordKey=${encodeURIComponent(input.recordKey!)}`, { headers })
                    : new Request(endpoint, { method: "POST", headers, body: JSON.stringify(input) });
            const response = await fetch(request);
            const text = await response.text();
            const parsed = text ? (JSON.parse(text) as unknown) : undefined;
            return {
                ok: response.ok && parsed !== null && typeof parsed === "object" && "ok" in parsed && parsed.ok === true,
                ...(parsed !== undefined && { data: unwrap(parsed) }),
                text,
                httpStatus: response.status
            };
        };

    const runScenario = async (fixture: ReturnType<typeof seedFixture>, invoke: Invoke) => {
        const outcomes: unknown[] = [];
        const expectFailure = async (name: string, input: Record<string, string | number>, kind: string, httpStatus: number, message?: RegExp) => {
            const result = await invoke(name, input);
            assert.equal(result.ok, false, `${name} should fail: ${result.text}`);
            if (result.httpStatus !== undefined) assert.equal(result.httpStatus, httpStatus);
            if (result.cliExitCode !== undefined) assert.notEqual(result.cliExitCode, 0);
            if (result.mcpIsError !== undefined) assert.equal(result.mcpIsError, true);
            if (message) assert.match(result.text, message);
            outcomes.push({ operation: name, failure: kind });
        };
        const expectStatus = async (name: string, input: Record<string, string | number>) => {
            const result = await invoke(name, input);
            assert.equal(result.ok, true, `${name} should succeed: ${result.text}`);
            assert.ok(result.data && typeof result.data === "object");
            const status = result.data as {
                readonly goals?: readonly { readonly title: string; readonly status: string; readonly revision: number }[];
            };
            assert.ok(Array.isArray(status.goals), `${name} returns canonical goal status`);
            const projection = status.goals
                .map(({ title, status: goalStatus, revision }) => ({ title, status: goalStatus, revision }))
                .sort((left, right) => GOAL_TITLE_COLLATOR.compare(left.title, right.title));
            outcomes.push({ operation: name, result: projection });
            return projection;
        };

        await expectFailure(
            "pause-chatgpt-goal",
            { recordKey: fixture.archive.recordKey, expectedRevision: 0, reason: "Operator check" },
            "revision-conflict",
            409,
            /revision changed/iu
        );
        const paused = await expectStatus("pause-chatgpt-goal", {
            recordKey: fixture.archive.recordKey,
            expectedRevision: fixture.archive.revision,
            reason: "Operator check"
        });
        assert.ok(paused.some((goal) => goal.title === "Archive parity goal" && goal.status === "paused" && goal.revision === 2));

        await expectFailure(
            "resume-chatgpt-goal",
            { recordKey: fixture.archive.recordKey, expectedRevision: fixture.archive.revision },
            "revision-conflict",
            409,
            /revision changed/iu
        );
        await expectFailure(
            "resume-chatgpt-goal",
            { recordKey: fixture.archive.recordKey, expectedRevision: 2 },
            "workspace-binding-required",
            409,
            /requires the goal's current workspace binding/iu
        );
        await expectFailure(
            "archive-chatgpt-goal",
            { recordKey: fixture.archive.recordKey, expectedRevision: 2 },
            "settlement-note-required",
            400,
            /settlement note/iu
        );
        assert.equal(fixture.store.get(fixture.archive.scope).goal?.status, "paused");

        await expectStatus("archive-chatgpt-goal", {
            recordKey: fixture.archive.recordKey,
            expectedRevision: 2,
            reason: "Inspected and confirmed the goal is settled."
        });
        assert.equal(fixture.store.get(fixture.archive.scope).revision, 3);
        assert.equal(fixture.store.get(fixture.archive.scope).goal, null);

        const receiptResult = await invoke("get-chatgpt-goal-receipt", { recordKey: fixture.archive.recordKey });
        assert.equal(receiptResult.ok, true, `get-chatgpt-goal-receipt should succeed: ${receiptResult.text}`);
        assert.ok(receiptResult.data && typeof receiptResult.data === "object");
        const receipt = (
            receiptResult.data as {
                readonly receipt?: {
                    readonly source: string;
                    readonly revision: number;
                    readonly reason: string;
                    readonly goal: { readonly title: string; readonly status: string };
                } | null;
            }
        ).receipt;
        assert.ok(receipt);
        outcomes.push({
            operation: "get-chatgpt-goal-receipt",
            result: {
                source: receipt.source,
                revision: receipt.revision,
                reason: receipt.reason,
                goal: { title: receipt.goal.title, status: receipt.goal.status }
            }
        });

        await expectStatus("cancel-chatgpt-goal", {
            recordKey: fixture.cancel.recordKey,
            expectedRevision: fixture.cancel.revision,
            reason: "Operator cancelled the goal."
        });
        assert.equal(fixture.store.get(fixture.cancel.scope).goal?.status, "cancelled");
        assert.equal(fixture.store.get(fixture.cancel.scope).revision, 2);

        await expectStatus("reconcile-chatgpt-goal", {
            recordKey: fixture.reconciliation.recordKey,
            expectedRevision: fixture.reconciliation.expectedRevision,
            dispatchId: fixture.reconciliation.dispatchId,
            outcome: "acknowledged",
            reason: "Operator verified delivery."
        });
        const reconciled = fixture.store.get(fixture.reconciliation.scope);
        assert.equal(reconciled.revision, fixture.reconciliation.expectedRevision + 1);
        assert.equal(reconciled.goal?.inFlightDispatch, null);
        assert.equal(reconciled.goal?.recentDispatches.at(-1)?.status, "acknowledged");
        return outcomes;
    };

    const unprivilegedMcpCli = createAutoDevelopmentCli({ environment: environmentFor(mcpFixture.codexHome) });
    const deniedMcpMutation = await invokeMcp(unprivilegedMcpCli)("pause-chatgpt-goal", {
        recordKey: mcpFixture.archive.recordKey,
        expectedRevision: mcpFixture.archive.revision,
        reason: "Operator check"
    });
    assert.equal(deniedMcpMutation.ok, false, "MCP does not expose global goal mutations without operator authority");
    assert.equal(mcpFixture.store.get(mcpFixture.archive.scope).revision, 1);

    const cliOutcomes = await runScenario(cliFixture, invokeCli);
    const mcpOutcomes = await runScenario(mcpFixture, invokeMcp(mcpCli));
    assert.deepEqual(mcpOutcomes, cliOutcomes, "MCP execution uses the CLI's canonical operation contract");

    const token = "test-control-api-token-global-goal-parity";
    const auditedBefore = getOperationHistory("/control/mcp-gateway/goals").filter(
        (record) => record.actor === LOCAL_CONTROL_API_ACTOR && record.action === "update_chatgpt_goals" && record.outcome === "ok"
    ).length;
    let httpOutcomes: unknown[] = [];
    await withControlServer(httpFixture.codexHome, token, async (baseUrl) => {
        httpOutcomes = await runScenario(httpFixture, invokeHttp(baseUrl, token));
    });
    assert.deepEqual(httpOutcomes, cliOutcomes, "authenticated HTTP executes the same fixture-backed operations");
    const auditedAfter = getOperationHistory("/control/mcp-gateway/goals").filter(
        (record) => record.actor === LOCAL_CONTROL_API_ACTOR && record.action === "update_chatgpt_goals" && record.outcome === "ok"
    ).length;
    assert.ok(auditedAfter >= auditedBefore + 4, "authenticated global goal mutations retain their audit identity");
});

test("the canonical goal status and probe operations expose redacted receipts and tolerate unreadable probe history", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goal-probes-"));
    const codexHome = path.join(root.path, ".codex");
    const directory = path.join(mcpGatewayDirectory(codexHome), "goals");
    const store = createChatgptGoalStore(directory);
    const { probeReceipts } = store;
    store.set(
        {
            conversationKey: "abcdef0123456789abcdef01",
            role: "orchestrator",
            workspace: path.join(root.path, "project"),
            session: "goal-session"
        },
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "goal-with-probe-history",
            title: "Keep the goal visible"
        })
    );
    const now = Date.now();
    const permits = createGoalProbePermits(probeReceipts, () => now);
    const scope = {
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const permit = permits.issue(scope, null);
    const claim = permits.claim(scope, permit, null);
    assert.ok(claim);
    assert.equal(permits.report(scope, claim.settlementToken, null, "acknowledged"), true);

    const token = "test-control-api-token-probes";
    await withControlServer(codexHome, token, async (baseUrl) => {
        const read = async () => {
            const response = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status", {
                headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
            });
            assert.equal(response.status, 200);
            const body = await operationData<unknown>(response);
            const encoded = JSON.stringify(body);
            assert.equal(encoded.includes(permit), false);
            assert.equal(encoded.includes(claim.settlementToken), false);
            assert.equal(encoded.includes(scope.conversationKey), false);
            return chatgptGoalsStatusSchema.parse(body);
        };
        const view = await read();
        assert.deepEqual(view.diagnosticProbes, probeReceipts.listRecent(now));
        const probeResponse = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/list-chatgpt-goal-probes", {
            headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
        });
        assert.equal(probeResponse.status, 200);
        const probeText = await probeResponse.text();
        assert.equal(probeText.includes(permit), false);
        assert.equal(probeText.includes(claim.settlementToken), false);
        assert.equal(probeText.includes(scope.conversationKey), false);
        const probeEnvelope = JSON.parse(probeText) as { readonly data: { readonly probes: unknown } };
        assert.deepEqual(probeEnvelope.data.probes, probeReceipts.listRecent(now));
        assert.partialDeepStrictEqual(view.diagnosticProbes?.[0], {
            probeId: claim.probeId,
            widgetResourceUri: GOAL_UI_URI,
            widgetBridgeOutcome: "acknowledged",
            hostDelivery: "not_observed"
        });
        assert.equal(view.automaticContinuationTransport, "unqualified");

        writeFileSync(path.join(directory, "probe-receipts.json"), "{");
        const unavailable = await read();
        assert.equal(unavailable.diagnosticProbes, null);
        assert.equal(unavailable.goals[0]?.title, "Keep the goal visible");
        const unavailableProbes = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/list-chatgpt-goal-probes", {
            headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
        });
        assert.equal(unavailableProbes.status, 200);
        assert.deepEqual((await operationData<{ readonly probes: unknown }>(unavailableProbes)).probes, null);
    });
});

test("goal delegation exposes exact-session task metadata from the Router journal", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goal-delegation-"));
    const directory = realpathSync(root.path);
    const codexHome = path.join(directory, ".codex");
    const workspace = path.join(directory, "project");
    const otherWorkspace = path.join(directory, "other-project");
    const nested = path.join(workspace, "delegate");
    const unrelated = path.join(workspace, "other-delegate");
    mkdirSync(workspace);
    mkdirSync(otherWorkspace);
    mkdirSync(nested);
    mkdirSync(unrelated);
    ensureLocalAdmission(codexHome);
    const scope = { conversationKey: "0123456789abcdef01234567", role: "orchestrator", workspace };
    const admission = { codexHome, admittedBy: LOCAL_CONTROL_API_ACTOR };
    const { binding } = admitExternalWorkspace({ ...admission, ...scope });
    const { binding: other } = admitExternalWorkspace({
        ...admission,
        ...scope,
        conversationKey: "abcdef0123456789abcdef01"
    });
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    store.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "control-api-goal-task-scope",
            title: "Goal with delegated work"
        })
    );
    store.update(
        binding,
        chatgptGoalUpdateInputSchema.parse({
            expectedRevision: 1,
            idempotencyKey: "control-api-goal-task-pause",
            status: "paused"
        })
    );
    const { goal } = store.get(binding);
    assert.ok(goal);
    const journalRoot = xacpxCoordinatorJournalDirectory(codexHome);
    const coordinator = gatewayXacpxCoordinatorSession("external", scope.role, workspace, binding.session);
    const otherCoordinator = gatewayXacpxCoordinatorSession("external", scope.role, workspace, other.session);
    const task = {
        taskId: "goal-task-1",
        sourceHandle: coordinator,
        sourceKind: "coordinator" as const,
        coordinatorSession: coordinator,
        workerSession: "private-worker-handle",
        workspace,
        cwd: workspace,
        targetAgent: "validator",
        role: "validator",
        task: "private task prompt",
        summary: "private summary",
        resultText: "private output",
        status: "waiting_for_human" as const,
        createdAt: goal.createdAt,
        updatedAt: goal.createdAt,
        eventSeq: 1,
        events: []
    };
    const peer = {
        requestId: "goal-peer-1",
        originator: { alias: "private-worker-handle" },
        target: { alias: "reviewer", workspace: path.basename(workspace) },
        coordinator,
        task: "private peer task",
        status: "running" as const,
        createdAt: goal.createdAt,
        updatedAt: goal.createdAt
    };
    const admittedUnder = (goalId: string | null) => ({
        operationId: randomUUID(),
        operationIndex: 0,
        admittedAt: goal.createdAt,
        conversation: null,
        goal: goalId ? { id: goalId, revision: 0 } : null
    });
    const beforeGoal = new Date(Date.parse(goal.createdAt) - 1).toISOString();
    const nextUpdate = new Date(Date.parse(goal.createdAt) + 1).toISOString();
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinator, workspace);
    const otherJournal = openXacpxCoordinatorJournal(journalRoot, otherCoordinator, workspace);
    try {
        const baseCheckpoint = {
            version: 1 as const,
            workspaceRoot: workspace,
            createdAt: beforeGoal,
            mayHaveExecuted: false,
            groups: [],
            peers: []
        };
        journal.save({
            ...baseCheckpoint,
            coordinatorSession: coordinator,
            tasks: [
                { ...task, taskId: "old-task", createdAt: beforeGoal },
                // Same timestamp and workspace as the goal, but no attestation,
                // an observed non-goal delegation, or a replacement incarnation.
                { ...task, taskId: "unattested-same-time-task" },
                { ...task, taskId: "observed-non-goal-task", provenance: admittedUnder(null) },
                { ...task, taskId: "replacement-goal-task", provenance: admittedUnder(randomUUID()) },
                { ...task, taskId: "goal-task-2", provenance: admittedUnder(goal.id), status: "completed", updatedAt: nextUpdate, cwd: nested },
                { ...task, provenance: admittedUnder(goal.id) }
            ],
            peers: [
                { ...peer, requestId: "unattested-peer" },
                { ...peer, requestId: "replacement-goal-peer", provenance: admittedUnder(randomUUID()) },
                { ...peer, provenance: admittedUnder(goal.id) }
            ]
        });
        otherJournal.save({
            ...baseCheckpoint,
            coordinatorSession: otherCoordinator,
            tasks: [
                {
                    ...task,
                    taskId: "other-conversation-task",
                    sourceHandle: otherCoordinator,
                    coordinatorSession: otherCoordinator,
                    cwd: unrelated
                }
            ]
        });
        await withControlServer(codexHome, "goal-delegation-test-token", async (baseUrl) => {
            const read = async () => {
                const response = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status", {
                    headers: {
                        authorization: "Bearer goal-delegation-test-token",
                        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR
                    }
                });
                assert.equal(response.status, 200);
                const result = await operationData<ChatgptGoalsStatus>(response);
                return result.goals[0];
            };
            const observed = await read();
            assert.deepEqual(observed?.delegatedWork, {
                totalTasks: 2,
                unobservedTasks: 2,
                tasks: [
                    {
                        taskId: "goal-task-1",
                        agent: "validator",
                        role: "validator",
                        status: "waiting_for_human",
                        updatedAt: goal.createdAt
                    },
                    {
                        taskId: "goal-task-2",
                        agent: "validator",
                        role: "validator",
                        status: "completed",
                        updatedAt: nextUpdate
                    }
                ],
                peers: {
                    total: 1,
                    unobserved: 1,
                    requests: [{ requestId: "goal-peer-1", target: "reviewer", status: "running", updatedAt: goal.createdAt }]
                }
            });
            assert.ok(observed);
            assert.equal(observed.commandsRecovery, "idle");
            const clearAction = {
                action: "clear" as const,
                recordKey: observed.recordKey,
                expectedRevision: observed.revision,
                reason: "Reviewed the workspace and its pending work."
            };
            const post = (action: "clear" | "resume", expectedRevision = clearAction.expectedRevision) =>
                fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + (action === "clear" ? "/archive-chatgpt-goal" : "/resume-chatgpt-goal"), {
                    method: "POST",
                    headers: {
                        authorization: "Bearer goal-delegation-test-token",
                        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
                        "content-type": "application/json"
                    },
                    body: JSON.stringify({
                        recordKey: clearAction.recordKey,
                        expectedRevision,
                        ...(action === "clear" && { reason: clearAction.reason })
                    })
                });
            const clear = () => post("clear");
            const resume = () => post("resume");
            const refusedResume = await resume();
            assert.equal(refusedResume.status, 409);
            assert.match(await refusedResume.text(), /unresolved delegated work/u);
            assert.deepEqual(store.get(binding).goal?.observedUsage, goal.observedUsage);
            assert.equal((await read())?.status, "paused");
            assert.equal(observed.clearBlockedReason, "The coordinator has unresolved delegated work or approvals.");
            const delegatedConflict = await clear();
            assert.equal(delegatedConflict.status, 409);
            assert.match(await delegatedConflict.text(), /unresolved delegated work/u);
            assert.equal((await read())?.revision, observed.revision);

            const checkpoint = path.join(journalRoot, createHash("sha256").update(coordinator).digest("hex"), "checkpoint.json");
            const previous = journal.readCurrent();
            assert.ok(previous);
            for (const invalid of ["", "{"]) {
                writeFileSync(checkpoint, invalid);
                assert.partialDeepStrictEqual(await read(), {
                    revision: observed.revision,
                    delegatedWork: null,
                    commandsRecovery: "unavailable",
                    clearBlockedReason: "The XACPX coordinator checkpoint could not be verified."
                });
                const unreadableResume = await resume();
                assert.equal(unreadableResume.status, 409);
                assert.match(await unreadableResume.text(), /coordinator checkpoint could not be verified/u);
                const unreadableConflict = await clear();
                assert.equal(unreadableConflict.status, 409);
                assert.match(await unreadableConflict.text(), /coordinator checkpoint could not be verified/u);
                assert.equal(store.getLastOperatorClear(clearAction.recordKey), null);
            }
            journal.save(previous);

            const run = path.join(codexHome, "run");
            for (const runRoot of [run, autodevRunDirectory()]) {
                const otherLease = createWorkspaceLease(runRoot, commandWorkspaceKey(unrelated)).tryAcquire();
                assert.ok(otherLease);
                try {
                    // The same root's other coordinator does not give access to its
                    // task directory or its lease.
                    assert.equal((await read())?.commandsRecovery, "idle");
                    const lease = createWorkspaceLease(runRoot, commandWorkspaceKey(nested)).tryAcquire();
                    assert.ok(lease);
                    try {
                        assert.equal((await read())?.commandsRecovery, "busy");
                        assert.equal(listGatewayOperatorGoals(codexHome)[0]?.commandsRecovery, "busy");
                        const commandsResume = await resume();
                        assert.equal(commandsResume.status, 409);
                        assert.match(await commandsResume.text(), /Commands recovery lease/u);
                        const commandsConflict = await clear();
                        assert.equal(commandsConflict.status, 409);
                        assert.match(await commandsConflict.text(), /Commands recovery lease/u);
                        assert.throws(() => applyGatewayOperatorGoalAction(codexHome, clearAction), /Commands recovery lease/u);
                    } finally {
                        lease.release(false);
                    }
                    assert.equal((await read())?.commandsRecovery, "unavailable");
                    const cleanupConflict = await clear();
                    assert.equal(cleanupConflict.status, 409);
                    assert.match(await cleanupConflict.text(), /cleanup could not be verified/u);
                } finally {
                    otherLease.release();
                }
                // A protected supervisor receipt settles the retained lease. The
                // other binding's pending delegate is irrelevant to this exact goal.
                appendFileSync(path.join(runRoot, `command-${commandWorkspaceKey(nested)}.lock`), "supervised-not-started=1\n");
            }
            journal.save({
                ...baseCheckpoint,
                coordinatorSession: coordinator,
                mayHaveExecuted: true,
                tasks: [{ ...task, status: "cancelled", updatedAt: nextUpdate, cwd: nested }]
            });
            const unresolvedCleanup = await clear();
            assert.equal(unresolvedCleanup.status, 409);
            assert.match(await unresolvedCleanup.text(), /execution settlement/u);
            journal.save({
                ...baseCheckpoint,
                coordinatorSession: coordinator,
                tasks: [{ ...task, status: "cancelled", updatedAt: nextUpdate, cwd: nested }]
            });
            assert.partialDeepStrictEqual(await read(), { commandsRecovery: "idle", clearBlockedReason: null });

            const resumed = await resume();
            assert.equal(resumed.status, 200);
            assert.partialDeepStrictEqual(await read(), { status: "open", revision: observed.revision + 1 });
            admitExternalWorkspace({ ...admission, ...scope, workspace: otherWorkspace, rebind: true });
            assert.partialDeepStrictEqual(await read(), {
                orphaned: true,
                delegatedWork: null,
                commandsRecovery: null,
                clearBlockedReason: null
            });
            assert.equal((await post("clear", observed.revision + 1)).status, 200);
            assert.equal(await read(), undefined);
        });
    } finally {
        otherJournal.close();
        journal.close();
    }
});

test("operator clear waits for pending nested Commands and archives invalidated evidence", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goal-command-"));
    const directory = realpathSync(root.path);
    const codexHome = path.join(directory, ".codex");
    const workspace = path.join(directory, "project");
    const nested = path.join(workspace, "command-workspace");
    mkdirSync(nested, { recursive: true });
    ensureLocalAdmission(codexHome);
    const { binding } = admitExternalWorkspace({
        codexHome,
        admittedBy: LOCAL_CONTROL_API_ACTOR,
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace
    });
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"), {
        listBindings: () => [binding]
    });
    store.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "control-goal-command-recovery",
            title: "Verify workspace"
        })
    );
    assert.equal(
        store.recordObservedCheck(binding, {
            source: "gateway_command",
            name: "test",
            outcome: "passed"
        }),
        true
    );
    const [initial] = listGatewayOperatorGoals(codexHome);
    assert.ok(initial);
    const action = {
        action: "clear" as const,
        recordKey: initial.recordKey,
        expectedRevision: initial.revision,
        reason: "Verified that pending workspace work settled."
    };
    const token = "test-control-api-token-nested-command";
    const headers = {
        authorization: `Bearer ${token}`,
        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
        "content-type": "application/json"
    };

    await withControlServer(codexHome, token, async (baseUrl) => {
        const statusEndpoint = baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status";
        const clearEndpoint = baseUrl + CONTROL_API_OPERATIONS_PATH + "/archive-chatgpt-goal";
        const clear = () =>
            fetch(clearEndpoint, {
                method: "POST",
                headers,
                body: JSON.stringify({ recordKey: action.recordKey, expectedRevision: action.expectedRevision, reason: action.reason })
            });
        const lease = createWorkspaceLease(path.join(codexHome, "run"), commandWorkspaceKey(nested)).tryAcquire();
        assert.ok(lease);
        try {
            // Leave the command intent pending to simulate a broker that stopped before settlement.
            store.beginWorkspaceCommand(nested);
            const listing = await fetch(statusEndpoint, { headers });
            assert.equal(listing.status, 200);
            const status = await operationData<ChatgptGoalsStatus>(listing);
            assert.partialDeepStrictEqual(status.goals[0], {
                commandsRecovery: "busy",
                revision: initial.revision,
                delegatedWork: null
            });
            const refused = await clear();
            assert.equal(refused.status, 409);
            assert.match(await refused.text(), /Commands recovery lease/u);
            assert.equal(store.pendingWorkspaceCommands(workspace).length, 1);
            assert.equal(store.getLastOperatorClear(action.recordKey), null);
            assert.partialDeepStrictEqual(store.get(binding).goal?.observedChecks, [{ stale: false }]);
        } finally {
            lease.release();
        }
        assert.equal(listGatewayOperatorGoals(codexHome)[0]?.commandsRecovery, "idle");
        assert.equal((await clear()).status, 200);
        assert.deepEqual(store.pendingWorkspaceCommands(workspace), []);
        assert.partialDeepStrictEqual(store.getLastOperatorClear(action.recordKey), {
            revision: initial.revision + 1,
            goal: { observedChecks: [{ name: "test", outcome: "passed", stale: true }] }
        });
    });
});

test("goal operator transport reports unavailable for verified but unusable browser enrollments", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-transport-status-"));
    const codexHome = path.join(root.path, ".codex");
    const directory = path.join(mcpGatewayDirectory(codexHome), "goals");
    const store = createBrowserEnrollmentStore(directory);
    const token = "fixture-control-api-goal-transport";
    await withControlServer(codexHome, token, async (baseUrl) => {
        const read = async () => {
            const response = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status", {
                headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
            });
            assert.equal(response.status, 200);
            return chatgptGoalsStatusSchema.parse(await operationData<unknown>(response));
        };
        const verify = (index: number, contextId: string | null) => {
            const issued = store.begin({
                browserConversationId: `fixture-conversation-${index}`,
                openCliSession: `autodev-goal-${String(index).padStart(12, "0")}`,
                contextId,
                pageId: `fixture-page-${index}`
            });
            const verified = store.confirm(issued.challenge, {
                conversationKey: String(index).repeat(24),
                role: "orchestrator",
                conversationIdentity: `fixture-conversation-${index}`
            });
            assert.ok(verified);
            return verified;
        };
        assert.equal((await read()).automaticContinuationTransport, "unqualified");
        const freshChallenge = store.begin({
            browserConversationId: "fixture-new-conversation",
            openCliSession: "autodev-goal-000000000009",
            contextId: "fixture-profile",
            pageId: "fixture-new-page"
        });
        assert.equal((await read()).automaticContinuationTransport, "unqualified");
        store.revoke(freshChallenge.enrollment.id, "Fixture revoked");
        const legacy = verify(1, null);
        const missingProfile = await read();
        assert.equal(missingProfile.browserTabs?.find((entry) => entry.enrollmentId === legacy.id)?.status, "verified");
        assert.equal(missingProfile.automaticContinuationTransport, "unavailable");
        const healthy = verify(2, "fixture-profile");
        assert.equal((await read()).automaticContinuationTransport, "qualified");
        store.update(healthy.id, (entry) => ({
            ...entry,
            recovery: {
                state: "suspended",
                reason: "Fixture recovery",
                since: new Date().toISOString(),
                attempts: 1,
                nextAttemptAt: null,
                lastError: null
            }
        }));
        assert.equal((await read()).automaticContinuationTransport, "unavailable");
        store.update(healthy.id, (entry) => ({ ...entry, recovery: null }));
        assert.equal((await read()).automaticContinuationTransport, "qualified");
        const recovery = store.beginRecoveryChallenge(healthy.id, {
            openCliSession: "autodev-goal-000000000003",
            contextId: "fixture-profile",
            pageId: "fixture-page-3",
            reason: "Fixture rebind"
        });
        assert.ok(recovery);
        assert.equal((await read()).automaticContinuationTransport, "unavailable");
        store.withdrawChallenge(healthy.id);
        assert.equal((await read()).automaticContinuationTransport, "unavailable");
        store.update(healthy.id, (entry) => ({ ...entry, recovery: null }));
        store.revoke(legacy.id, "Fixture revoked");
        store.revoke(healthy.id, "Fixture revoked");
        assert.equal((await read()).automaticContinuationTransport, "unqualified");
        writeFileSync(path.join(directory, "browser-tabs.json"), "{");
        const unreadable = await read();
        assert.equal(unreadable.browserTabs, null);
        assert.equal(unreadable.automaticContinuationTransport, "unavailable");
    });
});

test("diagnostics joins the actual Runtime goal store by canonical conversation identity", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-session-goal-join-"));
    const codexHome = path.join(root.path, ".codex");
    const directory = path.join(mcpGatewayDirectory(codexHome), "goals");
    const store = createChatgptGoalStore(directory);
    const scope = { conversationKey: "a".repeat(24), role: "orchestrator", workspace: root.path, session: "fixture-goal-session" };
    const goal = store.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "fixture-goal-link",
            title: "Fixture goal",
            acceptanceCriteria: ["Passes"],
            remainingWork: ["Test"]
        })
    );
    assert.ok(goal.goalId);
    assert.equal(
        store.recordLiveness(scope, {
            expectedGoalId: goal.goalId,
            waitReason: "transport_suspended",
            nextRecoveryAction: "re_enroll_saved_conversation",
            waitDetail: "private fixture explanation"
        }),
        true
    );
    const routerLog = path.join(root.path, "router.log");
    const nativeId = `native:chatgpt:${scope.conversationKey}`;
    writeFileSync(
        routerLog,
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp: new Date().toISOString(),
            thread: nativeId,
            clientSurface: "chatgpt",
            outcome: "tool_stop",
            provider: "opencli-chatgpt",
            model: null,
            workspace: "fixture"
        }) + "\n"
    );
    const report = await buildSessionDiagnosticsReport({
        id: nativeId,
        codexHome,
        routerLog,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 10,
        eventsOffset: 0,
        itemsLimit: 10,
        itemsOffset: 0
    });
    assert.equal(report.linkedGoalsStatus, "observed");
    assert.equal(report.linkedGoals?.length, 1);
    assert.equal(report.linkedGoals?.[0]?.goalId, goal.goalId);
    assert.equal(report.linkedGoals?.[0]?.liveness?.waitReason, "transport_suspended");
    assert.equal(report.linkedGoals?.[0]?.liveness?.nextRecoveryAction, "re_enroll_saved_conversation");
    assert.doesNotMatch(JSON.stringify(report), /private fixture explanation/u);
});
