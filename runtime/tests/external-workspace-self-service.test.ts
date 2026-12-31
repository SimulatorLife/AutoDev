import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
    existsSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    truncateSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, CreateTaskResultSchema, TaskSchema } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings, isRecord } from "@simulatorlife/autodev-core";

import { type GatewayAdmission, startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { type CommandsServiceBackendOptions } from "../src/mcp/chatgpt-backend-pool-transport.ts";
import type { ChatgptTurnState } from "../src/mcp/chatgpt-browser-turns.ts";
import {
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_HTML,
    GOAL_UI_MIME,
    GOAL_UI_STATUS_TOOL,
    GOAL_UI_TOOL,
    GOAL_UI_URI
} from "../src/mcp/chatgpt-goal-ui.ts";
import { chatgptGoalSetInputSchema, chatgptGoalUpdateToolInputSchema, createChatgptGoalStore, goalBindingDigests } from "../src/mcp/chatgpt-goals.ts";
import { observeCommandWorkspaceRevision } from "../src/mcp/command-input-revision.ts";
import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import { hostedNativeRequestId } from "../src/mcp/command-task-store.ts";
import { type CommandInputCoverage, parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey, prepareCommand, SANDBOX } from "../src/mcp/commands-execution.ts";
import { resolveCommandsScope, type ResolvedCommandsScope } from "../src/mcp/commands-main.ts";
import { issueCommandsServiceGrantToken, type RuntimeCommandsService, startRuntimeCommandsService } from "../src/mcp/commands-service.ts";
import { createCommandsServiceOriginAuthority } from "../src/mcp/commands-service-origin.ts";
import { CommandsServiceClientTransport } from "../src/mcp/commands-service-transport.ts";
import { createExternalProjectPolicy } from "../src/mcp/external-project-policy.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import { readExternalWorkspaceState, resolveSelectedExternalWorkspace, selectExternalWorkspace } from "../src/mcp/external-workspace-state.ts";
import { createGatewayAdmission, ensureLocalAdmission, gatewayXacpxCoordinatorSession, issueLaunchGrant } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, SESSION_GRANT_TTL_MS } from "../src/mcp/session-grant.ts";
import { createWorkspaceControlOperations, nominatedWorkspacePaths, WORKSPACE_CONTROL_TOOLS } from "../src/mcp/workspace-control.ts";
import { createWorkspaceGoalOperations, type WorkspaceGoalOperationsContext } from "../src/operations/workspace-goals.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { createChatgptConversationRoleStore } from "../src/shared/chatgpt-conversation-roles.ts";
import { mcpGatewayDirectory, readLocalAdmission } from "../src/shared/local-admission.ts";
import { systemObservationHost } from "../src/shared/os-observation.ts";
import { describeRoleAccess, type RoleAccess } from "../src/shared/role-access.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";
import { WORKSPACE_GOAL_TOOL_NAMES } from "../src/shared/tool-names.ts";
import { openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { createWorkspaceLeaseFixture } from "./support/command-workspace-lease.ts";
import { createProcessFixtureScope, sendHostedFixtureTask } from "./support/commands-service-process-fixture.ts";
import { localIpcEndpoint } from "./support/ipc-endpoint.ts";

const A = "1234567890abcdef12345678";
const B = "abcdef1234567890abcdef12";
const ROLE = "orchestrator";

function fixture(directory: string) {
    const home = realpathSync(directory);
    const codexHome = path.join(home, ".codex");
    const projectA = path.join(home, "AutoDev");
    const projectB = path.join(home, "Desktop", "RacingGame");
    const outside = path.join(home, "Library", "Secrets");
    for (const project of [projectA, projectB, outside]) {
        mkdirSync(path.join(project, ".git"), { recursive: true });
    }
    ensureLocalAdmission(codexHome);
    const policy = createExternalProjectPolicy({
        home,
        codexHome,
        repositoryRoot: projectA
    });
    return { home, codexHome, projectA, projectB, outside, policy };
}

async function connectGoalOperations(context: WorkspaceGoalOperationsContext) {
    const cli = createWorkspaceGoalOperations(context);
    const transport = new StreamableHTTPClientTransport(new URL("http://autodev-workspace-goals.local/mcp"), {
        fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    const client = new Client({ name: "workspace-goals-test", version: "1.0.0" });
    await client.connect(transport);
    return {
        client,
        close: async () => {
            await Promise.allSettled([client.close()]);
            await transport.close();
        }
    };
}

test("standing project policy discovers unregistered workspaces without granting container or redirected paths", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-self-service-"));
    const f = fixture(root.path);
    assert.deepEqual(
        f.policy
            .list()
            .map((entry) => entry.name)
            .sort(compareStrings),
        ["AutoDev", "RacingGame"]
    );
    assert.equal(f.policy.resolve("racinggame"), f.projectB);
    assert.equal(f.policy.resolve(path.join(f.projectB, "new.txt"), true), f.projectB);
    for (const denied of [f.home, f.codexHome, f.outside, path.dirname(f.projectB), "/"]) {
        assert.throws(() => f.policy.resolve(denied));
    }
    const alias = path.join(f.home, "Alias");
    symlinkSync(f.outside, alias, "dir");
    assert.throws(() => f.policy.resolve(alias));
    assert.throws(() => f.policy.resolve(path.join(alias, "new.txt"), true));
    const duplicate = path.join(f.home, "Projects", "RacingGame");
    mkdirSync(path.join(duplicate, ".git"), { recursive: true });
    assert.throws(() => f.policy.resolve("RacingGame"), /ambiguous/u);
    assert.equal(f.policy.resolve(f.projectB), f.projectB);
});

test("only known workspace-bearing schemas can nominate a first assignment", () => {
    assert.deepEqual(
        nominatedWorkspacePaths("filesystem", "read_text_file", {
            path: "/project/file"
        }),
        ["/project/file"]
    );
    assert.deepEqual(
        nominatedWorkspacePaths("filesystem", "read_text_file", {
            path: "relative"
        }),
        []
    );
    assert.deepEqual(
        nominatedWorkspacePaths("filesystem", "read_multiple_files", {
            paths: ["/a", "relative"]
        }),
        []
    );
    assert.deepEqual(nominatedWorkspacePaths("commands", "git_status", { path: "/project" }), []);
    assert.deepEqual(nominatedWorkspacePaths("xacpx", "delegate_request", { task: "/project" }), []);
    assert.deepEqual(
        nominatedWorkspacePaths("xacpx", "delegate_request", {
            workingDirectory: "/project"
        }),
        ["/project"]
    );
});

test("self-service assignments are idempotent, renewal preserves scope, switching requires explicit settlement and revocation persists", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-self-service-"));
    const f = fixture(root.path);
    const keys = readLocalAdmission(f.codexHome);
    assert.ok(keys);
    const now = Date.now();
    const first = selectExternalWorkspace(f, {
        conversationKey: A,
        role: ROLE,
        nomination: "AutoDev",
        now
    });
    const second = selectExternalWorkspace(f, {
        conversationKey: B,
        role: ROLE,
        nomination: "RacingGame",
        now
    });
    assert.notEqual(first.session, second.session);
    assert.deepEqual(
        selectExternalWorkspace(f, {
            conversationKey: A,
            role: ROLE,
            nomination: f.projectA,
            now
        }),
        first
    );
    assert.throws(
        () =>
            selectExternalWorkspace(f, {
                conversationKey: A,
                role: ROLE,
                nomination: f.projectB,
                now
            }),
        /already bound/u
    );
    assert.throws(
        () =>
            selectExternalWorkspace(f, {
                conversationKey: A,
                role: ROLE,
                nomination: f.projectB,
                change: true,
                now
            }),
        /active or unsettled/u
    );
    const renewed = resolveSelectedExternalWorkspace(f, keys.secret, {
        conversationKey: A,
        role: ROLE,
        now: now + SESSION_GRANT_TTL_MS + 1
    });
    assert.equal(renewed?.session, first.session);
    assert.equal(renewed?.workspace, f.projectA);
    const changed = selectExternalWorkspace(f, {
        conversationKey: A,
        role: ROLE,
        nomination: f.projectB,
        change: true,
        canChange: () => true,
        now: now + SESSION_GRANT_TTL_MS + 2
    });
    assert.notEqual(changed.session, first.session);
    assert.notEqual(changed.session, second.session);
    revokeExternalWorkspace({
        codexHome: f.codexHome,
        conversationKey: A,
        role: ROLE,
        now: now + SESSION_GRANT_TTL_MS + 3
    });
    assert.equal(
        resolveSelectedExternalWorkspace(f, keys.secret, {
            conversationKey: A,
            role: ROLE,
            now: now + SESSION_GRANT_TTL_MS + 4
        }),
        null
    );
    assert.throws(
        () =>
            selectExternalWorkspace(f, {
                conversationKey: A,
                role: ROLE,
                nomination: f.projectA,
                now: now + SESSION_GRANT_TTL_MS + 5
            }),
        /revoked/u
    );
    const override = admitExternalWorkspace({
        codexHome: f.codexHome,
        env: { HOME: f.home, CODEX_HOME: f.codexHome },
        conversationKey: A,
        role: ROLE,
        workspace: f.projectA,
        admittedBy: "operator",
        now: now + SESSION_GRANT_TTL_MS + 6
    });
    assert.equal(
        resolveSelectedExternalWorkspace(f, keys.secret, {
            conversationKey: A,
            role: ROLE,
            now: now + SESSION_GRANT_TTL_MS + 7
        })?.session,
        override.binding.session
    );
});

test("a restarted gateway retains probe receipts and recovers continuation settlement", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-probe-restart-"));
    const f = fixture(root.path);
    const start = async () => {
        const admission = createGatewayAdmission({
            repositoryRoot: f.projectA,
            home: f.home,
            codexHome: f.codexHome,
            node: process.execPath,
            catalogueWorkspace: f.projectA,
            runtimeSource: path.resolve(import.meta.dirname, "../src")
        });
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.workspace": {
                        kind: "workspace-control",
                        server: "workspace",
                        role: ROLE,
                        tools: [...WORKSPACE_CONTROL_TOOLS]
                    },
                    "orchestrator.workspace-goals": {
                        kind: "workspace-goals",
                        server: "workspace-goals",
                        role: ROLE,
                        tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                    }
                }
            },
            { gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome }, admission }
        );
        const workspaceClient = new Client({ name: "goal-probe-restart-workspace", version: "1.0.0" });
        const goalClient = new Client({ name: "goal-probe-restart-operations", version: "1.0.0" });
        const close = async () => {
            await Promise.allSettled([workspaceClient.close(), goalClient.close(), pool.close()]);
        };
        try {
            const workspaceTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            });
            const goalTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace-goals`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            });
            await Promise.all([workspaceClient.connect(workspaceTransport), goalClient.connect(goalTransport)]);
        } catch (error) {
            await close();
            throw error;
        }
        const goalTools = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
        return {
            call: (conversation: string, name: string, arguments_: Record<string, unknown>) =>
                (goalTools.has(name) ? goalClient : workspaceClient).callTool({
                    name,
                    arguments: arguments_,
                    _meta: { "openai/session": conversation }
                }),
            close
        };
    };
    const first = await start();
    let unclaimed: string;
    let probeId: string;
    let probeSettlementToken: string;
    let unclaimedContinuation: Record<string, unknown>;
    let claimedContinuation: Record<string, unknown>;
    let continuationSettlementToken: string;
    const reserve = async (conversation: string) => {
        const response = await first.call(conversation, "request_goal_continuation", { expectedRevision: 1 });
        assert.ok(isRecord(response.structuredContent));
        const { dispatchId, continuationPermit: permit } = response.structuredContent;
        assert.equal(response.structuredContent.continuationReady, true);
        assert.equal(typeof dispatchId, "string");
        assert.equal(typeof permit, "string");
        return { action: "claim", dispatchId, permit, expectedRevision: 1 };
    };
    try {
        const issued = await first.call("claimed-probe", GOAL_UI_TOOL, { mode: "automatic" });
        assert.ok(isRecord(issued.structuredContent) && typeof issued.structuredContent.probePermit === "string");
        const issuedStatus = (await first.call("claimed-probe", GOAL_UI_STATUS_TOOL, {})).structuredContent;
        assert.ok(isRecord(issuedStatus) && typeof issuedStatus.probeId === "string");
        probeId = issuedStatus.probeId;
        const probePermit = issued.structuredContent.probePermit;
        for (const claimInput of [
            { permit: probePermit },
            { permit: probePermit, widgetResourceUri: "ui://autodev/goal-probe-v4-3-6.html" },
            { permit: probePermit, widgetResourceUri: GOAL_UI_URI, outcome: "acknowledged" }
        ]) {
            assert.equal((await first.call("claimed-probe", GOAL_UI_CLAIM_TOOL, claimInput)).isError, true);
        }
        assert.partialDeepStrictEqual((await first.call("claimed-probe", GOAL_UI_STATUS_TOOL, {})).structuredContent, {
            status: "issued",
            probeId
        });
        const claimed = await first.call("claimed-probe", GOAL_UI_CLAIM_TOOL, {
            permit: probePermit,
            widgetResourceUri: GOAL_UI_URI
        });
        assert.ok(isRecord(claimed.structuredContent) && claimed.structuredContent.probeAuthorized === true);
        assert.equal(claimed.structuredContent.probeId, probeId);
        assert.ok(typeof claimed.structuredContent.settlementToken === "string");
        probeSettlementToken = claimed.structuredContent.settlementToken;
        const another = await first.call("unclaimed-probe", GOAL_UI_TOOL, { mode: "automatic" });
        assert.ok(isRecord(another.structuredContent) && typeof another.structuredContent.probePermit === "string");
        unclaimed = another.structuredContent.probePermit;
        for (const conversation of ["unclaimed-continuation", "claimed-continuation"]) {
            const goal = await first.call(conversation, "set_goal", {
                title: "Verify restart recovery",
                allowUserConfirmedFallback: true,
                rawCommand: "/goal Verify restart recovery",
                workspace: f.projectA,
                expectedRevision: 0,
                idempotencyKey: "restart-continuation-goal",
                acceptanceCriteria: ["Tests pass"]
            });
            assert.notEqual(goal.isError, true);
        }
        unclaimedContinuation = await reserve("unclaimed-continuation");
        claimedContinuation = await reserve("claimed-continuation");
        const claim = await first.call("claimed-continuation", "goal_continuation_bridge", claimedContinuation);
        assert.ok(isRecord(claim.structuredContent) && claim.structuredContent.continuationAuthorized === true);
        assert.ok(typeof claim.structuredContent.settlementToken === "string");
        continuationSettlementToken = claim.structuredContent.settlementToken;
        assert.notEqual(
            (
                await first.call("claimed-continuation", "update_goal", {
                    expectedRevision: 1,
                    idempotencyKey: "restart-continuation-progress",
                    progressSummary: "Recorded progress."
                })
            ).isError,
            true
        );
        assert.notEqual(
            (
                await first.call("claimed-continuation", "update_goal", {
                    expectedRevision: 2,
                    idempotencyKey: "restart-continuation-completion",
                    status: "completion_requested",
                    evidence: ["Requested verification"],
                    completionReport: { summary: "Done", criteria: [{ criterion: "Tests pass", status: "met", evidence: "Requested verification" }] }
                })
            ).isError,
            true
        );
    } finally {
        await first.close();
    }
    const restarted = await start();
    try {
        assert.partialDeepStrictEqual((await restarted.call("claimed-probe", GOAL_UI_STATUS_TOOL, {})).structuredContent, {
            status: "claimed",
            probeId,
            widgetResourceUri: GOAL_UI_URI,
            hostDelivery: "not_observed",
            widgetBridgeOutcome: "not_observed"
        });
        const probeReport = { settlementToken: probeSettlementToken, outcome: "acknowledged" };
        assert.equal((await restarted.call("unrelated-probe", GOAL_UI_CLAIM_TOOL, probeReport)).isError, true);
        assert.deepEqual((await restarted.call("claimed-probe", GOAL_UI_CLAIM_TOOL, probeReport)).structuredContent, {
            probeOutcomeRecorded: true
        });
        assert.deepEqual((await restarted.call("claimed-probe", GOAL_UI_CLAIM_TOOL, probeReport)).structuredContent, {
            probeOutcomeRecorded: true
        });
        assert.equal(
            (
                await restarted.call("claimed-probe", GOAL_UI_CLAIM_TOOL, {
                    ...probeReport,
                    outcome: "denied"
                })
            ).isError,
            true
        );
        assert.partialDeepStrictEqual((await restarted.call("claimed-probe", GOAL_UI_STATUS_TOOL, {})).structuredContent, {
            status: "claimed",
            probeId,
            widgetResourceUri: GOAL_UI_URI,
            hostDelivery: "not_observed",
            widgetBridgeOutcome: "acknowledged"
        });
        assert.partialDeepStrictEqual((await restarted.call("unclaimed-probe", GOAL_UI_STATUS_TOOL, {})).structuredContent, {
            status: "invalidated",
            hostDelivery: "not_observed"
        });
        assert.deepEqual((await restarted.call("unrelated-probe", GOAL_UI_STATUS_TOOL, {})).structuredContent, {
            status: "not_observed",
            hostDelivery: "not_observed",
            widgetBridgeOutcome: "not_observed"
        });
        assert.equal(
            (
                await restarted.call("unclaimed-probe", GOAL_UI_CLAIM_TOOL, {
                    permit: unclaimed,
                    widgetResourceUri: GOAL_UI_URI
                })
            ).isError,
            true
        );
        assert.equal((await restarted.call("unclaimed-probe", GOAL_UI_TOOL, { mode: "automatic" })).isError, true);
        assert.equal(readExternalWorkspaceState(f.codexHome).bindings.length, 2);

        const recoveredClaim = await restarted.call("unclaimed-continuation", "goal_continuation_bridge", unclaimedContinuation);
        assert.partialDeepStrictEqual(recoveredClaim.structuredContent, { continuationAuthorized: true });
        assert.equal((await restarted.call("unclaimed-continuation", "goal_continuation_bridge", unclaimedContinuation)).isError, true);
        const pending = await restarted.call("unclaimed-continuation", "request_goal_continuation", { expectedRevision: 1 });
        assert.partialDeepStrictEqual(pending.structuredContent, {
            continuationReady: false,
            waitReason: "dispatch_in_flight"
        });
        assert.partialDeepStrictEqual(
            (
                await restarted.call("unclaimed-continuation", "get_goal", {
                    dispatchId: unclaimedContinuation.dispatchId
                })
            ).structuredContent,
            { revision: 1, goal: { status: "open" } }
        );
        assert.partialDeepStrictEqual(
            (
                await restarted.call("claimed-continuation", "get_goal", {
                    dispatchId: claimedContinuation.dispatchId
                })
            ).isError,
            true
        );

        const retainedClaim = await restarted.call("claimed-continuation", "request_goal_continuation", { expectedRevision: 3 });
        assert.partialDeepStrictEqual(retainedClaim.structuredContent, {
            continuationReady: false,
            waitReason: "dispatch_in_flight"
        });
        const status = await restarted.call("claimed-continuation", "get_goal", {});
        assert.ok(Array.isArray(status.content));
        const text = status.content[0];
        assert.ok(isRecord(text) && typeof text.text === "string");
        assert.partialDeepStrictEqual(JSON.parse(text.text), {
            goal: {
                // The claimed continuation holds completion; the goal stays open.
                status: "open",
                inFlightDispatch: { dispatchId: claimedContinuation.dispatchId, status: "claimed" }
            }
        });
        assert.equal(text.text.includes(continuationSettlementToken), false);
        assert.equal(text.text.includes(createHash("sha256").update(continuationSettlementToken).digest("hex")), false);
        const report = {
            action: "settle",
            dispatchId: claimedContinuation.dispatchId,
            outcome: "acknowledged",
            settlementToken: continuationSettlementToken
        };
        assert.equal((await restarted.call("unclaimed-continuation", "goal_continuation_bridge", report)).isError, true);
        assert.equal(
            (
                await restarted.call("claimed-continuation", "goal_continuation_bridge", {
                    ...report,
                    settlementToken: claimedContinuation.permit
                })
            ).isError,
            true
        );
        const settled = await restarted.call("claimed-continuation", "goal_continuation_bridge", report);
        assert.deepEqual(settled.structuredContent, { settled: true, outcome: "acknowledged" });
        assert.deepEqual(
            (await restarted.call("claimed-continuation", "goal_continuation_bridge", report)).structuredContent,
            settled.structuredContent
        );
        assert.equal(
            (
                await restarted.call("claimed-continuation", "goal_continuation_bridge", {
                    ...report,
                    outcome: "denied"
                })
            ).isError,
            true
        );
        const after = await restarted.call("claimed-continuation", "get_goal", {});
        assert.ok(Array.isArray(after.content) && isRecord(after.content[0]) && typeof after.content[0].text === "string");
        assert.partialDeepStrictEqual(JSON.parse(after.content[0].text), {
            goal: { inFlightDispatch: null, observedUsage: { continuationsDispatched: 1 } }
        });

        const cancelled = await restarted.call("unclaimed-continuation", "update_goal", {
            expectedRevision: 1,
            idempotencyKey: "cancel-with-an-active-claim",
            status: "cancelled"
        });
        assert.notEqual(cancelled.isError, true);
        assert.partialDeepStrictEqual(
            (await restarted.call("unclaimed-continuation", "request_goal_continuation", { expectedRevision: 2 })).structuredContent,
            { continuationReady: false, stopped: true, stopCode: "user_cancelled" }
        );
        assert.ok(isRecord(recoveredClaim.structuredContent));
        assert.equal(typeof recoveredClaim.structuredContent.settlementToken, "string");
        const lateReport = {
            action: "settle",
            dispatchId: unclaimedContinuation.dispatchId,
            outcome: "acknowledged",
            settlementToken: recoveredClaim.structuredContent.settlementToken
        };
        const late = await restarted.call("unclaimed-continuation", "goal_continuation_bridge", lateReport);
        assert.deepEqual(late.structuredContent, { settled: true, outcome: "acknowledged" });
        assert.deepEqual(
            (await restarted.call("unclaimed-continuation", "goal_continuation_bridge", lateReport)).structuredContent,
            late.structuredContent
        );
        const afterCancel = await restarted.call("unclaimed-continuation", "get_goal", {});
        assert.ok(Array.isArray(afterCancel.content) && isRecord(afterCancel.content[0]) && typeof afterCancel.content[0].text === "string");
        assert.partialDeepStrictEqual(JSON.parse(afterCancel.content[0].text), {
            goal: {
                status: "cancelled",
                stopReason: { code: "user_cancelled" },
                inFlightDispatch: null,
                observedUsage: { continuationsDispatched: 1 }
            }
        });
    } finally {
        await restarted.close();
    }
});

test("workspace switching fences every goal operation until settlement", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-switch-fence-"));
    const f = fixture(root.path);
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    const control = admission.workspaceControl;
    assert.ok(control);
    control.select(A, ROLE, f.projectA, false);
    let isChanging = false;
    let inspections = 0;
    const goalConnection = await connectGoalOperations({
        role: ROLE,
        control,
        conversationKey: () => A,
        isWorkspaceChanging(key, role) {
            return key === A && role === ROLE && isChanging;
        },
        inspectScopeActivity: () => {
            inspections++;
            return { busy: false };
        }
    });
    const { client } = goalConnection;
    try {
        const call = (name: string, arguments_: Record<string, unknown>) => client.callTool({ name, arguments: arguments_ });
        const initial = {
            title: "Goal fence test",
            allowUserConfirmedFallback: true,
            rawCommand: "/goal Test the workspace fence",
            expectedRevision: 0,
            idempotencyKey: "goal-fence-set-0001"
        };
        assert.equal((await call("set_goal", initial)).isError ?? false, false);
        isChanging = true;
        for (const [name, arguments_] of [
            ["get_goal", {}],
            ["set_goal", initial],
            [
                "update_goal",
                {
                    expectedRevision: 1,
                    idempotencyKey: "goal-fence-update-0001",
                    status: "paused",
                    rawCommand: "/goal pause"
                }
            ],
            [
                "clear_goal",
                {
                    expectedRevision: 1,
                    idempotencyKey: "goal-fence-clear-0001",
                    rawCommand: "/goal clear"
                }
            ]
        ] as const) {
            const response = await call(name, arguments_);
            assert.equal(response.isError, true);
            assert.match(JSON.stringify(response), /workspace change is in progress/u);
        }
        isChanging = false;
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = {
            conversationKey: A,
            role: ROLE,
            workspace: binding.workspace,
            session: binding.session
        };
        const pause = { expectedRevision: 1, idempotencyKey: "goal-fence-update-0001", status: "paused" };
        for (const invalid of [pause, { ...pause, rawCommand: "> /goal pause" }]) {
            assert.equal((await call("update_goal", invalid)).isError, true);
            assert.equal(control.goals.get(scope).goal?.status, "open");
        }
        assert.notEqual((await call("update_goal", { ...pause, rawCommand: "/goal pause" })).isError, true);
        assert.equal(control.goals.get(scope).goal?.status, "paused");

        const prematureCompletion = await call("update_goal", {
            expectedRevision: 2,
            idempotencyKey: "goal-fence-completion-0001",
            status: "completion_requested",
            acceptanceCriteria: ["Work is reviewed"],
            completionReport: { summary: "Reviewed", criteria: [{ criterion: "Work is reviewed", status: "met", evidence: "Review completed" }] },
            evidence: ["Review completed"]
        });
        assert.equal(prematureCompletion.isError, true);
        assert.match(JSON.stringify(prematureCompletion), /Resume the paused or blocked goal/u);
        const resume = { expectedRevision: 2, idempotencyKey: "goal-fence-resume-0001", status: "open" };
        for (const invalid of [resume, { ...resume, rawCommand: "/goal pause" }]) {
            assert.equal((await call("update_goal", invalid)).isError, true);
            assert.equal(control.goals.get(scope).goal?.status, "paused");
        }
        assert.notEqual((await call("update_goal", { ...resume, rawCommand: "/goal resume" })).isError, true);
        assert.equal(control.goals.get(scope).goal?.status, "open");

        const completion = {
            expectedRevision: 3,
            idempotencyKey: "goal-fence-check-completion",
            status: "completion_requested",
            acceptanceCriteria: ["Work is reviewed"],
            evidence: ["Review completed"],
            completionReport: { summary: "Reviewed", criteria: [{ criterion: "Work is reviewed", status: "met", evidence: "Review completed" }] }
        };
        // A check still running holds completion, and the goal keeps working.
        assert.equal(
            control.goals.recordObservedCheck(scope, {
                source: "gateway_command",
                name: "test",
                outcome: "pending",
                startedAt: new Date().toISOString()
            }),
            true
        );
        const requested = await call("update_goal", completion);
        assert.notEqual(requested.isError, true);
        assert.match(JSON.stringify(requested.structuredContent), /Observed checks have not settled/u);
        assert.equal(control.goals.get(scope).goal?.status, "open");
        assert.equal(inspections, 2);
        assert.deepEqual(await call("update_goal", completion), requested);
        assert.equal(inspections, 2);

        const remediation = {
            expectedRevision: 4,
            idempotencyKey: "goal-fence-remediation",
            status: "open"
        };
        const opened = await call("update_goal", remediation);
        assert.notEqual(opened.isError, true);
        assert.notEqual(
            (
                await call("update_goal", {
                    expectedRevision: 5,
                    idempotencyKey: "goal-fence-human-pause",
                    status: "paused",
                    humanSteering: true
                })
            ).isError,
            true
        );
        assert.equal(control.goals.get(scope).goal?.status, "paused");

        assert.deepEqual(await call("update_goal", remediation), opened);
        assert.equal(control.goals.get(scope).goal?.status, "paused");
        const newResume = await call("update_goal", {
            ...remediation,
            expectedRevision: 6,
            idempotencyKey: "goal-fence-fresh-resume"
        });
        assert.equal(newResume.isError, true);
        assert.match(JSON.stringify(newResume), /requires the exact \/goal resume command/u);

        const clear = { expectedRevision: 6, idempotencyKey: "goal-fence-clear-0001" };
        for (const invalid of [clear, { ...clear, rawCommand: "  /goal clear" }]) {
            assert.equal((await call("clear_goal", invalid)).isError, true);
            assert.equal(control.goals.get(scope).revision, 6);
            assert.equal(inspections, 2);
        }
        assert.notEqual((await call("clear_goal", { ...clear, rawCommand: "/goal clear" })).isError, true);
        assert.equal(control.goals.get(scope).goal, null);
        assert.equal(inspections, 3);

        const restartedGoal = await call("set_goal", {
            ...initial,
            expectedRevision: 7,
            idempotencyKey: "goal-fence-recovery-set",
            remainingWork: ["Repair validation"]
        });
        assert.notEqual(restartedGoal.isError, true);
        const recovery = await call("update_goal", {
            expectedRevision: 8,
            idempotencyKey: "goal-fence-recovery-stop",
            status: "blocked",
            stopCode: "external_blocker",
            stopMessage: "Tests failed on changed inputs",
            progressPercent: 100
        });
        assert.notEqual(recovery.isError, true);
        assert.partialDeepStrictEqual(recovery.structuredContent, { goalStatus: "open", stopReason: null });
        assert.match(JSON.stringify(recovery.structuredContent), /"recoveryRequired":"/u);
        assert.equal(control.goals.get(scope).goal?.progressPercent, 99);

        const external = await call("update_goal", {
            expectedRevision: 9,
            idempotencyKey: "goal-fence-external-stop",
            status: "blocked",
            stopCode: "external_blocker",
            blockerEvidence: {
                kind: "permission_denied",
                attemptedRecovery: "Checked the authorized workspace grants",
                requiredAction: "Operator must approve the missing grant"
            }
        });
        assert.notEqual(external.isError, true);
        assert.partialDeepStrictEqual(external.structuredContent, { goalStatus: "blocked", stopReason: { code: "external_blocker" } });
        assert.match(control.goals.get(scope).goal?.stopReason?.message ?? "", /Operator must approve/u);
    } finally {
        await goalConnection.close();
    }
});

test("narrowed continuation grants cannot reserve a turn without an app bridge", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-widget-grants-"));
    const f = fixture(root.path);
    const { workspaceControl: control } = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    assert.ok(control);
    control.select(A, ROLE, f.projectA, false);
    const goalConnection = await connectGoalOperations({
        role: ROLE,
        control,
        conversationKey: () => A,
        continuationWidget: false
    });
    const { client } = goalConnection;
    try {
        assert.deepEqual(client.getServerCapabilities()?.resources, { listChanged: true });
        const listed = await client.listTools();
        assert.equal(listed.tools.find((tool) => tool.name === "request_goal_continuation")?._meta?.ui, undefined);
        assert.deepEqual(listed.tools.find((tool) => tool.name === "set_goal")?._meta?.ui, { resourceUri: GOAL_UI_URI });
        const input = {
            title: "Test a narrowed role",
            rawCommand: "/goal Test a narrowed role",
            expectedRevision: 0,
            idempotencyKey: "goal-widget-grants-set"
        };
        // Goal registration persists, while automatic follow-up stays
        // unavailable because this role has no app bridge.
        const accepted = await client.callTool({ name: "set_goal", arguments: input });
        assert.notEqual(accepted.isError, true, JSON.stringify(accepted.content));
        const binding = control.get(A, ROLE)!;
        const scope = { conversationKey: A, role: ROLE, ...binding };
        assert.notEqual(control.goals.get(scope).goal, null);
        const response = await client.callTool({
            name: "request_goal_continuation",
            arguments: { expectedRevision: 1 }
        });
        assert.partialDeepStrictEqual(response.structuredContent, {
            continuationReady: false,
            continuationTransport: "unavailable",
            continuationsRemaining: 20,
            stopCode: "transport_unavailable"
        });
        const current = await client.callTool({ name: "get_goal", arguments: {} });
        assert.ok(Array.isArray(current.content));
        const entry = current.content[0];
        assert.ok(isRecord(entry) && typeof entry.text === "string");
        assert.partialDeepStrictEqual(JSON.parse(entry.text), {
            userConfirmedContinuation: "unavailable",
            goal: { inFlightDispatch: null }
        });
    } finally {
        await goalConnection.close();
    }
});

test("only the conversation that received an enrollment challenge verifies its browser tab", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-browser-enroll-"));
    const f = fixture(root.path);
    const { workspaceControl: control } = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    assert.ok(control?.browserTabs);
    control.select(A, ROLE, f.projectA, false);
    let conversation = A;
    let recoveryObservation: ChatgptTurnState | null = null;
    const browserDriver = {
        observe: async (target: { readonly pageId: string }) => {
            assert.equal(target.pageId, "RECOVERED-PAGE");
            return recoveryObservation ?? assert.fail("unexpected browser observation");
        },
        send: async () => assert.fail("unexpected submission"),
        unbind: async () => assert.fail("unexpected unbind")
    };
    const goalConnection = await connectGoalOperations({
        role: ROLE,
        control,
        browserDriver,
        conversationKey: () => conversation,
        conversationIdentity: () => `raw-${conversation}`,
        inspectScopeActivity: () => ({ busy: false })
    });
    const { client } = goalConnection;
    try {
        const { challenge } = control.browserTabs.begin({
            browserConversationId: "6b119978-6f5c-83e8-950b-a11aa23bc2a2",
            openCliSession: "autodev-goal-0123456789ab",
            contextId: "verified-profile",
            pageId: "0123456789ABCDEF0123456789ABCDEF"
        });
        const getGoal = (input: Record<string, unknown>) => client.callTool({ name: "get_goal", arguments: input });
        assert.equal((await getGoal({ enrollmentChallenge: "z".repeat(32) })).isError, true);
        assert.equal((await getGoal({ enrollmentChallenge: challenge, dispatchId: "00000000-0000-4000-8000-000000000001" })).isError, true);
        assert.partialDeepStrictEqual((await getGoal({})).structuredContent, { continuationTransport: "unqualified" });

        assert.partialDeepStrictEqual((await getGoal({ enrollmentChallenge: challenge })).structuredContent, {
            continuationTransport: "enrolled_browser_tab"
        });
        assert.partialDeepStrictEqual(control.browserTabs.verifiedFor(A, ROLE), {
            status: "verified",
            conversationIdentity: `raw-${A}`
        });
        // A used challenge cannot verify another conversation.
        conversation = B;
        assert.equal((await getGoal({ enrollmentChallenge: challenge })).isError, true);
        assert.equal(control.browserTabs.verifiedFor(B, ROLE), null);
        conversation = A;

        // The enrolled tab owns continuation: no widget reservation beside it.
        assert.notEqual(
            (
                await client.callTool({
                    name: "set_goal",
                    arguments: {
                        title: "Continue through the enrolled tab",
                        rawCommand: "/goal Continue through the enrolled tab",
                        expectedRevision: 0,
                        idempotencyKey: "goal-browser-enrollment-set"
                    }
                })
            ).isError,
            true
        );
        assert.partialDeepStrictEqual(
            (
                await client.callTool({
                    name: "request_goal_continuation",
                    arguments: { expectedRevision: 1 }
                })
            ).structuredContent,
            {
                continuationReady: false,
                continuationTransport: "qualified",
                waitReason: "automatic_browser_continuation"
            }
        );
        assert.partialDeepStrictEqual((await getGoal({})).structuredContent, { goal: { inFlightDispatch: null } });

        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = { ...binding, conversationKey: A, role: ROLE };
        const enrollment = control.browserTabs.verifiedFor(A, ROLE);
        assert.ok(enrollment);
        const now = Date.now();
        const reserved = control.goals.beginContinuationDispatch(scope, {
            expectedRevision: 1,
            mode: "automatic",
            transportState: "qualified",
            automaticReadiness: { enrollmentId: enrollment.id, turnKey: "observed-turn", observedAt: now },
            now
        });
        assert.ok(reserved.dispatched);
        const claim = control.goals.settleContinuationDispatch(scope, { dispatchId: reserved.dispatchId, outcome: "claimed", now });
        assert.ok(claim.settlementToken);
        const settlementToken = claim.settlementToken;
        control.browserTabs.update(enrollment.id, (entry) => ({
            ...entry,
            inFlight: {
                dispatchId: reserved.dispatchId,
                revision: reserved.revision,
                settlementToken,
                baselinePromptId: "original-prompt",
                baselineJournal: "00000000-0000-4000-8000-000000000001",
                claimedAt: new Date(now).toISOString(),
                sentAt: null,
                sendResult: "pending"
            }
        }));
        // A lookup must not acknowledge a claim before the durable send boundary.
        assert.equal((await getGoal({ dispatchId: reserved.dispatchId })).isError, true);
        assert.equal(control.goals.get(scope).goal?.observedUsage.continuationsDispatched, 0);
        control.browserTabs.update(enrollment.id, (entry) => ({
            ...entry,
            inFlight: entry.inFlight ? { ...entry.inFlight, sentAt: new Date(now).toISOString(), sendResult: "acknowledged" } : null
        }));
        conversation = B;
        assert.equal((await getGoal({ dispatchId: reserved.dispatchId })).isError, true);
        conversation = A;
        assert.equal((await getGoal({ dispatchId: randomUUID() })).isError, true);
        assert.equal(control.goals.get(scope).goal?.observedUsage.continuationsDispatched, 0);
        const exactLookup = await getGoal({ dispatchId: reserved.dispatchId });
        assert.notEqual(exactLookup.isError, true, JSON.stringify(exactLookup));
        assert.partialDeepStrictEqual(control.goals.get(scope).goal, {
            inFlightDispatch: null,
            observedUsage: { continuationsDispatched: 1 }
        });
        assert.partialDeepStrictEqual(control.goals.get(scope).goal?.recentDispatches.at(-1), {
            dispatchId: reserved.dispatchId,
            status: "acknowledged",
            deliveryEvidence: "authenticated_lookup"
        });
        assert.notEqual((await getGoal({ dispatchId: reserved.dispatchId })).isError, true);
        assert.equal(control.goals.get(scope).goal?.observedUsage.continuationsDispatched, 1);

        control.browserTabs.update(enrollment.id, (entry) => ({ ...entry, inFlight: null }));
        const goal = control.goals.get(scope).goal;
        assert.ok(goal);
        const issuedAt = Date.now();
        const journalId = "00000000-0000-4000-8000-000000000002";
        const recovered = control.browserTabs.beginRecoveryChallenge(
            enrollment.id,
            {
                openCliSession: "autodev-goal-0123456789ac",
                contextId: null,
                pageId: "RECOVERED-PAGE",
                reason: "Browser restarted",
                recoveryTurn: {
                    goalId: goal.id,
                    pendingTurnKey: journalId + ":1:baseline",
                    baselinePromptId: "baseline",
                    baselineJournal: journalId,
                    baselineUserUnitCount: 2
                }
            },
            issuedAt
        );
        assert.ok(recovered);
        recoveryObservation = {
            host: "chatgpt.com",
            conversationId: enrollment.browserConversationId,
            unitCount: 6,
            userUnitCount: 3,
            assistantUnitCount: 3,
            lastRole: "assistant",
            lastAssistantFinal: false,
            lastUserPromptId: "recovery-prompt",
            composerReady: true,
            composerHasDraft: false,
            generating: true,
            journal: {
                instanceId: journalId,
                installedAt: issuedAt - 1000,
                generating: true,
                generationStartedAt: issuedAt,
                generationEndedAt: null,
                generations: 1,
                lastMutationAt: issuedAt,
                stopActivatedAt: null,
                humanSubmitAt: null,
                humanInputAt: null,
                automatedInput: false
            },
            observedAt: issuedAt
        };
        assert.notEqual((await getGoal({ enrollmentChallenge: recovered.challenge })).isError, true);
        assert.equal(control.browserTabs.verifiedFor(A, ROLE)?.recoveryTurn?.confirmedPromptId, "recovery-prompt");
        assert.equal(control.goals.get(scope).goal?.observedUsage.continuationsDispatched, 1);
    } finally {
        await goalConnection.close();
    }
});

test("browser-owned continuation applies canonical preflight and never issues a competing widget", async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-browser-owned-preflight-"));
    const f = fixture(root.path);
    const { workspaceControl: control } = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    assert.ok(control?.browserTabs);
    const browserTabs = control.browserTabs;
    let conversation = A;
    const setup = (key: string, page: string) => {
        control.select(key, ROLE, f.projectA, false);
        const enrollment = browserTabs.begin({
            browserConversationId: "browser-" + page,
            openCliSession: "autodev-goal-" + key.slice(0, 12),
            contextId: "verified-profile",
            pageId: page
        });
        const verified = browserTabs.confirm(enrollment.challenge, { conversationKey: key, conversationIdentity: "raw-" + key, role: ROLE });
        assert.ok(verified);
        const binding = control.get(key, ROLE);
        assert.ok(binding);
        return { enrollment: verified, scope: { ...binding, conversationKey: key, role: ROLE } };
    };
    const { enrollment, scope } = setup(A, "page-a");
    const goalConnection = await connectGoalOperations({
        role: ROLE,
        control,
        continuationWidget: true,
        conversationKey: () => conversation,
        conversationIdentity: () => "raw-" + conversation,
        inspectScopeActivity: () => assert.fail("a browser-owned request must never inspect for a competing widget")
    });
    try {
        const call = (name: string, arguments_: Record<string, unknown> = {}) => goalConnection.client.callTool({ name, arguments: arguments_ });
        const request = (arguments_: Record<string, unknown>) => call("request_goal_continuation", arguments_);
        assert.equal((await request({ expectedRevision: 0 })).isError, true, "enrollment alone is not an active goal");
        control.goals.set(
            scope,
            chatgptGoalSetInputSchema.parse({ title: "Browser owns continuation", expectedRevision: 0, idempotencyKey: "browser-owned-goal" })
        );
        assert.partialDeepStrictEqual((await call("get_goal")).structuredContent, {
            continuationTransport: "enrolled_browser_tab",
            userConfirmedContinuation: "unavailable"
        });
        assert.equal((await request({ expectedRevision: 0 })).isError, true, "stale request must be refused");
        assert.partialDeepStrictEqual((await request({ expectedRevision: 1, mode: "automatic" })).structuredContent, {
            continuationReady: false,
            continuationTransport: "qualified",
            waitReason: "automatic_browser_continuation",
            stopped: false
        });
        assert.equal(control.goals.get(scope).goal?.inFlightDispatch, null);

        const nowIso = new Date().toISOString();
        browserTabs.update(enrollment.id, (entry) => ({
            ...entry,
            recovery: { state: "transient_loss", reason: "Bridge reconnecting", since: nowIso, attempts: 1, nextAttemptAt: nowIso, lastError: null }
        }));
        assert.partialDeepStrictEqual((await request({ expectedRevision: 1 })).structuredContent, {
            continuationReady: false,
            continuationTransport: "unavailable",
            stopCode: "transport_unavailable",
            stopped: false
        });
        // A legacy binding never claims healthy transport, even before the
        // browser coordinator has observed it and persisted suspension.
        browserTabs.update(enrollment.id, (entry) => ({ ...entry, contextId: null, recovery: null }));
        assert.partialDeepStrictEqual((await call("get_goal")).structuredContent, {
            continuationTransport: "unqualified",
            userConfirmedContinuation: "unavailable"
        });
        assert.partialDeepStrictEqual((await request({ expectedRevision: 1 })).structuredContent, {
            continuationReady: false,
            continuationTransport: "unavailable",
            stopCode: "transport_unavailable",
            stopped: false
        });
        browserTabs.update(enrollment.id, (entry) => ({
            ...entry,
            contextId: null,
            recovery: {
                state: "suspended",
                reason: "Legacy enrollment has no verified browser profile",
                since: nowIso,
                attempts: 33_576,
                nextAttemptAt: null,
                lastError: "Legacy enrollment has no verified browser profile"
            }
        }));
        assert.partialDeepStrictEqual((await call("get_goal")).structuredContent, {
            continuationTransport: "unqualified",
            userConfirmedContinuation: "unavailable"
        });
        const suspended = await request({ expectedRevision: 1 });
        assert.partialDeepStrictEqual(suspended.structuredContent, {
            continuationReady: false,
            continuationTransport: "unavailable",
            stopCode: "transport_unavailable",
            stopped: false
        });
        assert.match(JSON.stringify(suspended.structuredContent), /re-enroll/u);
        assert.equal(browserTabs.verifiedFor(A, ROLE)?.id, enrollment.id);
        assert.equal(control.goals.get(scope).goal?.inFlightDispatch, null);
        browserTabs.update(enrollment.id, (entry) => ({ ...entry, contextId: "verified-profile", recovery: null }));

        // A real claimed browser dispatch with uncertain delivery must not be
        // replaced by a manual reservation or hidden by a qualified advisory.
        const now = Date.now();
        const reserved = control.goals.beginContinuationDispatch(scope, {
            mode: "automatic",
            expectedRevision: 1,
            transportState: "qualified",
            automaticReadiness: { enrollmentId: enrollment.id, turnKey: "turn-1", observedAt: now },
            now
        });
        assert.equal(reserved.dispatched, true);
        const claim = control.goals.settleContinuationDispatch(scope, { dispatchId: reserved.dispatchId, outcome: "claimed", now });
        assert.ok(claim.settlementToken);
        assert.equal(
            control.goals.settleContinuationDispatch(scope, {
                dispatchId: reserved.dispatchId,
                outcome: "ambiguous",
                settlementToken: claim.settlementToken,
                now
            }).settled,
            true
        );
        const revision = control.goals.get(scope).revision;
        assert.partialDeepStrictEqual((await request({ expectedRevision: revision })).structuredContent, {
            continuationReady: false,
            requiresReconciliation: true
        });
        const stopped = await request({ expectedRevision: revision, providerBlockedReason: "Reported account quota exhausted" });
        assert.partialDeepStrictEqual(stopped.structuredContent, {
            continuationReady: false,
            stopped: true,
            stopCode: "provider_quota_or_rate_limit",
            requiresReconciliation: true
        });
        assert.equal(control.goals.get(scope).goal?.status, "blocked");
        assert.equal(control.goals.get(scope).goal?.inFlightDispatch?.dispatchId, reserved.dispatchId);

        conversation = B;
        const past = setup(B, "page-b");
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 2 * 60 * 60_000 });
        try {
            control.goals.set(
                past.scope,
                chatgptGoalSetInputSchema.parse({
                    title: "Expired goal",
                    expectedRevision: 0,
                    idempotencyKey: "expired-browser-goal",
                    budget: { maxContinuations: 20, maxNoProgressContinuations: 2, maxWallTimeMinutes: 1 }
                })
            );
        } finally {
            t.mock.timers.reset();
        }
        assert.partialDeepStrictEqual((await request({ expectedRevision: 1 })).structuredContent, {
            continuationReady: false,
            stopped: true,
            stopCode: "budget_wall_time_exhausted"
        });
        assert.equal(control.goals.get(past.scope).goal?.inFlightDispatch, null);
        assert.equal(control.goals.get(past.scope).goal?.status, "paused");
    } finally {
        await goalConnection.close();
    }
});

test("a full continuation permit pool leaves no stranded goal reservation", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-permit-capacity-"));
    const workspace = realpathSync(root.path);
    const goals = createChatgptGoalStore(path.join(workspace, "goals"));
    const scope = (conversationKey: string) => ({
        conversationKey,
        role: ROLE,
        workspace,
        session: "session-" + conversationKey
    });
    const control = {
        goals,
        list: () => [{ name: "Fixture", workspace }],
        resolve: () => workspace,
        get: (key: string) => scope(key),
        select: () => assert.fail("fixture workspace has already been assigned")
    };
    const goalConnection = await connectGoalOperations({
        role: ROLE,
        control,
        continuationWidget: true,
        conversationKey: (metadata) => (isRecord(metadata) && typeof metadata.conversationKey === "string" ? metadata.conversationKey : null),
        inspectScopeActivity: () => ({ busy: false })
    });
    const { client } = goalConnection;
    try {
        const call = (conversationKey: string, name: string, arguments_: Record<string, unknown>) =>
            client.callTool({ name, arguments: arguments_, _meta: { conversationKey } });
        const reserve = (conversationKey: string) => call(conversationKey, "request_goal_continuation", { expectedRevision: 1 });
        const keys = Array.from({ length: 257 }, (_, index) => index.toString(16).padStart(24, "0"));
        for (const key of keys) {
            goals.set(
                scope(key),
                chatgptGoalSetInputSchema.parse({
                    expectedRevision: 0,
                    idempotencyKey: "permit-capacity-goal",
                    title: "Verify capacity"
                })
            );
            if (key !== keys.at(-1)) {
                assert.partialDeepStrictEqual((await reserve(key)).structuredContent, { continuationReady: true });
            }
        }
        const next = keys.at(-1)!;
        assert.partialDeepStrictEqual((await reserve(next)).structuredContent, {
            continuationReady: false,
            continuationTransport: "unavailable",
            continuationsRemaining: 20,
            stopCode: "transport_unavailable",
            message: "The goal continuation permit limit is reached."
        });
        assert.equal(goals.get(scope(next)).goal?.inFlightDispatch, null);
        const cleared = await call(keys[0]!, "clear_goal", {
            expectedRevision: 1,
            idempotencyKey: "permit-capacity-clear",
            rawCommand: "/goal clear"
        });
        assert.notEqual(cleared.isError, true);
        assert.partialDeepStrictEqual((await reserve(next)).structuredContent, {
            continuationReady: true,
            continuationsRemaining: 19
        });
    } finally {
        await goalConnection.close();
    }
});

test("a goal binds the sole eligible workspace and continuation claims recheck work", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-claim-fence-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const project = path.join(home, "AutoDev");
    mkdirSync(path.join(project, ".git"), { recursive: true });
    ensureLocalAdmission(codexHome);
    const { workspaceControl: control } = createGatewayAdmission({
        repositoryRoot: project,
        home,
        codexHome,
        node: process.execPath,
        catalogueWorkspace: project,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    assert.ok(control);
    assert.equal(control.get(A, ROLE), null);
    let isBusy = false;
    let requiresHumanInput = false;
    let isSwitching = false;
    let shouldSwitchDuringInspection = false;
    let inspections = 0;
    const inspectScopeActivity = async () => {
        inspections++;
        if (shouldSwitchDuringInspection) isSwitching = true;
        return { busy: isBusy, requiresHumanInput };
    };
    const workspaceCli = createWorkspaceControlOperations({
        role: ROLE,
        control,
        tools: [...WORKSPACE_CONTROL_TOOLS],
        conversationKey: () => A,
        isWorkspaceChanging: () => isSwitching,
        inspectScopeActivity,
        changeWorkspace: async () => assert.fail("unexpected switch")
    });
    const workspaceTransport = new StreamableHTTPClientTransport(new URL("http://autodev-workspace-control-test.local/mcp"), {
        fetch: (input, init) => workspaceCli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    const workspaceClient = new Client({ name: "continuation-bridge-test", version: "1.0.0" });
    const goalConnection = await connectGoalOperations({
        role: ROLE,
        control,
        conversationKey: () => A,
        continuationWidget: true,
        isWorkspaceChanging: () => isSwitching,
        inspectScopeActivity
    });
    try {
        await workspaceClient.connect(workspaceTransport);
        const call = (name: string, arguments_: Record<string, unknown>) =>
            name === GOAL_CONTINUE_BRIDGE_TOOL
                ? workspaceClient.callTool({ name, arguments: arguments_ })
                : goalConnection.client.callTool({ name, arguments: arguments_ });
        assert.equal(
            (
                await call("set_goal", {
                    title: "Continuation fence",
                    allowUserConfirmedFallback: true,
                    rawCommand: "/goal Verify the continuation fence",
                    expectedRevision: 0,
                    idempotencyKey: "continuation-fence-set-01"
                })
            ).isError,
            undefined
        );
        assert.equal(control.get(A, ROLE)?.workspace, project);

        // A mounted continuation widget is a user-confirmed transport, not
        // evidence of an ordinary Chat turn ending or permission to dispatch.
        const automatic = await call("request_goal_continuation", {
            expectedRevision: 1,
            mode: "automatic"
        });
        assert.partialDeepStrictEqual(automatic.structuredContent, {
            continuationReady: false,
            continuationTransport: "user_confirmed_only",
            expectedRevision: 1,
            continuationsRemaining: 20,
            stopped: false,
            stopCode: "transport_unavailable"
        });
        assert.ok(isRecord(automatic.structuredContent));
        assert.equal(automatic.structuredContent.dispatchId, undefined);
        assert.equal(automatic.structuredContent.continuationPermit, undefined);
        assert.equal(inspections, 0);
        const staleReservation = await call("request_goal_continuation", { expectedRevision: 0 });
        assert.equal(staleReservation.isError, true);
        assert.equal(inspections, 0);

        const reserve = async (expectedRevision = 1) => {
            const response = await call("request_goal_continuation", { expectedRevision });
            assert.ok(isRecord(response.structuredContent));
            assert.equal(response.structuredContent.continuationReady, true);
            const { dispatchId, continuationPermit: permit } = response.structuredContent;
            assert.equal(typeof dispatchId, "string");
            assert.equal(typeof permit, "string");
            return { action: "claim", dispatchId, permit, expectedRevision };
        };
        requiresHumanInput = true;
        const awaitingApproval = await call("request_goal_continuation", { expectedRevision: 1 });
        assert.partialDeepStrictEqual(awaitingApproval.structuredContent, {
            continuationReady: false,
            waitReason: "human_input_or_approval_required",
            continuationsRemaining: 20
        });
        requiresHumanInput = false;
        const approvalChanged = await reserve();
        requiresHumanInput = true;
        const approvalDenied = await call("goal_continuation_bridge", approvalChanged);
        assert.equal(approvalDenied.isError, true);
        assert.match(JSON.stringify(approvalDenied), /Human input or approval/u);
        assert.partialDeepStrictEqual((await call("get_goal", {})).structuredContent, {
            goal: { inFlightDispatch: null },
            remainingBudget: { continuationsRemaining: 20 }
        });
        requiresHumanInput = false;
        const first = await reserve();
        isBusy = true;
        const denied = await call("goal_continuation_bridge", first);
        assert.equal(denied.isError, true);
        assert.match(JSON.stringify(denied), /workspace.*work.*in progress/i);
        assert.equal(denied.structuredContent, undefined);

        isBusy = false;
        const superseded = await reserve();
        const progress = await call("update_goal", {
            expectedRevision: 1,
            idempotencyKey: "continuation-fence-progress",
            progressSummary: "Updated the remaining work."
        });
        assert.notEqual(progress.isError, true);
        const obsoleteClaim = await call("goal_continuation_bridge", superseded);
        assert.equal(obsoleteClaim.isError, true);
        assert.equal(obsoleteClaim.structuredContent, undefined);
        const binding = control.get(A, ROLE);
        assert.ok(binding);
        const scope = { conversationKey: A, role: ROLE, workspace: project, session: binding.session };
        assert.partialDeepStrictEqual(control.goals.get(scope).goal?.recentDispatches.at(-1), {
            dispatchId: superseded.dispatchId,
            status: "cancelled"
        });
        const second = await reserve(2);
        const getDispatchGoal = (dispatchId: unknown) => call("get_goal", { dispatchId });
        assert.equal((await getDispatchGoal(second.dispatchId)).isError, true);
        shouldSwitchDuringInspection = true;
        const disrupted = await call("goal_continuation_bridge", second);
        assert.equal(disrupted.isError, true);
        assert.match(JSON.stringify(disrupted), /workspace binding changed/u);
        assert.equal(disrupted.structuredContent, undefined);
        shouldSwitchDuringInspection = false;
        isSwitching = false;
        const accepted = await call("goal_continuation_bridge", second);
        assert.ok(isRecord(accepted.structuredContent));
        assert.equal(accepted.structuredContent.continuationAuthorized, true);
        assert.ok(typeof second.dispatchId === "string");
        assert.ok(typeof accepted.structuredContent.prompt === "string" && accepted.structuredContent.prompt.includes(second.dispatchId));
        assert.partialDeepStrictEqual((await getDispatchGoal(second.dispatchId)).structuredContent, {
            revision: 2,
            goal: { status: "open" }
        });
        assert.equal((await getDispatchGoal(superseded.dispatchId)).isError, true);
        isBusy = true;
        assert.equal((await getDispatchGoal(second.dispatchId)).isError, true);
        assert.partialDeepStrictEqual((await call("get_goal", {})).structuredContent, { revision: 2 });
        isBusy = false;
        shouldSwitchDuringInspection = true;
        const changedCheckpoint = await getDispatchGoal(second.dispatchId);
        assert.equal(changedCheckpoint.isError, true);
        assert.match(JSON.stringify(changedCheckpoint), /workspace binding changed/u);
        shouldSwitchDuringInspection = false;
        isSwitching = false;
        const settlementToken = accepted.structuredContent.settlementToken;
        assert.equal(typeof settlementToken, "string");
        assert.notEqual(settlementToken, second.permit);
        assert.equal((await call("goal_continuation_bridge", second)).isError, true);
        const settle = { action: "settle", dispatchId: second.dispatchId, outcome: "acknowledged" };
        assert.equal((await call("goal_continuation_bridge", { ...settle, settlementToken: second.permit })).isError, true);
        assert.notEqual(
            (
                await call("update_goal", {
                    expectedRevision: 2,
                    idempotencyKey: "continuation-fence-progress-claimed",
                    progressSummary: "Recorded progress while the claimed turn settles."
                })
            ).isError,
            true
        );
        const pending = await call("request_goal_continuation", { expectedRevision: 3 });
        assert.partialDeepStrictEqual(pending.structuredContent, {
            waitReason: "dispatch_in_flight"
        });
        const settled = await call("goal_continuation_bridge", { ...settle, settlementToken });
        assert.partialDeepStrictEqual(settled.structuredContent, { settled: true, outcome: "acknowledged" });
        assert.equal(control.goals.get(scope).goal?.observedUsage.continuationsDispatched, 1);
        assert.equal((await getDispatchGoal(second.dispatchId)).isError, true);
        assert.partialDeepStrictEqual((await call("get_goal", {})).structuredContent, { revision: 3 });

        const late = await reserve(3);
        const lateClaim = await call("goal_continuation_bridge", late);
        assert.ok(isRecord(lateClaim.structuredContent));
        const cancelled = await call("goal_continuation_bridge", {
            action: "settle",
            dispatchId: late.dispatchId,
            outcome: "cancelled",
            settlementToken: lateClaim.structuredContent.settlementToken
        });
        assert.partialDeepStrictEqual(cancelled.structuredContent, { settled: true, outcome: "cancelled" });
        assert.equal(control.goals.get(scope).goal?.observedUsage.continuationsDispatched, 1);

        const rejected = await reserve(3);
        const rejectionClaim = await call("goal_continuation_bridge", rejected);
        assert.ok(isRecord(rejectionClaim.structuredContent));
        const rejection = {
            action: "settle",
            dispatchId: rejected.dispatchId,
            outcome: "denied",
            settlementToken: rejectionClaim.structuredContent.settlementToken
        };
        const report = await call("goal_continuation_bridge", rejection);
        assert.partialDeepStrictEqual(report.structuredContent, { settled: true, outcome: "denied" });
        assert.deepEqual((await call("goal_continuation_bridge", rejection)).structuredContent, report.structuredContent);
        assert.partialDeepStrictEqual(control.goals.get(scope), {
            revision: 4,
            goal: {
                status: "blocked",
                stopReason: { code: "transport_unavailable" },
                inFlightDispatch: null,
                observedUsage: { continuationsDispatched: 1 }
            }
        });
        const blocked = await call("request_goal_continuation", { expectedRevision: 4 });
        assert.partialDeepStrictEqual(blocked.structuredContent, {
            continuationReady: false,
            stopped: true,
            stopCode: "transport_unavailable"
        });
        const reopen = {
            expectedRevision: 4,
            idempotencyKey: "continuation-fence-resume",
            status: "open"
        };
        assert.equal((await call("update_goal", reopen)).isError, true);
        assert.notEqual((await call("update_goal", { ...reopen, rawCommand: "/goal resume" })).isError, true);
        const acknowledged = await reserve(5);
        const acknowledgedClaim = await call("goal_continuation_bridge", acknowledged);
        assert.ok(isRecord(acknowledgedClaim.structuredContent));
        assert.partialDeepStrictEqual(
            (
                await call("goal_continuation_bridge", {
                    action: "settle",
                    dispatchId: acknowledged.dispatchId,
                    outcome: "acknowledged",
                    settlementToken: acknowledgedClaim.structuredContent.settlementToken
                })
            ).structuredContent,
            { settled: true, outcome: "acknowledged" }
        );
        assert.partialDeepStrictEqual((await getDispatchGoal(acknowledged.dispatchId)).structuredContent, {
            revision: 5,
            goal: { status: "open" }
        });
        await reserve(5);
        assert.equal((await getDispatchGoal(acknowledged.dispatchId)).isError, true);
    } finally {
        await Promise.allSettled([workspaceClient.close(), workspaceTransport.close()]);
        await goalConnection.close();
    }
});

test("hosted Commands without a launchable execution boundary records a durable refusal", async (t) => {
    await exerciseHostedCommandsRecovery(false, t);
});

test(
    "[host] a restarted gateway reconciles an uncollected hosted Commands result only for its original goal admission",
    { skip: process.platform !== "darwin" || !existsSync(SANDBOX) },
    async (t) => {
        await exerciseHostedCommandsRecovery(true, t);
    }
);

async function createHostedTask(transport: CommandsServiceClientTransport, submissionId: string): Promise<string> {
    const requestId = hostedNativeRequestId(submissionId);
    await transport.requestHostedRecovery({ operation: "prepare", submissionId, commandId: "test" });
    await transport.requestHostedRecovery({ operation: "register", submissionId, requestId });
    return sendHostedFixtureTask(transport, requestId);
}

async function assertUnavailableHostedCommand(options: {
    readonly commandScope: ResolvedCommandsScope;
    readonly taskClient: Client;
    readonly taskTransport: CommandsServiceClientTransport;
    readonly serviceConnection: CommandsServiceBackendOptions;
    readonly service: RuntimeCommandsService;
    readonly assertNoGoalEvidence: () => void;
}): Promise<void> {
    const { commandScope, taskClient, taskTransport, serviceConnection, service, assertNoGoalEvidence } = options;
    const testSubmissionId = randomUUID();
    assert.throws(
        () => prepareCommand(commandScope.scope, commandScope.catalogue.commands.test!, [], commandScope.scope.scratch),
        process.platform === "darwin"
            ? existsSync(SANDBOX)
                ? /not in the trusted toolchain/u
                : { code: "ENOENT" }
            : /requires qualified macOS process confinement/u
    );
    const available = await taskClient.listTools();
    assert.equal(
        available.tools.some(({ name }) => name === "test"),
        false,
        "unlaunchable commands must not be advertised"
    );
    await assert.rejects(createHostedTask(taskTransport, testSubmissionId), /Native fixture task refused: -32602.*Invalid task creation result/u);
    await taskTransport.requestHostedRecovery({ operation: "forget", requestId: hostedNativeRequestId(testSubmissionId) });

    const recover = async (transport: CommandsServiceClientTransport) => {
        const result = await transport.requestHostedRecovery({ operation: "recover", submissionId: testSubmissionId, commandId: "test" });
        if (result.operation !== "recover") throw new Error("Commands service returned a mismatched recovery operation.");
        assert.partialDeepStrictEqual(result.receipt, {
            notAdmitted: true,
            task: { taskId: testSubmissionId.replaceAll("-", ""), status: "failed" },
            result: {
                isError: true,
                structuredContent: {
                    commandId: "test",
                    status: "startup_failure",
                    exitCode: null,
                    cleanupVerified: true,
                    workspaceMayHaveChanged: false
                }
            }
        });
        assert.ok(result.receipt?.expiresAt);
        assert.equal(result.receipt.admissionPending, undefined);
        return result.receipt;
    };
    const assertNoExecution = (): void => {
        assert.equal(existsSync(path.join(commandScope.workspace, "unexpected-start")), false, "a refused native request cannot start the command");
        assertNoGoalEvidence();
    };
    const refusal = await recover(taskTransport);
    assertNoExecution();
    await taskClient.close();
    assert.equal(
        await didWaitForProbe({ probe: async () => service.snapshot().activeConnections === 0, sleep: delay }, 5000),
        true,
        "the original frontend disconnects before recovery"
    );
    const continuedTransport = new CommandsServiceClientTransport(serviceConnection);
    const continuedClient = new Client({ name: "hosted-refusal-recovery-owner", version: "1" });
    try {
        await continuedClient.connect(continuedTransport);
        assert.deepEqual(await recover(continuedTransport), refusal, "reconnection preserves the original proven non-admission");
        assertNoExecution();
    } finally {
        await Promise.allSettled([continuedClient.close(), continuedTransport.close()]);
    }
}

function hostedCommandsRecoveryScope(f: ReturnType<typeof fixture>, resolved: ResolvedCommandsScope, shouldExecute: boolean): ResolvedCommandsScope {
    const commandScopeBase = createProcessFixtureScope(path.join(f.home, "commands-service-scope"));
    return {
        ...commandScopeBase,
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {
                test: {
                    description: "Harmless hosted recovery evidence fixture",
                    executable: "node",
                    args: [
                        "-e",
                        shouldExecute ? 'console.log("fixture completed")' : 'require("node:fs").writeFileSync("unexpected-start", "started")'
                    ],
                    parameters: {},
                    timeoutMs: 60_000,
                    executionClass: "validation",
                    concurrency: "read_only",
                    coalescing: "verified_inputs",
                    cacheScope: "execution"
                },
                format_check: {
                    description: "Harmless validation selector fixture",
                    executable: "node",
                    args: ["-e", "process.exit(2)", { each: "paths", prefix: "./" }],
                    parameters: {},
                    selectors: {
                        paths: {
                            description: "Selected workspace files",
                            kinds: ["file"],
                            mustExist: true,
                            maxItems: 16
                        }
                    },
                    timeoutMs: 60_000,
                    executionClass: "validation",
                    concurrency: "read_only",
                    coalescing: "verified_inputs",
                    cacheScope: "execution"
                }
            }
        }),
        role: ROLE,
        workspace: f.projectA,
        scope: {
            ...commandScopeBase.scope,
            workspace: f.projectA,
            // Linux and Windows lack the qualified native process sandbox.
            // Exercise the same real registration refusal on macOS with a
            // missing trusted executable, without weakening the sandbox.
            ...(!shouldExecute && process.platform === "darwin" && { executables: {} })
        },
        runDirectory: resolved.runDirectory,
        taskDirectory: resolved.taskDirectory,
        workspaceKey: commandWorkspaceKey(f.projectA)
    };
}

async function exerciseHostedCommandsRecovery(shouldExecute: boolean, t: TestContext): Promise<void> {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-hosted-goal-recovery-"));
    const f = fixture(root.path);
    mkdirSync(path.join(f.projectA, "docs"), { recursive: true });
    writeFileSync(path.join(f.projectA, "docs", "TODO.md"), "# Hosted recovery is documented.\n");
    const environment = { HOME: f.home, CODEX_HOME: f.codexHome };
    const meta = { "openai/session": "hosted-result-recovery" };
    const conversationKey = createHash("sha256").update(meta["openai/session"]).digest("hex").slice(0, 24);
    const binding = admitExternalWorkspace({
        codexHome: f.codexHome,
        env: environment,
        conversationKey,
        role: ROLE,
        workspace: f.projectA,
        admittedBy: "operator"
    }).binding;
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: (server) => ({ command: process.execPath, args: ["-e", GOAL_EVIDENCE_BACKEND, server] })
    });
    const goals = admission.workspaceControl!.goals;
    const { goalId } = goals.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            title: "Document hosted command recovery",
            expectedRevision: 0,
            idempotencyKey: "hosted-goal-recovery",
            acceptanceCriteria: ["The hosted Commands recovery behavior is documented."],
            budget: { maxNoProgressContinuations: 1 }
        })
    );
    assert.ok(goalId);
    const initial = goals.beginContinuationDispatch(binding, { expectedRevision: 1, mode: "user_confirmed", transportState: "user_confirmed_only" });
    assert.ok(initial.dispatched);
    const claim = goals.settleContinuationDispatch(binding, { dispatchId: initial.dispatchId, outcome: "claimed" });
    assert.ok(claim.settlementToken);
    goals.settleContinuationDispatch(binding, { dispatchId: initial.dispatchId, outcome: "acknowledged", settlementToken: claim.settlementToken });

    const owner = `external:${conversationKey}:${binding.session}`;
    const now = Date.now();
    const provision = admission.provision("commands", ROLE, f.projectA, undefined, "external");
    const scopeOptions = {
        moduleDirectory: path.resolve(import.meta.dirname, "../src/mcp"),
        env: { ...environment, ...provision.env },
        args: ["--role", ROLE, "--workspace", f.projectA]
    };
    const resolved = resolveCommandsScope(scopeOptions);
    assert.equal(resolved.runDirectory, path.join(f.codexHome, "run"));
    assert.equal(resolved.workspaceKey, commandWorkspaceKey(f.projectA));
    // A scope's durable task records live in the Runtime's own run
    // directory, and one role's records are never another role's.
    assert.ok(resolved.taskDirectory.startsWith(`${resolved.runDirectory}${path.sep}`));
    const otherRoleScope = resolveCommandsScope({ ...scopeOptions, args: ["--role", "worker", "--workspace", f.projectA] });
    assert.notEqual(resolved.taskDirectory, otherRoleScope.taskDirectory);
    const commandScope = hostedCommandsRecoveryScope(f, resolved, shouldExecute);
    // The service's Unix socket has to fit in a sun_path, so it lives in a
    // directory short enough for one, not in the test's own temporary root.
    const serviceSocketDirectory = createShortTemporaryDirectory("adws-", Buffer.byteLength("/commands.sock"));
    const serviceSocketPath = localIpcEndpoint(serviceSocketDirectory, "commands.sock");
    const serviceSecret = "c".repeat(64);
    const serviceGeneration = "hosted-goal-recovery-fixture";
    const serviceOriginAuthority = createCommandsServiceOriginAuthority({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        catalogueWorkspace: f.projectA
    });
    const serviceAdmission: GatewayAdmission = {
        ...admission,
        commandsServiceConnection: (connection): CommandsServiceBackendOptions => ({
            socketPath: serviceSocketPath,
            commandTimeoutMs: (tool) => commandScope.catalogue.commands[tool]?.timeoutMs,
            token: issueCommandsServiceGrantToken(
                serviceSecret,
                {
                    role: connection.role,
                    workspace: connection.workspace,
                    workspaceId: commandScope.workspaceId,
                    commandProfile: commandScope.commandProfile,
                    catalogueRevision: commandScope.digest,
                    origin: connection.origin,
                    generation: serviceGeneration,
                    ...(connection.hostedRecovery && { hostedRecovery: true }),
                    expiresAt: connection.expiresAt
                },
                serviceOriginAuthority
            )
        })
    };
    // Current-process identity is immutable. The service must observe it
    // before accepting connections, not invoke an OS query in each handshake.
    // A Windows CIM query can outlive the transport's readiness budget.
    const ownerObservation = t.mock.method(systemObservationHost, "run");
    const service = await startRuntimeCommandsService({
        codexHome: f.codexHome,
        originContext: {
            repositoryRoot: f.projectA,
            home: f.home,
            catalogueWorkspace: f.projectA
        },
        socketPath: serviceSocketPath,
        secret: serviceSecret,
        resolveScope: () => commandScope,
        isGrantCurrent: (grant) => grant.generation === serviceGeneration
    });
    assert.ok(serviceAdmission.resolveExternal);
    const claims = serviceAdmission.resolveExternal(conversationKey, ROLE);
    assert.ok(claims);
    const serviceConnection = serviceAdmission.commandsServiceConnection!({
        role: ROLE,
        workspace: f.projectA,
        session: binding.session,
        origin: { kind: "external", conversationKey, session: binding.session },
        expiresAt: claims.expiresAt,
        hostedRecovery: true
    });
    const taskTransport = new CommandsServiceClientTransport(serviceConnection);
    const taskClient = new Client({ name: "hosted-goal-recovery-owner", version: "1" });
    try {
        assert.equal(ownerObservation.mock.callCount(), 1, "owner observation is completed before listener readiness");
        await taskClient.connect(taskTransport);
        if (!shouldExecute) {
            await assertUnavailableHostedCommand({
                commandScope,
                taskClient,
                taskTransport,
                serviceConnection,
                service,
                assertNoGoalEvidence: () =>
                    assert.deepEqual(goals.get(binding).goal?.observedChecks, [], "refusal cannot become executed validation evidence")
            });
            assert.equal(ownerObservation.mock.callCount(), 1, "authenticated reconnects must reuse the service process identity");
            return;
        }
        const testSubmissionId = randomUUID();
        const submissionId = randomUUID();
        const testTaskId = await createHostedTask(taskTransport, testSubmissionId);
        const nativeTaskId = await createHostedTask(taskTransport, submissionId);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const testTask = await taskClient.request({ method: "tasks/get", params: { taskId: testTaskId } }, TaskSchema);
        const nativeTask = await taskClient.request({ method: "tasks/get", params: { taskId: nativeTaskId } }, TaskSchema);
        for (const taskId of [testTaskId, nativeTaskId]) {
            const result = await taskClient.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema);
            assert.equal(result.isError, false);
            assert.equal(isRecord(result.structuredContent) && result.structuredContent.status === "succeeded", true);
        }
        let testResultExpiresAt: number | undefined;
        for (const [submissionId_, expectedTaskId] of [
            [submissionId, nativeTaskId],
            [testSubmissionId, testTaskId]
        ] as const) {
            const recovery = await taskTransport.requestHostedRecovery({ operation: "recover", submissionId: submissionId_, commandId: "test" });
            if (recovery.operation !== "recover") throw new Error("Commands service returned a mismatched recovery operation.");
            assert.ok(recovery.receipt);
            testResultExpiresAt = recovery.receipt.expiresAt;
            assert.equal(recovery.receipt.task.taskId, expectedTaskId);
            const recoveredResult = recovery.receipt.result?.structuredContent;
            assert.equal(isRecord(recoveredResult) && recoveredResult.status === "succeeded", true);
            assert.equal(
                isRecord(recoveredResult) &&
                    recoveredResult.inputFreshness === "unchanged" &&
                    typeof recoveredResult.inputRevision === "string" &&
                    isRecord(recoveredResult.inputCoverage),
                true,
                JSON.stringify(recoveredResult)
            );
        }
        assert.ok(testResultExpiresAt, "The hosted test task must report a result expiry.");
        const entry = {
            key: "a".repeat(64),
            requestDigest: "b".repeat(64),
            owner,
            toolName: "test",
            taskId: testTask.taskId,
            submissionId: testSubmissionId,
            createdAt: Date.parse(testTask.createdAt),
            expiresAt: now + 60_000,
            resultExpiresAt: testResultExpiresAt,
            status: "settled",
            goalAdmission: { goalId, scopeDigest: goalBindingDigests(binding).scope }
        };
        const indexDirectory = path.join(f.codexHome, "run", "hosted-command-index");
        mkdirSync(indexDirectory, { recursive: true, mode: 0o700 });
        const index = path.join(indexDirectory, createHash("sha256").update("orchestrator.commands").digest("hex").slice(0, 24) + ".json");
        writeFileSync(
            index,
            JSON.stringify([
                entry,
                { ...entry, key: "e".repeat(64), taskId: "", submissionId, status: "creating" },
                {
                    ...entry,
                    key: "b".repeat(64),
                    taskId: "b".repeat(32),
                    submissionId: undefined,
                    goalAdmission: { ...entry.goalAdmission, goalId: randomUUID() }
                },
                { ...entry, key: "c".repeat(64), taskId: "c".repeat(32), submissionId: undefined, owner: "external:foreign:session" },
                { ...entry, key: "d".repeat(64), taskId: "d".repeat(32), submissionId: undefined, goalAdmission: undefined }
            ]),
            { mode: 0o600 }
        );
        assert.deepEqual(goals.get(binding).goal?.observedChecks, []);
        await taskClient.close();

        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "orchestrator.workspace-goals": {
                        kind: "workspace-goals",
                        server: "workspace-goals",
                        role: ROLE,
                        tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                    },
                    "orchestrator.commands": { kind: "external-admitted", server: "commands", role: ROLE, tools: ["test", "format_check"] }
                }
            },
            { gatewayEnv: environment, admission: serviceAdmission }
        );
        const client = new Client({ name: "hosted-goal-recovery", version: "1" });
        const commandsClient = new Client({ name: "hosted-goal-recovery-commands", version: "1" });
        const requestInit = { headers: { Authorization: `Bearer ${pool.token}` } };
        const goalTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace-goals`), {
            requestInit
        });
        const commandsTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.commands`), {
            requestInit
        });
        try {
            await Promise.all([client.connect(goalTransport), commandsClient.connect(commandsTransport)]);
            await assert.rejects(
                commandsClient.callTool({ name: "test", arguments: {}, _meta: meta }),
                (error: unknown) => error instanceof Error && /valid idempotencyKey is required.*no command was started/u.test(error.message)
            );
            assert.deepEqual(goals.get(binding).goal?.observedChecks, [], "a pre-execution refusal does not become a command check");
            await assert.rejects(
                commandsClient.callTool({
                    name: "format_check",
                    arguments: { idempotencyKey: "invalid-selector-hosted-0001", paths: ["../outside"] },
                    _meta: meta
                }),
                (error: unknown) => error instanceof Error && /Invalid command arguments/u.test(error.message)
            );
            assert.deepEqual(goals.get(binding).goal?.observedChecks, [], "an invalid selector does not become a command check");

            // The hosted response budget is independent of execution settlement.
            // A slow host may return a running receipt for even a short command.
            // Collect the exact native task before inspecting terminal index state.
            const collectHostedTask = async (response: Awaited<ReturnType<Client["callTool"]>>, commandId: string) => {
                assert.notEqual(response.isError, true, JSON.stringify(response));
                const receipt = response._meta?.["autodev/hosted-command"];
                assert.ok(isRecord(receipt), JSON.stringify(response));
                assert.ok(receipt.status === "working" || receipt.status === "settled", JSON.stringify(receipt));
                assert.equal(typeof receipt.taskId, "string");
                assert.partialDeepStrictEqual(response.structuredContent, { commandId, executionId: receipt.taskId });
                const result = await commandsClient.request(
                    { method: "tasks/result", params: { taskId: receipt.taskId, _meta: meta } },
                    CallToolResultSchema
                );
                assert.partialDeepStrictEqual(result.structuredContent, { commandId });
                return { taskId: receipt.taskId, result };
            };

            const retainedAfterRefusal = JSON.parse(readFileSync(index, "utf8"));
            const outOfScope = await commandsClient.callTool({
                name: "format_check",
                arguments: { idempotencyKey: "format-out-of-scope-hosted-0001", paths: ["docs/TODO.md"] },
                _meta: meta
            });
            const collectedOutOfScope = await collectHostedTask(outOfScope, "format_check");
            const retainedAfterOutOfScope = JSON.parse(readFileSync(index, "utf8"));
            const refusedKeys = new Set(retainedAfterRefusal.map((record: { key: string }) => record.key));
            const outOfScopeEntry = retainedAfterOutOfScope.find((record: { key: string }) => !refusedKeys.has(record.key));
            assert.ok(isRecord(outOfScopeEntry), JSON.stringify({ outOfScope, retainedAfterOutOfScope }));
            assert.partialDeepStrictEqual(outOfScopeEntry, { toolName: "format_check", taskId: collectedOutOfScope.taskId, status: "settled" });

            const acceptedArguments = { idempotencyKey: "accepted-hosted-command-0001" };
            const accepted = await commandsClient.callTool({ name: "test", arguments: acceptedArguments, _meta: meta });
            const collectedAccepted = await collectHostedTask(accepted, "test");
            assert.partialDeepStrictEqual(collectedAccepted.result.structuredContent, { status: "succeeded" });
            const retainedAfterAcceptance = JSON.parse(readFileSync(index, "utf8"));
            const priorKeys = new Set(retainedAfterOutOfScope.map((record: { key: string }) => record.key));
            const acceptedEntry = retainedAfterAcceptance.find((record: { key: string }) => !priorKeys.has(record.key));
            assert.ok(isRecord(acceptedEntry), JSON.stringify({ accepted, retainedAfterAcceptance }));
            assert.partialDeepStrictEqual(acceptedEntry, { toolName: "test", taskId: collectedAccepted.taskId, status: "settled" });
            const duplicate = await commandsClient.callTool({ name: "test", arguments: acceptedArguments, _meta: meta });
            assert.notEqual(duplicate.isError, true, JSON.stringify(duplicate));
            const retainedAfterDuplicate = JSON.parse(readFileSync(index, "utf8"));
            assert.equal(retainedAfterDuplicate.length, retainedAfterAcceptance.length, "same-key rejoin cannot admit another task");
            assert.equal(retainedAfterDuplicate.find((record: { key: string }) => record.key === acceptedEntry.key)?.taskId, acceptedEntry.taskId);
            const acceptedResult = await commandsClient.request(
                { method: "tasks/result", params: { taskId: acceptedEntry.taskId, _meta: meta } },
                CallToolResultSchema
            );
            assert.equal(isRecord(acceptedResult.structuredContent) && acceptedResult.structuredContent.status === "succeeded", true);

            const request = await client.callTool({ name: "request_goal_continuation", arguments: { expectedRevision: 1 }, _meta: meta });
            assert.notEqual(request.isError, true, JSON.stringify(request));
            const goal = goals.get(binding).goal;
            assert.equal(goal?.status, "open", "recovered input proof must prevent false no-progress exhaustion");
            const retained = JSON.parse(readFileSync(index, "utf8"));
            assert.equal(goal?.observedChecks.length, 5, JSON.stringify({ request, checks: goal?.observedChecks, retained }));
            assert.partialDeepStrictEqual(
                goal?.observedChecks.find((check) => check.executionId === acceptedEntry.taskId),
                { name: "test", executionId: acceptedEntry.taskId, outcome: "passed", stale: false }
            );
            for (const executionId of [entry.taskId, nativeTask.taskId]) {
                assert.partialDeepStrictEqual(
                    goal?.observedChecks.find((check) => check.executionId === executionId),
                    {
                        name: "test",
                        executionId,
                        outcome: "passed",
                        stale: false
                    }
                );
            }
            assert.equal(goal?.validationProgressChecks.length, 1, "same check evidence earns one progress credit");
            const selectorRefusal = retained.find((record: { toolName?: string }) => record.toolName === "format_check");
            assert.partialDeepStrictEqual(selectorRefusal, { status: "settled" });
            assert.equal("notAdmitted" in selectorRefusal, false);
            assert.partialDeepStrictEqual(selectorRefusal.settledResult.structuredContent, {
                commandId: "format_check",
                status: "startup_failure",
                cleanupVerified: true,
                workspaceMayHaveChanged: false
            });
            assert.partialDeepStrictEqual(
                goal?.observedChecks.find((check) => check.executionId === selectorRefusal.taskId),
                { name: "format_check", outcome: "unavailable" }
            );
            assert.partialDeepStrictEqual(
                goal?.observedChecks.find((check) => check.executionId === outOfScopeEntry.taskId),
                { name: "format_check", outcome: "unavailable" }
            );
            assert.equal(retained.length, 8, "evidence reconciliation must not consume delivery receipts");
            assert.equal(retained.find((record: { submissionId?: string }) => record.submissionId === submissionId)?.status, "settled");

            const repeated = await client.callTool({
                name: "request_goal_continuation",
                arguments: { expectedRevision: goals.get(binding).revision },
                _meta: meta
            });
            assert.notEqual(repeated.isError, true, JSON.stringify(repeated));
            const reconciledAgain = goals.get(binding).goal;
            assert.equal(reconciledAgain?.observedChecks.length, 5);
            assert.equal(reconciledAgain?.validationProgressChecks.length, 1, "rejoining settled receipts cannot award duplicate goal credit");
            const selectorCheck = reconciledAgain?.observedChecks.find((check) => check.executionId === selectorRefusal.taskId);
            const outOfScopeCheck = reconciledAgain?.observedChecks.find((check) => check.executionId === outOfScopeEntry.taskId);
            assert.ok(selectorCheck);
            assert.ok(outOfScopeCheck);

            const completion = await client.callTool({
                name: "update_goal",
                arguments: {
                    expectedRevision: goals.get(binding).revision,
                    idempotencyKey: "hosted-doc-only-completion-0001",
                    status: "completion_requested",
                    completionReport: {
                        summary: "The documentation-only objective is complete.",
                        criteria: [
                            {
                                criterion: "The hosted Commands recovery behavior is documented.",
                                status: "met",
                                evidence: "The recovery contract is documented."
                            }
                        ],
                        failures: [
                            {
                                observation: selectorCheck.id,
                                explanation: "The unsafe selector was refused before a formatter ran; this goal does not require a format check."
                            },
                            {
                                observation: outOfScopeCheck.id,
                                explanation:
                                    "The selected Markdown file was outside formatting scope, so this attempt did not evaluate code formatting."
                            }
                        ]
                    }
                },
                _meta: meta
            });
            assert.notEqual(completion.isError, true, JSON.stringify(completion));
            const completed = goals.get(binding).goal;
            assert.equal(completed?.status, "completed", JSON.stringify({ completion, goal: completed }));
            assert.partialDeepStrictEqual(completed?.completion?.criteria, [
                { criterion: "The hosted Commands recovery behavior is documented.", origin: "agent", status: "met", basis: "asserted" }
            ]);
            assert.equal(completed?.completion?.failures.length, 2, "unavailable checks remain explained in the completion record");
        } finally {
            await Promise.allSettled([client.close(), commandsClient.close(), pool.close()]);
        }
    } finally {
        await Promise.allSettled([taskClient.close(), taskTransport.close(), service.close()]);
        rmSync(serviceSocketDirectory, { recursive: true, force: true });
    }
}

test("a restarted gateway verifies a budget-paused goal after unfinished Commands work settles", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-command-goal-restart-"));
    const f = fixture(root.path);
    const environment = { HOME: f.home, CODEX_HOME: f.codexHome };
    const admissionOptions = {
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    };
    const meta = { "openai/session": "command-restart-scope" };
    const conversationKey = createHash("sha256").update(meta["openai/session"]).digest("hex").slice(0, 24);
    const binding = admitExternalWorkspace({
        codexHome: f.codexHome,
        env: environment,
        conversationKey,
        role: ROLE,
        workspace: f.projectA,
        admittedBy: "operator"
    }).binding;
    const oldGateway = createGatewayAdmission(admissionOptions);
    const goals = oldGateway.workspaceControl!.goals;
    goals.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            title: "Verify after a restart",
            idempotencyKey: "restart-command-goal",
            expectedRevision: 0,
            acceptanceCriteria: ["Tests pass"],
            budget: { maxContinuations: 1 }
        })
    );
    const context = { expectedRevision: 1, mode: "user_confirmed", transportState: "user_confirmed_only" } as const;
    const attempt = goals.beginContinuationDispatch(binding, context);
    assert.ok(attempt.dispatched);
    const { dispatchId } = attempt;
    const claim = goals.settleContinuationDispatch(binding, { dispatchId, outcome: "claimed" });
    assert.ok(claim.settlementToken);
    assert.equal(
        goals.settleContinuationDispatch(binding, {
            dispatchId,
            outcome: "acknowledged",
            settlementToken: claim.settlementToken
        }).settled,
        true
    );
    assert.partialDeepStrictEqual(goals.beginContinuationDispatch(binding, context), {
        stopped: true,
        revision: 2,
        stopReason: { code: "budget_continuations_exhausted" }
    });
    const recordPass = (store: typeof goals) =>
        store.recordObservedCheck(binding, {
            source: "gateway_command",
            name: "test",
            outcome: "passed"
        });
    assert.equal(recordPass(goals), true);
    const nested = path.join(f.projectA, "another-worker");
    mkdirSync(nested);
    const execution = createWorkspaceLeaseFixture(path.join(f.codexHome, "run"), commandWorkspaceKey(nested)).tryAcquire();
    assert.ok(execution);
    // The workspace command is registered before launch. Only the lease
    // settles, as it can independently of a broker that stopped mid-command.
    goals.beginWorkspaceCommand(nested);
    writeFileSync(path.join(nested, "output.txt"), "written before the broker restarted");
    const newGateway = createGatewayAdmission(admissionOptions);
    const recovered = newGateway.workspaceControl!.goals;
    assert.equal(recovered.pendingWorkspaceCommands(f.projectA).length, 1);
    assert.equal(recovered.pendingWorkspaceCommands(f.projectB).length, 0);
    assert.partialDeepStrictEqual(recovered.get(binding).goal?.observedChecks, [{ stale: false }]);

    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.workspace-goals": {
                    kind: "workspace-goals",
                    server: "workspace-goals",
                    role: ROLE,
                    tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                }
            }
        },
        { gatewayEnv: environment, admission: newGateway }
    );
    const client = new Client({ name: "goal-command-restart-test", version: "1.0.0" });
    try {
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace-goals`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const request = (revision: number, observations: readonly string[], key = `restart-command-complete-${revision}`) =>
            client.callTool({
                name: "update_goal",
                arguments: {
                    expectedRevision: revision,
                    idempotencyKey: key,
                    status: "completion_requested",
                    evidence: ["Ran tests"],
                    completionReport: {
                        summary: "Verified after the restart",
                        criteria: [{ criterion: "Tests pass", status: "met", evidence: "The test run passed", observations }]
                    }
                },
                _meta: meta
            });
        const complete = async (revision: number, observations: readonly string[]) => {
            const result = await request(revision, observations);
            assert.notEqual(result.isError, true, JSON.stringify(result));
            const content = result.content;
            assert.ok(Array.isArray(content) && content[0]?.type === "text");
            return JSON.parse(content[0].text);
        };
        const paused = recovered.get(binding).goal;
        assert.ok(paused);
        const earlierPass = paused.observedChecks.at(-1)!.id;
        // The unfinished Commands run holds a budget-paused goal's completion.
        const busy = await complete(2, []);
        assert.partialDeepStrictEqual(busy, { goalStatus: "paused" });
        assert.match(busy.completionHeldBy ?? "", /recovery lease still protects an active workspace execution/u);
        assert.equal(recovered.pendingWorkspaceCommands(f.projectA).length, 1);
        execution.release();

        // The run may have changed the workspace, so the earlier pass is stale
        // and cannot back the criterion.
        const stale = await request(3, [earlierPass], "restart-command-stale-citation");
        assert.equal(stale.isError, true);
        assert.match(JSON.stringify(stale), /which is stale/u);
        assert.partialDeepStrictEqual(recovered.get(binding).goal, {
            status: "paused",
            stopReason: paused.stopReason,
            observedUsage: paused.observedUsage
        });
        assert.deepEqual(recovered.pendingWorkspaceCommands(f.projectA), []);
        assert.equal(
            recovered.recordObservedCheck(binding, {
                source: "gateway_command",
                name: "test",
                outcome: "passed",
                startedAt: new Date().toISOString()
            }),
            true
        );
        const rerun = recovered.get(binding).goal!.observedChecks.at(-1)!.id;

        const after = await complete(3, [rerun]);
        assert.partialDeepStrictEqual(after, { goalStatus: "completed" });
        assert.partialDeepStrictEqual(recovered.get(binding).goal, {
            status: "completed",
            stopReason: { code: "completed_verified" },
            observedUsage: paused.observedUsage,
            completion: { criteria: [{ basis: "asserted", observations: [{ id: rerun, freshness: "unverified" }] }] }
        });
        assert.deepEqual(await complete(3, [rerun]), after);
    } finally {
        execution.release();
        await Promise.allSettled([client.close(), pool.close()]);
    }
});

test("[host] a gateway goal needs a fresh workspace revision after a direct edit", { skip: process.platform !== "darwin" }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-source-evidence-"));
    const f = fixture(root.path);
    const environment = { HOME: f.home, CODEX_HOME: f.codexHome };
    const meta = { "openai/session": "verify-editor-change" };
    const conversationKey = createHash("sha256").update(meta["openai/session"]).digest("hex").slice(0, 24);
    const binding = admitExternalWorkspace({
        codexHome: f.codexHome,
        env: environment,
        conversationKey,
        role: ROLE,
        workspace: f.projectA,
        admittedBy: "operator"
    }).binding;
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    const goals = admission.workspaceControl!.goals;
    goals.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            title: "Check edited sources",
            idempotencyKey: "editor-change-goal",
            expectedRevision: 0,
            acceptanceCriteria: ["Tests pass"]
        })
    );
    assert.equal(goals.hasActiveGoalForWorkspace(f.projectA), true);
    assert.equal(goals.hasActiveGoalForWorkspace(f.projectB), false);
    const source = path.join(f.projectA, "source.ts");
    const payload = path.join(f.projectA, "large-input");
    writeFileSync(payload, "");
    truncateSync(payload, 1024 ** 3 + 1);
    writeFileSync(source, "const count = 1;");
    const recordPass = async () => {
        // The check is measured under an explicit coverage, so completion
        // re-observes exactly those inputs.
        const coverage: CommandInputCoverage = { version: 1, roots: ["."], excluded: [] };
        const inputRevision = (await observeCommandWorkspaceRevision(f.projectA, undefined, true, coverage)).revision;
        assert.ok(inputRevision);
        assert.equal(
            goals.recordObservedCheck(binding, {
                source: "gateway_command",
                name: "test",
                outcome: "passed",
                startedAt: new Date().toISOString(),
                inputRevision,
                inputCoverage: coverage
            }),
            true
        );
        return goals.get(binding).goal!.observedChecks.at(-1)!.id;
    };
    let latestPass = await recordPass();
    writeFileSync(source, "const count = 2;");
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.workspace": {
                    kind: "workspace-control",
                    server: "workspace",
                    role: ROLE,
                    tools: [...WORKSPACE_CONTROL_TOOLS]
                },
                "orchestrator.workspace-goals": {
                    kind: "workspace-goals",
                    server: "workspace-goals",
                    role: ROLE,
                    tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                }
            }
        },
        { gatewayEnv: environment, admission, commandsScheduler: new CommandScheduler() }
    );
    const workspaceClient = new Client({ name: "goal-source-workspace", version: "1.0.0" });
    const goalClient = new Client({ name: "goal-source-operations", version: "1.0.0" });
    try {
        const workspaceTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        const goalTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace-goals`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await Promise.all([workspaceClient.connect(workspaceTransport), goalClient.connect(goalTransport)]);
        const complete = (key: string) =>
            goalClient.callTool({
                name: "update_goal",
                _meta: meta,
                arguments: {
                    expectedRevision: goals.get(binding).revision,
                    idempotencyKey: `editor-change-complete-${key}`,
                    status: "completion_requested",
                    evidence: ["Ran tests"],
                    completionReport: {
                        summary: "Tests pass",
                        criteria: [{ criterion: "Tests pass", status: "met", evidence: "The test run passed", observations: [latestPass] }]
                    }
                }
            });
        // A direct edit after the pass makes it stale: it cannot back the criterion.
        const original = await complete("after-edit");
        assert.equal(original.isError, true);
        assert.match(JSON.stringify(original), /which is stale/u);
        assert.equal(goals.get(binding).goal?.status, "open");

        const bridge = (arguments_: Record<string, unknown>) =>
            workspaceClient.callTool({ name: GOAL_CONTINUE_BRIDGE_TOOL, _meta: meta, arguments: arguments_ });
        const remediation = await goalClient.callTool({
            name: "request_goal_continuation",
            _meta: meta,
            arguments: { expectedRevision: goals.get(binding).revision }
        });
        const reservation = remediation.structuredContent;
        assert.ok(isRecord(reservation), JSON.stringify(remediation));
        assert.partialDeepStrictEqual(reservation, { continuationReady: true });
        const { dispatchId, continuationPermit, expectedRevision } = reservation;
        const claim = await bridge({ action: "claim", dispatchId, permit: continuationPermit, expectedRevision });
        const claimResult = claim.structuredContent;
        assert.ok(isRecord(claimResult));
        assert.equal(claimResult.continuationAuthorized, true);
        const settlement = await bridge({
            action: "settle",
            dispatchId,
            settlementToken: claimResult.settlementToken,
            outcome: "acknowledged"
        });
        assert.partialDeepStrictEqual(settlement.structuredContent, { settled: true });
        assert.partialDeepStrictEqual(goals.get(binding).goal, {
            status: "open",
            observedUsage: { continuationsDispatched: 1 }
        });

        latestPass = await recordPass();
        const sourceLink = path.join(f.projectA, "outside-directory");
        symlinkSync(f.projectB, sourceLink);
        // An unobservable workspace revision means the pass cannot be shown
        // current; the refusal names why.
        const unobservable = await complete("uncovered-link");
        assert.equal(unobservable.isError, true);
        assert.match(JSON.stringify(unobservable), /could not be observed: uncovered_link/u);
        unlinkSync(sourceLink);
        latestPass = await recordPass();
        const checked = await complete("observable");
        assert.notEqual(checked.isError, true, JSON.stringify(checked));
        assert.equal(goals.get(binding).goal?.status, "completed");
        assert.equal(goals.get(binding).goal?.inputRevisionFailure, undefined);
        assert.equal(goals.hasActiveGoalForWorkspace(f.projectA), false);
    } finally {
        await Promise.allSettled([workspaceClient.close(), goalClient.close(), pool.close()]);
    }
});

test("SDK goal continuation fails closed when delegated work is active or unobservable", async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-task-evidence-"));
    const f = fixture(root.path);
    using socketDirectory = mkdtempDisposableSync(path.join(tmpdir(), "ags-"));
    const socketPath = localIpcEndpoint(socketDirectory.path, "scope.sock");
    let activity: "idle" | "approval_required" | "busy" | "unavailable" = "idle";
    let isProviderReady = false;
    let lateProviderActivity: "idle" | "approval_required" | "busy" | "unavailable" | null = null;
    let providerReadinessReads = 0;
    await using router = createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline === -1) return;
            const request = JSON.parse(buffer.slice(0, newline));
            assert.equal(request.method, "task.list");
            assert.equal(request.params.activityOnly, true);
            assert.equal(request.params.workspace, f.projectA);
            assert.match(request.params.coordinatorSession, /^chatgpt:orchestrator:/u);
            if (request.params.providerWaitRole === undefined) {
                socket.end(JSON.stringify({ id: request.id, ok: true, result: activity }) + "\n");
            } else {
                assert.equal(request.params.providerWaitRole, "worker");
                providerReadinessReads += 1;
                socket.end(
                    JSON.stringify({
                        id: request.id,
                        ok: true,
                        result: { activity: lateProviderActivity ?? activity, providerReady: isProviderReady }
                    }) + "\n"
                );
            }
        });
    });
    router.listen(socketPath);
    await once(router, "listening");
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: (server) => ({
            command: process.execPath,
            args: ["-e", GOAL_EVIDENCE_BACKEND, server]
        })
    });
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.workspace": {
                    kind: "workspace-control",
                    server: "workspace",
                    role: ROLE,
                    tools: [...WORKSPACE_CONTROL_TOOLS]
                },
                "orchestrator.workspace-goals": {
                    kind: "workspace-goals",
                    server: "workspace-goals",
                    role: ROLE,
                    tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                },
                "orchestrator.xacpx": {
                    kind: "external-admitted",
                    server: "xacpx",
                    role: ROLE,
                    tools: ["task_list", "task_get"]
                },
                "orchestrator.commands": {
                    kind: "external-admitted",
                    server: "commands",
                    role: ROLE,
                    tools: ["test", "build"]
                }
            }
        },
        {
            gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome, XACPX_ORCHESTRATION_SOCKET: socketPath },
            admission
        }
    );
    const client = new Client({ name: "goal-task-evidence-workspace", version: "1.0.0" });
    const goalClient = new Client({ name: "goal-task-evidence-operations", version: "1.0.0" });
    const commandsClient = new Client({ name: "goal-command-evidence-test", version: "1.0.0" });
    const delegationClient = new Client({ name: "goal-validator-evidence-test", version: "1.0.0" });
    const taskResults = path.join(f.projectA, "task-results.json");
    const commandResult = path.join(f.projectA, "command-result.json");
    const validatorResult = path.join(f.projectA, "validator-result.json");
    try {
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        await goalClient.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.workspace-goals`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        await commandsClient.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.commands`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        await delegationClient.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.xacpx`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const meta = { "openai/session": "goal-task-evidence" };
        const goalTools = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
        const call = (name: string, arguments_: Record<string, unknown>) =>
            (goalTools.has(name) ? goalClient : client).callTool({ name, arguments: arguments_, _meta: meta });
        assert.notEqual((await call("set_workspace", { workspace: f.projectA })).isError, true);
        assert.notEqual(
            (
                await call("set_goal", {
                    title: "Wait for prerequisites",
                    allowUserConfirmedFallback: true,
                    rawCommand: "/goal Wait for prerequisites",
                    expectedRevision: 0,
                    idempotencyKey: "goal-task-evidence-set",
                    acceptanceCriteria: ["The test passes"]
                })
            ).isError,
            true
        );
        const completeCommand = {
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 20,
            stdout: "",
            stderr: "",
            outputTruncated: false
        };
        const getGoal = async () => {
            const current = await call("get_goal", {});
            assert.ok(Array.isArray(current.content));
            const entry = current.content[0];
            assert.ok(isRecord(entry) && typeof entry.text === "string");
            return JSON.parse(entry.text).goal;
        };
        const startNativeCheck = () =>
            commandsClient.request(
                {
                    method: "tools/call",
                    params: { name: "test", arguments: {}, task: { ttl: 30_000 }, _meta: meta }
                },
                CreateTaskResultSchema
            );
        const getNativeCheck = (taskId: string, identity = meta) =>
            commandsClient.request(
                {
                    method: "tasks/result",
                    params: { taskId, _meta: identity }
                },
                CallToolResultSchema
            );
        const observeCheck = async (result: Record<string, unknown>) => {
            writeFileSync(commandResult, JSON.stringify(result));
            await commandsClient.callTool({ name: "test", arguments: {}, _meta: meta });
            return (await getGoal()).observedChecks.at(-1);
        };
        assert.partialDeepStrictEqual(await observeCheck({ status: "succeeded" }), {
            outcome: "unknown",
            stale: false
        });
        assert.partialDeepStrictEqual(
            await observeCheck({
                ...completeCommand,
                inputFreshness: "changed",
                cleanupVerified: true
            }),
            // A real pass over inputs that changed while it ran is kept as a
            // stale pass, never promoted to current evidence.
            { outcome: "passed", stale: true }
        );
        const unmeasured = await observeCheck({
            ...completeCommand,
            inputFreshness: "unchanged",
            cleanupVerified: true
        });
        // A pass with no measured input revision is kept without one: its
        // freshness reads as unverified.
        assert.partialDeepStrictEqual(unmeasured, { outcome: "passed", stale: false });
        assert.equal(unmeasured?.inputRevision, undefined);
        assert.partialDeepStrictEqual(
            await observeCheck({
                ...completeCommand,
                inputFreshness: "unchanged",
                cleanupVerified: false
            }),
            { outcome: "blocked", stale: false }
        );
        assert.partialDeepStrictEqual(
            await observeCheck({
                ...completeCommand,
                inputFreshness: "unchanged",
                inputRevision: "a".repeat(64),
                inputCoverage: { version: 1, roots: ["."], excluded: [] },
                cleanupVerified: true
            }),
            { outcome: "passed", stale: false }
        );

        writeFileSync(
            commandResult,
            JSON.stringify({
                ...completeCommand,
                commandId: "build",
                workspaceMayHaveChanged: true,
                cleanupVerified: true
            })
        );
        assert.notEqual((await commandsClient.callTool({ name: "build", arguments: {}, _meta: meta })).isError, true);
        const afterBuild = await getGoal();
        assert.partialDeepStrictEqual(afterBuild.observedChecks.slice(-2), [
            { name: "test", stale: true },
            { name: "build", stale: true }
        ]);

        const validator = {
            taskId: "validator-one",
            sourceHandle: "goal-coordinator",
            sourceKind: "coordinator",
            coordinatorSession: "goal-coordinator",
            workerSession: "goal-validator",
            workspace: f.projectA,
            cwd: f.projectA,
            targetAgent: "validator",
            role: "validator",
            task: "Verify the change",
            summary: "Finished",
            resultText: "No independently observed check results",
            createdAt: (await getGoal()).createdAt,
            updatedAt: new Date().toISOString(),
            provenance: admittedUnder((await getGoal()).id),
            eventSeq: 1,
            events: []
        };
        const observeValidator = async (status: "completed" | "failed" | "cancelled", task: Record<string, unknown> = validator) => {
            writeFileSync(validatorResult, JSON.stringify({ task: { ...task, status } }));
            await delegationClient.callTool({
                name: "task_get",
                arguments: { taskId: validator.taskId },
                _meta: meta
            });
            return (await getGoal()).observedChecks.filter((check: { source: string }) => check.source === "gateway_xacpx_validator");
        };
        assert.partialDeepStrictEqual(await observeValidator("completed"), [{ outcome: "unknown" }]);
        assert.partialDeepStrictEqual(await observeValidator("completed", { ...validator, taskId: "validator-passed", verdict: "passed" }), [
            { outcome: "unknown" },
            { outcome: "passed" }
        ]);
        assert.partialDeepStrictEqual(await observeValidator("completed", { ...validator, taskId: "validator-failed", verdict: "failed" }), [
            { outcome: "unknown" },
            { outcome: "passed" },
            { outcome: "failed" }
        ]);
        // A validator admitted under another goal incarnation, or with no
        // admission provenance at all, is never recorded against this goal --
        // even with the same workspace and the goal's own creation timestamp.
        const { provenance: _admitted, ...unattributedValidator } = validator;
        const otherGoalAdmission = admittedUnder(randomUUID());
        assert.equal((await observeValidator("failed", { ...validator, taskId: "other-goal", provenance: otherGoalAdmission })).length, 3);
        assert.equal((await observeValidator("failed", { ...validator, taskId: "no-goal", provenance: admittedUnder(null) })).length, 3);
        assert.equal((await observeValidator("failed", { ...unattributedValidator, taskId: "unattributed" })).length, 3);
        // A validator reports; it never fails its task to express a verdict.
        // A settlement that carried no verdict is recorded as what it was:
        // an uncertain outcome, a delegation that never started, or a
        // cancellation.
        assert.partialDeepStrictEqual(await observeValidator("failed", { ...validator, taskId: "validator-unknown" }), [
            { outcome: "unknown" },
            { outcome: "passed" },
            { outcome: "failed" },
            { outcome: "unknown" }
        ]);
        assert.equal((await observeValidator("failed", { ...validator, taskId: "validator-unknown" })).length, 4);
        assert.partialDeepStrictEqual(
            (await observeValidator("failed", { ...validator, taskId: "validator-startup", failureKind: "startup" })).at(-1),
            { outcome: "unavailable" }
        );
        assert.partialDeepStrictEqual(
            (await observeValidator("cancelled", { ...validator, taskId: "validator-cancelled", failureKind: "cancelled" })).at(-1),
            { outcome: "interrupted" }
        );
        const reserve = (expectedRevision = 1) => call("request_goal_continuation", { expectedRevision });

        for (const [tasks, waitReason] of [
            [null, "active_work_in_progress"],
            [[{ status: "waiting_for_human" }], "human_input_or_approval_required"],
            [[{ status: "needs_confirmation" }], "human_input_or_approval_required"]
        ]) {
            writeFileSync(taskResults, JSON.stringify({ tasks }));
            assert.partialDeepStrictEqual((await reserve()).structuredContent, {
                continuationReady: false,
                waitReason
            });
        }
        writeFileSync(taskResults, JSON.stringify({ tasks: [{ status: "completed" }] }));
        activity = "unavailable";
        assert.partialDeepStrictEqual((await reserve()).structuredContent, {
            continuationReady: false,
            waitReason: "active_work_in_progress"
        });
        activity = "approval_required";
        assert.partialDeepStrictEqual((await reserve()).structuredContent, {
            continuationReady: false,
            waitReason: "human_input_or_approval_required"
        });
        activity = "idle";
        const prepared = await reserve();
        assert.ok(isRecord(prepared.structuredContent));
        assert.equal(prepared.structuredContent.continuationReady, true);

        activity = "busy";
        const deniedClaim = await call("goal_continuation_bridge", {
            action: "claim",
            dispatchId: prepared.structuredContent.dispatchId,
            permit: prepared.structuredContent.continuationPermit,
            expectedRevision: 1
        });
        assert.equal(deniedClaim.isError, true);
        assert.match(JSON.stringify(deniedClaim), /XACPX coordinator still has active work/u);
        assert.equal(deniedClaim.structuredContent, undefined);

        activity = "idle";
        const checkpointDispatch = (await reserve()).structuredContent;
        assert.ok(isRecord(checkpointDispatch));
        const dispatchId = checkpointDispatch.dispatchId;
        const checkpointClaim = (
            await call("goal_continuation_bridge", {
                action: "claim",
                dispatchId,
                permit: checkpointDispatch.continuationPermit,
                expectedRevision: 1
            })
        ).structuredContent;
        assert.ok(isRecord(checkpointClaim) && checkpointClaim.continuationAuthorized === true);
        activity = "approval_required";
        const blockedCheckpoint = await call("get_goal", { dispatchId });
        assert.equal(blockedCheckpoint.isError, true);
        assert.match(JSON.stringify(blockedCheckpoint), /peer request is waiting for approval/u);
        assert.partialDeepStrictEqual(await getGoal(), { inFlightDispatch: { dispatchId, status: "claimed" } });
        activity = "idle";
        assert.partialDeepStrictEqual((await call("get_goal", { dispatchId })).structuredContent, {
            revision: 1,
            goal: { status: "open" }
        });
        assert.partialDeepStrictEqual(
            (
                await call("goal_continuation_bridge", {
                    action: "settle",
                    dispatchId,
                    outcome: "cancelled",
                    settlementToken: checkpointClaim.settlementToken
                })
            ).structuredContent,
            { settled: true, outcome: "cancelled" }
        );

        const clear = (expectedRevision = 1) =>
            call("clear_goal", {
                expectedRevision,
                idempotencyKey: "goal-task-evidence-clear",
                rawCommand: "/goal clear"
            });
        activity = "approval_required";
        const blockedClear = await clear();
        assert.equal(blockedClear.isError, true);
        assert.match(JSON.stringify(blockedClear), /peer request is waiting for approval/u);
        activity = "idle";
        const runDirectory = path.join(f.codexHome, "run");
        const rootLease = createWorkspaceLeaseFixture(runDirectory, commandWorkspaceKey(f.projectA));
        for (const runRoot of [runDirectory, autodevRunDirectory()]) {
            const unrelatedLease = createWorkspaceLeaseFixture(runRoot, commandWorkspaceKey(f.projectB)).tryAcquire();
            assert.ok(unrelatedLease);
            try {
                const scopedLease = createWorkspaceLeaseFixture(runRoot, commandWorkspaceKey(f.projectA));
                const leasePrepared = await reserve();
                assert.ok(isRecord(leasePrepared.structuredContent));
                assert.equal(leasePrepared.structuredContent.continuationReady, true);
                const heldAtClaim = scopedLease.tryAcquire();
                assert.ok(heldAtClaim);
                try {
                    const rejected = await call("goal_continuation_bridge", {
                        action: "claim",
                        expectedRevision: 1,
                        dispatchId: leasePrepared.structuredContent.dispatchId,
                        permit: leasePrepared.structuredContent.continuationPermit
                    });
                    assert.equal(rejected.isError, true);
                    assert.match(JSON.stringify(rejected), /Commands recovery lease/u);
                    const clearWhileHeld = await clear();
                    assert.equal(clearWhileHeld.isError, true);
                    assert.match(JSON.stringify(clearWhileHeld), /Commands recovery lease/u);
                } finally {
                    heldAtClaim.release();
                }
            } finally {
                unrelatedLease.release();
            }
        }

        const binding = readExternalWorkspaceState(f.codexHome).bindings[0];
        assert.ok(binding);
        const nested = path.join(f.projectA, "nested");
        mkdirSync(nested);
        const coordinator = gatewayXacpxCoordinatorSession("external", ROLE, f.projectA, binding.session);
        const journal = openXacpxCoordinatorJournal(xacpxCoordinatorJournalDirectory(f.codexHome), coordinator, f.projectA);
        try {
            journal.save({
                version: 1,
                coordinatorSession: coordinator,
                workspaceRoot: f.projectA,
                createdAt: validator.createdAt,
                mayHaveExecuted: false,
                groups: [],
                peers: [],
                tasks: [
                    {
                        ...validator,
                        sourceKind: "coordinator",
                        sourceHandle: coordinator,
                        coordinatorSession: coordinator,
                        cwd: nested,
                        status: "completed"
                    }
                ]
            });
        } finally {
            journal.close();
        }
        const nestedLease = createWorkspaceLeaseFixture(runDirectory, commandWorkspaceKey(nested)).tryAcquire();
        assert.ok(nestedLease);
        try {
            assert.partialDeepStrictEqual((await reserve()).structuredContent, {
                continuationReady: false,
                waitReason: "active_work_in_progress"
            });
            const rejected = await clear();
            assert.equal(rejected.isError, true);
            assert.match(JSON.stringify(rejected), /Commands recovery lease/u);
        } finally {
            nestedLease.release();
        }
        const journalRoot = xacpxCoordinatorJournalDirectory(f.codexHome);
        const checkpoint = path.join(journalRoot, createHash("sha256").update(coordinator).digest("hex"), "checkpoint.json");
        const savedCheckpoint = readFileSync(checkpoint, "utf8");
        writeFileSync(checkpoint, "{");
        try {
            assert.partialDeepStrictEqual((await reserve()).structuredContent, {
                continuationReady: false,
                waitReason: "active_work_in_progress"
            });
            const rejected = await clear();
            assert.equal(rejected.isError, true);
            assert.match(JSON.stringify(rejected), /coordinator checkpoint could not be verified/u);
        } finally {
            writeFileSync(checkpoint, savedCheckpoint);
        }
        assert.equal((await getGoal()).title, "Wait for prerequisites");
        const allocationFailure = {
            ...validator,
            taskId: "allocation-validator",
            status: "failed",
            allocationUnavailable: true,
            allocationLimited: true,
            updatedAt: new Date().toISOString()
        };
        writeFileSync(
            taskResults,
            JSON.stringify({
                tasks: [
                    { ...allocationFailure, workspace: f.projectB },
                    // Another goal's (or an unattributed) allocation failure
                    // never blocks this goal.
                    { ...allocationFailure, taskId: "other-goal-allocation", provenance: otherGoalAdmission },
                    { ...allocationFailure, taskId: "unattributed-allocation", provenance: undefined },
                    {
                        ...allocationFailure,
                        taskId: "prose-only-validator",
                        allocationUnavailable: undefined,
                        allocationLimited: undefined,
                        resultText: "No eligible provider"
                    }
                ]
            })
        );
        const pendingClaim = await reserve();
        assert.ok(isRecord(pendingClaim.structuredContent));
        assert.equal(pendingClaim.structuredContent.continuationReady, true);

        writeFileSync(taskResults, JSON.stringify({ tasks: [allocationFailure] }));
        const allocationClaim = await call("goal_continuation_bridge", {
            action: "claim",
            dispatchId: pendingClaim.structuredContent.dispatchId,
            permit: pendingClaim.structuredContent.continuationPermit,
            expectedRevision: 1
        });
        assert.ok(isRecord(allocationClaim.structuredContent));
        assert.equal(allocationClaim.structuredContent.continuationAuthorized, true);
        assert.partialDeepStrictEqual(
            (
                await call("goal_continuation_bridge", {
                    action: "settle",
                    dispatchId: pendingClaim.structuredContent.dispatchId,
                    outcome: "cancelled",
                    settlementToken: allocationClaim.structuredContent.settlementToken
                })
            ).structuredContent,
            { settled: true, outcome: "cancelled" }
        );
        assert.partialDeepStrictEqual(await getGoal(), {
            status: "open",
            stopReason: null,
            inFlightDispatch: null,
            observedUsage: { continuationsDispatched: 0 }
        });
        assert.notEqual(
            (
                await call("update_goal", {
                    expectedRevision: 1,
                    idempotencyKey: "goal-task-evidence-pause",
                    status: "paused",
                    rawCommand: "/goal pause"
                })
            ).isError,
            true
        );
        const quotaGoal = await getGoal();
        assert.equal(
            quotaGoal.observedChecks.some((check: { name: string }) => check.name === "validator:allocation-validator"),
            false
        );
        const resume = () =>
            call("update_goal", {
                expectedRevision: 2,
                idempotencyKey: "goal-task-evidence-resume",
                status: "open",
                rawCommand: "/goal resume"
            });
        activity = "approval_required";
        const approvalPending = await resume();
        assert.equal(approvalPending.isError, true);
        assert.match(JSON.stringify(approvalPending), /peer request is waiting for approval/u);
        const stillPaused = await getGoal();
        assert.equal(stillPaused.status, "paused");
        assert.deepEqual(stillPaused.observedUsage, quotaGoal.observedUsage);

        activity = "idle";
        const heldAtResume = rootLease.tryAcquire();
        assert.ok(heldAtResume);
        try {
            const commandsPending = await resume();
            assert.equal(commandsPending.isError, true);
            assert.match(JSON.stringify(commandsPending), /Commands recovery lease/u);
            assert.equal((await getGoal()).status, "paused");
        } finally {
            heldAtResume.release();
        }
        const resumed = await resume();
        assert.notEqual(resumed.isError, true);
        activity = "busy";
        assert.deepEqual(await resume(), resumed);
        activity = "idle";
        const lateAllocation = await reserve(3);
        assert.ok(isRecord(lateAllocation.structuredContent));
        assert.equal(lateAllocation.structuredContent.continuationReady, true);
        const now = Date.now();
        const laterFailure = {
            ...allocationFailure,
            allocationLimited: undefined,
            updatedAt: new Date(Math.max(now, Date.parse(allocationFailure.updatedAt) + 1)).toISOString()
        };
        writeFileSync(taskResults, JSON.stringify({ tasks: [laterFailure] }));
        const lateAllocationClaim = await call("goal_continuation_bridge", {
            action: "claim",
            dispatchId: lateAllocation.structuredContent.dispatchId,
            permit: lateAllocation.structuredContent.continuationPermit,
            expectedRevision: 3
        });
        assert.ok(isRecord(lateAllocationClaim.structuredContent));
        assert.equal(lateAllocationClaim.structuredContent.continuationAuthorized, true);
        assert.partialDeepStrictEqual(
            (
                await call("goal_continuation_bridge", {
                    action: "settle",
                    dispatchId: lateAllocation.structuredContent.dispatchId,
                    outcome: "cancelled",
                    settlementToken: lateAllocationClaim.structuredContent.settlementToken
                })
            ).structuredContent,
            { settled: true, outcome: "cancelled" }
        );
        assert.partialDeepStrictEqual(await getGoal(), { status: "open", stopReason: null });
        assert.notEqual(
            (
                await call("update_goal", {
                    expectedRevision: 3,
                    idempotencyKey: "goal-task-evidence-second-pause",
                    status: "paused",
                    rawCommand: "/goal pause"
                })
            ).isError,
            true
        );
        writeFileSync(taskResults, JSON.stringify({ tasks: [{ status: "completed" }] }));
        assert.notEqual((await clear(4)).isError, true);
        assert.notEqual(
            (
                await call("set_goal", {
                    expectedRevision: 5,
                    idempotencyKey: "goal-task-evidence-approval-set",
                    title: "Finish after peer approval",
                    allowUserConfirmedFallback: true,
                    rawCommand: "/goal Finish after peer approval",
                    acceptanceCriteria: ["The test passes"]
                })
            ).isError,
            true
        );
        const approvalGoal = await getGoal();
        const currentValidatorFailure = {
            ...validator,
            taskId: "unpolled-validator",
            status: "failed",
            createdAt: approvalGoal.createdAt,
            updatedAt: approvalGoal.createdAt,
            provenance: admittedUnder(approvalGoal.id)
        };
        const approvalStart = Date.parse(approvalGoal.createdAt);
        const interruptedValidator = {
            ...currentValidatorFailure,
            taskId: "unpolled-interrupted-validator",
            status: "cancelled",
            failureKind: "cancelled",
            updatedAt: new Date(approvalStart + 1).toISOString()
        };
        const passedValidator = {
            ...currentValidatorFailure,
            taskId: "unpolled-passed-validator",
            status: "completed",
            verdict: "passed",
            updatedAt: new Date(approvalStart + 2).toISOString()
        };
        writeFileSync(
            taskResults,
            JSON.stringify({
                tasks: [
                    // Created at the same instant as the replacement goal and
                    // observed later, but admitted under the replaced one: its
                    // provenance, not its timestamps, decides it is not this goal's.
                    {
                        ...currentValidatorFailure,
                        taskId: "validator-from-prior-goal",
                        provenance: validator.provenance,
                        updatedAt: new Date(approvalStart + 1).toISOString()
                    },
                    // Intentionally newest first and include an exact duplicate.
                    passedValidator,
                    interruptedValidator,
                    currentValidatorFailure,
                    interruptedValidator
                ]
            })
        );
        const goalRevision = async () => {
            const current = await call("get_goal", {});
            assert.ok(isRecord(current.structuredContent) && typeof current.structuredContent.revision === "number");
            return current.structuredContent.revision;
        };
        const requestCompletion = (
            expectedRevision: number,
            idempotencyKey: string,
            observations: readonly string[],
            failures: readonly { observation: string; explanation: string }[]
        ) =>
            call("update_goal", {
                expectedRevision,
                idempotencyKey,
                status: "completion_requested",
                remainingWork: [],
                evidence: ["The test passed"],
                completionReport: {
                    summary: "Finished after peer approval",
                    criteria: [{ criterion: "The test passes", status: "met", evidence: "The gateway observed the test pass", observations }],
                    failures
                }
            });
        // The goal's own unsettled validator must be explained, never
        // concealed; the prior goal's settlement is not this goal's to
        // explain. A failed validator task carried no verdict, so the
        // outstanding observation is an uncertain outcome, not a failed
        // validation.
        const unexplained = await requestCompletion(6, "goal-task-evidence-completion", [], []);
        assert.equal(unexplained.isError, true);
        assert.match(JSON.stringify(unexplained), /Explain every outstanding observed failure[^"]*validator:unpolled-validator unknown/u);
        assert.match(JSON.stringify(unexplained), /validator:unpolled-interrupted-validator interrupted/u);
        assert.doesNotMatch(JSON.stringify(unexplained), /validator-from-prior-goal/u);
        const structuredGoal = await call("get_goal", {});
        assert.partialDeepStrictEqual(structuredGoal.structuredContent, {
            status: "set",
            evidence: {
                passed: [{ name: "validator:unpolled-passed-validator", freshness: "unverified" }],
                pending: [],
                outstanding: [
                    { name: "validator:unpolled-validator", outcome: "unknown" },
                    { name: "validator:unpolled-interrupted-validator", outcome: "interrupted" }
                ]
            }
        });
        const failedGoal = await getGoal();
        assert.equal(failedGoal.status, "open");
        const validatorChecks: readonly { readonly id: string; readonly name: string; readonly outcome: string }[] = failedGoal.observedChecks;
        assert.deepEqual(
            validatorChecks.map(({ name, outcome }) => ({ name, outcome })),
            [
                { name: "validator:unpolled-validator", outcome: "unknown" },
                { name: "validator:unpolled-interrupted-validator", outcome: "interrupted" },
                { name: "validator:unpolled-passed-validator", outcome: "passed" }
            ]
        );
        const validatorFailures = validatorChecks
            .filter((check) => check.outcome !== "passed")
            .map((check) => ({
                observation: check.id,
                explanation:
                    "The interrupted or uncertain delegation did not establish a verdict; a fresh gateway validation now covers the requirement."
            }));
        assert.equal(validatorFailures.length, 2);
        const other = { "openai/session": "unrelated-goal-task-evidence" };
        assert.notEqual(
            (
                await client.callTool({
                    name: "set_workspace",
                    arguments: { workspace: f.projectA },
                    _meta: other
                })
            ).isError,
            true
        );
        writeFileSync(
            commandResult,
            JSON.stringify({
                ...completeCommand,
                inputFreshness: "unchanged",
                inputRevision: "a".repeat(64),
                inputCoverage: { version: 1, roots: ["."], excluded: [] },
                cleanupVerified: true
            })
        );
        const clockFixture = path.join(f.projectA, "future-task-clock");
        writeFileSync(clockFixture, "");
        const { task: nativeCheck } = await startNativeCheck();
        unlinkSync(clockFixture);
        const pendingGoal = await getGoal();
        assert.equal(pendingGoal.observedChecks.length, failedGoal.observedChecks.length + 1);
        assert.partialDeepStrictEqual(pendingGoal.observedChecks.at(-1), {
            name: "test",
            outcome: "pending",
            stale: false
        });
        await assert.rejects(getNativeCheck(nativeCheck.taskId, other), /Task not found/u);
        assert.deepEqual((await getGoal()).observedChecks, pendingGoal.observedChecks);
        const getCheckStatus = (identity = meta) =>
            commandsClient.request(
                {
                    method: "tasks/get",
                    params: { taskId: nativeCheck.taskId, _meta: identity }
                },
                TaskSchema
            );
        await assert.rejects(getCheckStatus(other), /Task not found/u);
        assert.deepEqual((await getGoal()).observedChecks, pendingGoal.observedChecks);
        const withheld = path.join(f.projectA, "withhold-native-result");
        writeFileSync(withheld, "");
        const terminalWithoutResult = await getCheckStatus();
        assert.equal(terminalWithoutResult.status, "completed");
        // Every observation of the native task is the same run: its one check
        // is updated in place rather than joined by another.
        const runCheck = pendingGoal.observedChecks.at(-1)!;
        assert.equal(typeof runCheck.executionId, "string");
        const unknownGoal = await getGoal();
        assert.equal(unknownGoal.observedChecks.length, pendingGoal.observedChecks.length);
        assert.partialDeepStrictEqual(unknownGoal.observedChecks.at(-1), {
            id: runCheck.id,
            executionId: runCheck.executionId,
            name: "test",
            outcome: "unknown",
            stale: false
        });

        unlinkSync(withheld);
        const terminalWithResult = await getCheckStatus();
        assert.equal(terminalWithResult.status, "completed");
        const availableTaskResult = await getNativeCheck(nativeCheck.taskId);
        assert.partialDeepStrictEqual(availableTaskResult.structuredContent, {
            inputRevision: "a".repeat(64),
            inputCoverage: { version: 1, roots: ["."], excluded: [] }
        });
        const checked = await getGoal();
        const checkOutcomes = (checks: readonly { readonly outcome: string }[]) => checks.map((check) => check.outcome);
        assert.deepEqual(checkOutcomes(checked.observedChecks), [...checkOutcomes(failedGoal.observedChecks), "passed"]);
        assert.equal(checked.observedChecks.at(-1)!.id, runCheck.id);
        const results = await Promise.all([getNativeCheck(nativeCheck.taskId), getNativeCheck(nativeCheck.taskId)]);
        assert.partialDeepStrictEqual(
            results.map((result) => result.structuredContent),
            [
                {
                    commandId: "test",
                    inputFreshness: "unchanged",
                    inputRevision: "a".repeat(64),
                    inputCoverage: { version: 1, roots: ["."], excluded: [] }
                },
                {
                    commandId: "test",
                    inputFreshness: "unchanged",
                    inputRevision: "a".repeat(64),
                    inputCoverage: { version: 1, roots: ["."], excluded: [] }
                }
            ]
        );
        const observedGoal = await getGoal();
        assert.deepEqual(observedGoal.observedChecks, checked.observedChecks);
        assert.partialDeepStrictEqual(observedGoal.observedChecks.at(-1), {
            name: "test",
            outcome: "passed",
            stale: false
        });
        // A pending approval holds a valid completion request open.
        activity = "approval_required";
        const held = await requestCompletion(await goalRevision(), "goal-task-evidence-held", [runCheck.id], validatorFailures);
        assert.notEqual(held.isError, true);
        assert.partialDeepStrictEqual(held.structuredContent, { goalStatus: "open" });
        assert.ok(isRecord(held.structuredContent) && typeof held.structuredContent.completionHeldBy === "string");
        assert.equal((await getGoal()).status, "open");
        activity = "idle";
        const heldAtCompletion = rootLease.tryAcquire();
        assert.ok(heldAtCompletion);
        try {
            const blocked = await requestCompletion(await goalRevision(), "goal-task-evidence-leased", [runCheck.id], validatorFailures);
            assert.notEqual((await getGoal()).status, "completed", JSON.stringify(blocked));
        } finally {
            heldAtCompletion.release();
        }
        const rerun = await observeCheck({
            ...completeCommand,
            inputFreshness: "unchanged",
            inputRevision: "a".repeat(64),
            inputCoverage: { version: 1, roots: ["."], excluded: [] },
            cleanupVerified: true
        });
        assert.partialDeepStrictEqual(rerun, { outcome: "passed", stale: false });
        const completed = await requestCompletion(await goalRevision(), "goal-task-evidence-done", [rerun!.id], validatorFailures);
        assert.notEqual(completed.isError, true, JSON.stringify(completed));
        const done = await getGoal();
        assert.equal(done.status, "completed");
        assert.partialDeepStrictEqual(done.completion, {
            criteria: [{ basis: "observed", observations: [{ id: rerun!.id, freshness: "fresh" }] }],
            failures: [
                { observation: { name: "validator:unpolled-validator", outcome: "unknown" } },
                { observation: { name: "validator:unpolled-interrupted-validator", outcome: "interrupted" } }
            ]
        });
        assert.notEqual(
            (
                await call("clear_goal", {
                    expectedRevision: await goalRevision(),
                    idempotencyKey: "goal-task-evidence-approval-clear",
                    rawCommand: "/goal clear"
                })
            ).isError,
            true
        );
        assert.equal(await getGoal(), null);

        // An explicitly indispensable role waits for the Router's read-only
        // verdict, not for another model turn or a real allocation attempt.
        assert.notEqual(
            (
                await call("set_goal", {
                    title: "Require a delegated worker",
                    allowUserConfirmedFallback: true,
                    rawCommand: "/goal Require a delegated worker",
                    expectedRevision: await goalRevision(),
                    idempotencyKey: "goal-provider-wait-set"
                })
            ).isError,
            true
        );
        assert.equal(
            (
                await call("update_goal", {
                    expectedRevision: await goalRevision(),
                    idempotencyKey: "goal-provider-wait-invalid",
                    providerWaitRole: "orchestrator"
                })
            ).isError,
            true
        );
        assert.notEqual(
            (
                await call("update_goal", {
                    expectedRevision: await goalRevision(),
                    idempotencyKey: "goal-provider-wait-required",
                    providerWaitRole: "worker"
                })
            ).isError,
            true
        );
        const waitingRevision = await goalRevision();
        for (const late of ["approval_required", "busy", "unavailable"] as const) {
            lateProviderActivity = late;
            assert.partialDeepStrictEqual((await reserve(waitingRevision)).structuredContent, {
                continuationReady: false,
                waitReason: late === "approval_required" ? "human_input_or_approval_required" : "active_work_in_progress",
                stopped: false
            });
            const stillWaiting = await getGoal();
            assert.partialDeepStrictEqual(stillWaiting.providerWait, { role: "worker", state: "pending", lastCheckedAt: null });
            assert.equal(stillWaiting.observedUsage.continuationsDispatched, 0);
            assert.equal(stillWaiting.inFlightDispatch, null);
        }
        lateProviderActivity = null;
        const readsBeforeWaiting = providerReadinessReads;
        assert.partialDeepStrictEqual((await reserve(waitingRevision)).structuredContent, {
            continuationReady: false,
            waitReason: "provider_resource_wait",
            stopped: false
        });
        const waitingGoal = await getGoal();
        assert.partialDeepStrictEqual(waitingGoal.providerWait, { role: "worker", state: "waiting" });
        assert.equal(waitingGoal.observedUsage.continuationsDispatched, 0);
        assert.equal(providerReadinessReads, readsBeforeWaiting + 1);
        assert.partialDeepStrictEqual((await reserve(waitingRevision)).structuredContent, {
            continuationReady: false,
            waitReason: "provider_resource_wait"
        });
        assert.equal(providerReadinessReads, readsBeforeWaiting + 1, "retry deadline prevents provider polling on every call");

        // Advance the test clock beyond the persisted retry deadline.
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        t.mock.timers.tick(31_000);
        isProviderReady = true;
        const recovered = await reserve(waitingRevision);
        assert.partialDeepStrictEqual(recovered.structuredContent, { continuationReady: true });
        assert.equal(providerReadinessReads, readsBeforeWaiting + 2);
        assert.equal((await getGoal()).observedUsage.continuationsDispatched, 0);
    } finally {
        await Promise.allSettled([client.close(), goalClient.close(), commandsClient.close(), delegationClient.close(), pool.close()]);
    }
});

test("[host] only a signed ACP worker running for the goal can contribute scoped evidence", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-delegate-"));
    const f = fixture(root.path);
    const environment = { HOME: f.home, CODEX_HOME: f.codexHome };
    const bind = (conversationKey: string) =>
        admitExternalWorkspace({
            codexHome: f.codexHome,
            env: environment,
            conversationKey,
            role: ROLE,
            workspace: f.projectA,
            admittedBy: "operator"
        }).binding;
    const parent = bind(A);
    const unrelated = bind(B);
    const independent = admitExternalWorkspace({
        codexHome: f.codexHome,
        env: environment,
        conversationKey: "1234567890abcd567890abcd",
        role: ROLE,
        workspace: f.projectB,
        admittedBy: "operator"
    }).binding;
    const coordinatorFor = (binding: typeof parent) => gatewayXacpxCoordinatorSession("external", binding.role, binding.workspace, binding.session);
    const coordinator = coordinatorFor(parent);
    const nested = path.join(f.projectA, "subproject");
    mkdirSync(nested);
    writeFileSync(path.join(nested, "change.txt"), "initial");
    for (const cwd of [f.projectA, nested]) {
        writeFileSync(
            path.join(cwd, "command-result.json"),
            JSON.stringify({
                commandId: "test",
                status: "succeeded",
                exitCode: 0,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false,
                inputFreshness: "unchanged",
                inputRevision: "a".repeat(64),
                inputCoverage: { version: 1, roots: ["."], excluded: [] },
                cleanupVerified: true
            })
        );
    }
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: (server) => ({ command: process.execPath, args: ["-e", GOAL_EVIDENCE_BACKEND, server] })
    });
    const store = admission.workspaceControl!.goals!;
    const setGoal = (binding: typeof parent) =>
        store.set(
            binding,
            chatgptGoalSetInputSchema.parse({
                title: "Verify the goal",
                rawCommand: "/goal Verify the goal",
                expectedRevision: 0,
                idempotencyKey: "delegate-evidence-goal",
                acceptanceCriteria: ["The suite passes"]
            })
        );
    setGoal(parent);
    setGoal(unrelated);
    setGoal(independent);
    const seedPass = (binding: typeof parent) => {
        const observedAt = store.get(binding).goal!.createdAt;
        assert.equal(
            store.recordObservedCheck(binding, {
                source: "gateway_command",
                name: "test",
                outcome: "passed",
                observedAt
            }),
            true
        );
    };
    seedPass(unrelated);
    seedPass(independent);
    const startedAt = store.get(parent).goal!.createdAt;
    const parentGoalId = store.get(parent).goal!.id;
    const task = (workerSession: string, cwd: string, role = "validator", goalId: string | null = parentGoalId) => ({
        taskId: workerSession,
        workerSession,
        coordinatorSession: coordinator,
        sourceHandle: coordinator,
        sourceKind: "coordinator" as const,
        workspace: f.projectA,
        cwd,
        targetAgent: role,
        role,
        task: "Verify the goal",
        status: "running" as const,
        summary: "Running",
        resultText: "",
        createdAt: startedAt,
        updatedAt: startedAt,
        provenance: admittedUnder(goalId),
        eventSeq: 1,
        events: []
    });
    const peer = (targetTransportSession: string, goalId: string) => ({
        requestId: `peer-${targetTransportSession}`,
        originator: { alias: "root-validator" },
        target: { alias: targetTransportSession, workspace: path.basename(f.projectA) },
        coordinator,
        task: "Verify the goal for a peer",
        status: "running" as const,
        createdAt: startedAt,
        updatedAt: startedAt,
        targetTransportSession,
        provenance: admittedUnder(goalId)
    });
    const journal = openXacpxCoordinatorJournal(xacpxCoordinatorJournalDirectory(f.codexHome), coordinator, f.projectA);
    try {
        journal.save({
            version: 1,
            coordinatorSession: coordinator,
            workspaceRoot: f.projectA,
            createdAt: startedAt,
            mayHaveExecuted: false,
            groups: [],
            // A peer request runs as a turn on its target worker: the worker
            // contributes only while running one admitted under this goal.
            peers: [peer("peer-validator", parentGoalId), peer("other-goal-peer-validator", store.get(unrelated).goal!.id)],
            tasks: [
                task("root-validator", f.projectA),
                task("nested-validator", nested),
                task("nested-worker", nested, "worker"),
                // Running under this coordinator at the goal's own instant, but
                // admitted under another incarnation or under none.
                task("other-goal-validator", f.projectA, "validator", store.get(unrelated).goal!.id),
                task("no-goal-validator", f.projectA, "validator", null)
            ]
        });
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.validator.commands": {
                        kind: "admitted",
                        role: "validator",
                        server: "commands",
                        tools: ["test"]
                    },
                    "local.worker.filesystem": {
                        kind: "admitted",
                        role: "worker",
                        server: "filesystem",
                        tools: ["write_file"]
                    }
                }
            },
            { gatewayEnv: environment, admission }
        );
        const validator = new Client({ name: "goal-delegate-validator", version: "1.0.0" });
        const worker = new Client({ name: "goal-delegate-worker", version: "1.0.0" });
        const connect = (client: Client, route: string) =>
            client.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${route}`), {
                    requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
                })
            );
        const grant = (session: string, cwd: string, parentCoordinator?: string, role = "validator") =>
            issueLaunchGrant({
                env: environment,
                launchDirectory: cwd,
                role,
                session,
                ...(parentCoordinator && { parentCoordinator })
            }).grant;
        const verify = async (session: string, cwd: string, signedParent?: string) => {
            const result = await validator.callTool({
                name: "test",
                arguments: {},
                _meta: { [SESSION_GRANT_META_KEY]: grant(session, cwd, signedParent), parentCoordinator: coordinator }
            });
            assert.notEqual(result.isError, true, JSON.stringify(result));
        };
        try {
            await Promise.all([connect(validator, "local.validator.commands"), connect(worker, "local.worker.filesystem")]);
            await verify("root-validator", f.projectA);
            await verify("root-validator", f.projectA, coordinatorFor(unrelated));
            await verify("unlisted-validator", f.projectA, coordinator);
            await verify("nested-validator", nested, coordinator);
            await verify("other-goal-validator", f.projectA, coordinator);
            await verify("no-goal-validator", f.projectA, coordinator);
            await verify("other-goal-peer-validator", f.projectA, coordinator);
            assert.deepEqual(store.get(parent).goal?.observedChecks, []);
            await verify("peer-validator", f.projectA, coordinator);
            assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks, [
                { name: "test", source: "gateway_command", outcome: "passed", stale: false }
            ]);
            await verify("root-validator", f.projectA, coordinator);
            assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), {
                name: "test",
                source: "gateway_command",
                outcome: "passed",
                stale: false
            });
            const write = async (file: string, content: string, isError = false) => {
                const result = await worker.callTool({
                    name: "write_file",
                    arguments: { path: file, content },
                    _meta: { [SESSION_GRANT_META_KEY]: grant("nested-worker", nested, coordinator, "worker") }
                });
                assert.equal(result.isError === true, isError, JSON.stringify(result));
            };
            const isSandboxAvailable = process.platform === "darwin";
            if (isSandboxAvailable) {
                await write("./change.txt", "initial");
                assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks, [{ stale: false }]);
                assert.deepEqual(store.get(parent).goal?.workspaceProgressOperations, []);
            }
            await write("change.txt", "changed");
            assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks, [{ stale: true }]);
            assert.partialDeepStrictEqual(store.get(unrelated).goal?.observedChecks, [{ stale: true }]);
            assert.partialDeepStrictEqual(store.get(independent).goal?.observedChecks, [{ stale: false }]);
            assert.equal(store.get(parent).goal?.workspaceProgressOperations.length, isSandboxAvailable ? 1 : 0);
            if (isSandboxAvailable) {
                await verify("root-validator", f.projectA, coordinator);
                await write("./change.txt", "changed");
                assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), { stale: false });
                assert.equal(store.get(parent).goal?.workspaceProgressOperations.length, 1);

                // An oversized destination cannot supply credit, but the write must
                // still invalidate the prior validation.
                writeFileSync(path.join(nested, "large.txt"), Buffer.alloc(4 * 1024 * 1024 + 1));
                await write("large.txt", "replacement");
                assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), { stale: true });
                assert.equal(store.get(parent).goal?.workspaceProgressOperations.length, 1);
            }
            await verify("root-validator", f.projectA, coordinator);
            const progressBeforeFailure = store.get(parent).goal!.workspaceProgressOperations.length;
            const partialWrite = path.join(nested, "partial-write.txt");
            const failureContent = "report failure after writing";
            if (isSandboxAvailable) {
                writeFileSync(partialWrite, failureContent);
                await write("partial-write.txt", failureContent, true);
                assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), { stale: false });
            }
            writeFileSync(partialWrite, Buffer.alloc(4 * 1024 * 1024 + 1));
            await write("partial-write.txt", failureContent, true);
            assert.equal(readFileSync(partialWrite, "utf8"), failureContent);
            assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), { stale: true });
            assert.equal(store.get(parent).goal?.workspaceProgressOperations.length, progressBeforeFailure);
            await verify("root-validator", f.projectA, coordinator);
            const checkCount = store.get(parent).goal!.observedChecks.length;
            const progressCount = store.get(parent).goal!.workspaceProgressOperations.length;
            writeFileSync(
                path.join(nested, "command-result.json"),
                JSON.stringify({
                    commandId: "test",
                    status: "succeeded",
                    exitCode: 0,
                    durationMs: 1,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false,
                    inputFreshness: "changed",
                    workspaceMayHaveChanged: true,
                    cleanupVerified: true
                })
            );
            await verify("nested-validator", nested, coordinator);
            assert.equal(store.get(parent).goal?.observedChecks.length, checkCount);
            assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), { stale: true });
            assert.equal(store.get(parent).goal?.workspaceProgressOperations.length, progressCount);
            const unrelatedCheckCount = store.get(unrelated).goal!.observedChecks.length;
            assert.equal(unrelatedCheckCount, 1);
            assert.deepEqual(store.get(unrelated).goal?.workspaceProgressOperations, []);

            await verify("root-validator", f.projectA, coordinator);
            const result = await worker.callTool({
                name: "write_file",
                arguments: { path: "change.txt", content: "shared edit outside goal delegation" },
                _meta: { [SESSION_GRANT_META_KEY]: grant("standalone-worker", nested, undefined, "worker") }
            });
            assert.notEqual(result.isError, true);
            assert.partialDeepStrictEqual(store.get(parent).goal?.observedChecks.at(-1), { stale: true });
            assert.equal(store.get(parent).goal?.workspaceProgressOperations.length, progressCount);
            const reopenedStore = createChatgptGoalStore(path.join(mcpGatewayDirectory(f.codexHome), "goals"));
            assert.partialDeepStrictEqual(reopenedStore.get(unrelated).goal?.observedChecks, [{ stale: true }]);
            assert.partialDeepStrictEqual(reopenedStore.get(independent).goal?.observedChecks, [{ stale: false }]);
            const latestCheck = () => reopenedStore.get(parent).goal!.observedChecks.at(-1)!.id;
            const completion = (observation: string) => {
                const { rawCommand: _rawCommand, ...update } = chatgptGoalUpdateToolInputSchema.parse({
                    expectedRevision: 1,
                    idempotencyKey: "after-shared-write",
                    status: "completion_requested",
                    evidence: ["Ran the canonical test command"],
                    completionReport: {
                        summary: "The suite passes",
                        criteria: [
                            {
                                criterion: "The suite passes",
                                status: "met",
                                evidence: "The validator's test run passed",
                                observations: [observation]
                            }
                        ]
                    }
                });
                return reopenedStore.update(parent, update, { hasActiveWork: false });
            };
            // The shared write made the validator's pass stale: it cannot back the criterion.
            assert.throws(() => completion(latestCheck()), /which is stale/u);
            await verify("root-validator", f.projectA, coordinator);
            assert.partialDeepStrictEqual(completion(latestCheck()), { goalStatus: "completed" });
        } finally {
            await Promise.allSettled([validator.close(), worker.close(), pool.close()]);
        }
    } finally {
        journal.close();
    }
});

function admittedUnder(goalId: string | null) {
    return {
        operationId: randomUUID(),
        operationIndex: 0,
        admittedAt: new Date().toISOString(),
        conversation: null,
        goal: goalId ? { id: goalId, revision: 1 } : null
    };
}

const GOAL_EVIDENCE_BACKEND = String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const commandTasks = new Map();
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result })+"\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const req = JSON.parse(line);
  if (req.method === "initialize") send(req.id, {
    protocolVersion: req.params.protocolVersion,
    serverInfo: { name: "task-list-fixture", version: "1" },
    capabilities: {
      tools: {},
      ...(process.argv[1] === "commands" && { tasks: { requests: { tools: { call: {} } } } })
    }
  });
  const tools = {
    commands: ["test", "build"], filesystem: ["write_file"], xacpx: ["task_list", "task_get"]
  }[process.argv[1]];
  if (req.method === "tools/list") send(req.id, {
    tools: tools.map(name => ({ name, inputSchema: { type: "object" } }))
  });
  if (req.method === "tools/call" && tools.includes(req.params.name)) {
    if (req.params.name === "write_file") {
      fs.writeFileSync(req.params.arguments.path, req.params.arguments.content);
      const isError = req.params.arguments.content === "report failure after writing";
      send(req.id, { isError, content: [{ type: "text", text: isError ? "Partial write" : "Written" }] });
      return;
    }
    const resultPath = {
      test: "command-result.json",
      build: "command-result.json",
      task_list: "task-results.json",
      task_get: "validator-result.json"
    }[req.params.name];
    const result = { content: [], structuredContent: JSON.parse(fs.readFileSync(resultPath, "utf8")) };
    if (req.params.task) {
      const taskId = "command-" + String(commandTasks.size + 1);
      // The child and gateway can disagree about wall-clock time. A native
      // receipt must not erase a check admitted by the gateway.
      const now = new Date(Date.now() + (fs.existsSync("future-task-clock") ? 1000 : 0)).toISOString();
      const task = { taskId, status: "working", createdAt: now, lastUpdatedAt: now, ttl: 30000 };
      commandTasks.set(taskId, { task, result });
      send(req.id, { task });
      return;
    }
    send(req.id, result);
  }
  if (req.method === "tasks/get") {
    const { task, result } = commandTasks.get(req.params.taskId);
    const status = result.structuredContent.status === "succeeded" ? "completed" : "failed";
    send(req.id, { ...task, status });
  }
  if (req.method === "tasks/result") {
    if (fs.existsSync("withhold-native-result")) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "Result unavailable" }
      })+"\n");
    } else {
      send(req.id, commandTasks.get(req.params.taskId)?.result);
    }
  }
});
`;

const BACKEND = String.raw`
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");
readline.createInterface({input:process.stdin}).on("line", line => {
  const req = JSON.parse(line);
  if (req.method === "initialize") send(req.id,{protocolVersion:req.params.protocolVersion,serverInfo:{name:"fixture",version:"1"},capabilities:{tools:{}}});
  if (req.method === "tools/list") send(req.id,{tools:[{name:"read_text_file",inputSchema:{type:"object",properties:{path:{type:"string"}},required:["path"]}},{name:"list_allowed_directories",inputSchema:{type:"object"}}]});
  if (req.method === "tools/call") {
    const target = req.params.arguments?.path;
    let text = process.cwd();
    let isError = false;
    if (req.params.name === "read_text_file") {
      const relative = path.relative(process.cwd(),target);
      if (relative === ".." || relative.startsWith(".."+path.sep) || path.isAbsolute(relative)) {
        isError = true; text = "outside workspace";
      } else { text = fs.readFileSync(target,"utf8"); }
    }
    send(req.id,{isError,content:[{type:"text",text}]});
  }
});
`;

test("real SDK clients use unbound workspace tools and two isolated lazily provisioned backend scopes", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-self-service-pool-"));
    const f = fixture(root.path);
    writeFileSync(path.join(f.projectA, "marker.txt"), "alpha");
    writeFileSync(path.join(f.projectB, "marker.txt"), "beta");
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.workspace": {
                    kind: "workspace-control",
                    server: "workspace",
                    role: ROLE,
                    tools: [...WORKSPACE_CONTROL_TOOLS]
                },
                "orchestrator.workspace-goals": {
                    kind: "workspace-goals",
                    server: "workspace-goals",
                    role: ROLE,
                    tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                },
                "orchestrator.filesystem": {
                    kind: "external-admitted",
                    server: "filesystem",
                    role: ROLE,
                    tools: ["read_text_file", "list_allowed_directories"]
                }
            }
        },
        {
            gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome },
            admission: createGatewayAdmission({
                repositoryRoot: f.projectA,
                home: f.home,
                codexHome: f.codexHome,
                node: process.execPath,
                catalogueWorkspace: f.projectA,
                runtimeSource: path.resolve(import.meta.dirname, "../src"),
                backend: () => ({ command: process.execPath, args: ["-e", BACKEND] })
            })
        }
    );
    const clients: Client[] = [];
    async function connect(route: string) {
        const client = new Client({ name: "workspace-test", version: "1.0.0" });
        clients.push(client);
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.${route}`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        return client;
    }
    const meta = (conversation: string) => ({ "openai/session": conversation });
    const content = (value: unknown) => JSON.stringify(value);
    const goalPayload = (value: unknown): Record<string, unknown> => {
        const envelope = JSON.parse(content(value)) as {
            content?: Array<{ type: string; text?: string }>;
        };
        const text = envelope.content?.find((item) => item.type === "text")?.text;
        assert.ok(text);
        return JSON.parse(text) as Record<string, unknown>;
    };
    try {
        const workspace = await connect("workspace");
        const goalOperations = await connect("workspace-goals");
        const files = await connect("filesystem");
        const rawA = "conversation-alpha";
        const rawB = "conversation-beta";
        const unboundStatus = {
            status: "unbound",
            goal: null,
            continuationTransport: "unqualified",
            userConfirmedContinuation: "configured"
        };
        const goalToolNames = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
        const callWorkspace = (name: string, arguments_: Record<string, unknown>, conversation: string) =>
            (goalToolNames.has(name) ? goalOperations : workspace).callTool({
                name,
                arguments: arguments_,
                _meta: meta(conversation)
            });
        assert.deepEqual(
            (await workspace.listTools()).tools.map((tool) => tool.name).sort(compareStrings),
            [...WORKSPACE_CONTROL_TOOLS].sort(compareStrings)
        );
        const getWorkspaceTool = await workspace.callTool({
            name: "get_workspace",
            arguments: {},
            _meta: meta(rawA)
        });
        assert.match(content(getWorkspaceTool), /unbound/u);
        const listWorkspacesTool = await workspace.callTool({
            name: "list_workspaces",
            arguments: {},
            _meta: meta(rawA)
        });
        assert.match(content(listWorkspacesTool), /RacingGame/u);
        await assert.rejects(
            () =>
                files.callTool({
                    name: "list_allowed_directories",
                    arguments: {},
                    _meta: meta(rawA)
                }),
            /not authorized/u
        );
        assert.deepEqual(workspace.getServerCapabilities()?.resources, {});
        assert.equal(files.getServerCapabilities()?.resources, undefined);
        const { tools: workspaceTools } = await workspace.listTools();
        const descriptor = workspaceTools.find((tool) => tool.name === GOAL_UI_TOOL);
        const probeBridge = workspaceTools.find((tool) => tool.name === GOAL_UI_CLAIM_TOOL);
        assert.partialDeepStrictEqual(probeBridge?.inputSchema, {
            properties: {
                permit: { format: "uuid" },
                widgetResourceUri: { const: GOAL_UI_URI },
                settlementToken: { format: "uuid" },
                outcome: { type: "string" }
            },
            oneOf: [
                { required: ["permit", "widgetResourceUri"], additionalProperties: false },
                { required: ["settlementToken", "outcome"], additionalProperties: false }
            ]
        });
        const continuationBridge = workspaceTools.find((tool) => tool.name === GOAL_CONTINUE_BRIDGE_TOOL);
        assert.partialDeepStrictEqual(continuationBridge?.inputSchema, {
            required: ["action", "dispatchId"],
            properties: {
                action: { enum: ["claim", "settle"] },
                dispatchId: { format: "uuid" },
                permit: { format: "uuid" },
                expectedRevision: { type: "integer" },
                settlementToken: { format: "uuid" },
                outcome: { type: "string" }
            },
            oneOf: [
                { required: ["action", "dispatchId", "permit", "expectedRevision"], additionalProperties: false },
                { required: ["action", "dispatchId", "settlementToken", "outcome"], additionalProperties: false }
            ]
        });
        assert.deepEqual(descriptor?._meta?.ui, { resourceUri: GOAL_UI_URI });
        const statusDescriptor = workspaceTools.find((tool) => tool.name === GOAL_UI_STATUS_TOOL);
        assert.deepEqual(statusDescriptor?._meta?.ui, { visibility: ["model"] });
        assert.equal(statusDescriptor?.annotations?.readOnlyHint, true);
        assert.ok(statusDescriptor?.outputSchema);
        assert.deepEqual(
            (await workspace.listResources()).resources.map((resource) => resource.uri),
            [GOAL_UI_URI]
        );
        assert.deepEqual((await workspace.listResourceTemplates()).resourceTemplates, []);
        const resource = await workspace.readResource({ uri: GOAL_UI_URI });
        assert.equal(resource.contents.length, 1);
        const [uiContent] = resource.contents;
        assert.ok(uiContent && "text" in uiContent);
        assert.equal(uiContent.mimeType, GOAL_UI_MIME);
        assert.equal(uiContent.text, GOAL_UI_HTML);
        await assert.rejects(() => workspace.readResource({ uri: "file:///etc/passwd" }));
        await assert.rejects(() => workspace.readResource({ uri: GOAL_UI_URI + "?other=1" }));
        await assert.rejects(() => files.readResource({ uri: GOAL_UI_URI }));
        const unboundProbe = await callWorkspace(GOAL_UI_TOOL, {}, rawA);
        assert.deepEqual(unboundProbe.structuredContent, { probeReady: true });

        // A fresh conversation can qualify transport without selecting a project.
        const diagnosticConversation = "conversation-diagnostic";
        const standalone = await callWorkspace(GOAL_UI_TOOL, { mode: "automatic" }, diagnosticConversation);
        assert.equal(standalone.isError ?? false, false);
        const standaloneContent = standalone.structuredContent;
        assert.ok(isRecord(standaloneContent));
        const standalonePermit = standaloneContent.probePermit;
        assert.ok(typeof standalonePermit === "string");
        const probeClaim = { permit: standalonePermit, widgetResourceUri: GOAL_UI_URI };
        const beforeClaim = await callWorkspace(GOAL_UI_STATUS_TOOL, {}, diagnosticConversation);
        assert.ok(isRecord(beforeClaim.structuredContent));
        assert.equal(beforeClaim.structuredContent.status, "issued");
        assert.equal(beforeClaim.structuredContent.hostDelivery, "not_observed");
        assert.deepEqual((await callWorkspace(GOAL_UI_STATUS_TOOL, {}, rawA)).structuredContent, {
            status: "not_observed",
            hostDelivery: "not_observed",
            widgetBridgeOutcome: "not_observed"
        });
        assert.equal((await workspace.callTool({ name: GOAL_UI_STATUS_TOOL, arguments: {} })).isError, true);
        assert.equal((await callWorkspace(GOAL_UI_CLAIM_TOOL, probeClaim, rawA)).isError, true);
        const standaloneClaim = await callWorkspace(GOAL_UI_CLAIM_TOOL, probeClaim, diagnosticConversation);
        assert.ok(isRecord(standaloneClaim.structuredContent) && standaloneClaim.structuredContent.probeAuthorized === true);
        assert.equal(typeof standaloneClaim.structuredContent.settlementToken, "string");
        const afterClaim = await callWorkspace(GOAL_UI_STATUS_TOOL, {}, diagnosticConversation);
        assert.ok(isRecord(afterClaim.structuredContent));
        assert.equal(afterClaim.structuredContent.status, "claimed");
        assert.equal(afterClaim.structuredContent.hostDelivery, "not_observed");
        assert.equal(JSON.stringify(afterClaim).includes(standalonePermit), false);
        assert.equal((await callWorkspace(GOAL_UI_CLAIM_TOOL, probeClaim, diagnosticConversation)).isError, true);
        assert.match(content(await callWorkspace("get_workspace", {}, diagnosticConversation)), /unbound/u);
        assert.deepEqual(goalPayload(await callWorkspace("get_goal", {}, diagnosticConversation)), unboundStatus);
        const missingIdentity = await goalOperations.callTool({ name: "get_goal", arguments: {} });
        assert.equal(missingIdentity.isError, true);
        assert.match(content(missingIdentity), /platform conversation identity is required/u);
        await assert.rejects(
            () =>
                files.callTool({
                    name: "read_text_file",
                    arguments: { path: "marker.txt" },
                    _meta: meta(diagnosticConversation)
                }),
            /not authorized/u
        );
        const invalidGoal = {
            title: "Invalid command",
            workspace: "AutoDev",
            expectedRevision: 0,
            idempotencyKey: "invalid-activation-command"
        };
        for (const rawCommand of [
            undefined,
            "  /goal Fix the scoped API",
            "> /goal Fix the scoped API",
            "`/goal Fix the scoped API`",
            "/goals Fix the scoped API",
            "/goal pause",
            "[AutoDev goal continuation] /goal Fix the scoped API"
        ]) {
            const result = await callWorkspace(
                "set_goal",
                {
                    ...invalidGoal,
                    ...(rawCommand !== undefined && { rawCommand })
                },
                rawA
            );
            assert.equal(result.isError, true);
        }
        const staleStart = await callWorkspace(
            "set_goal",
            {
                ...invalidGoal,
                expectedRevision: 1,
                idempotencyKey: "stale-unbound-registration",
                allowUserConfirmedFallback: true,
                rawCommand: "/goal Register after confirming the revision"
            },
            rawA
        );
        assert.equal(staleStart.isError, true);
        assert.match(content(staleStart), /Goal revision changed; expected 0/u);
        assert.deepEqual(readExternalWorkspaceState(f.codexHome).bindings, []);

        const ambiguousStart = await callWorkspace(
            "set_goal",
            {
                expectedRevision: 0,
                idempotencyKey: "ambiguous-activation-command",
                title: "Confirm the workspace",
                allowUserConfirmedFallback: true,
                rawCommand: "/goal Confirm the workspace"
            },
            rawA
        );
        assert.equal(ambiguousStart.isError, true);
        assert.match(content(ambiguousStart), /Multiple eligible workspaces/u);
        assert.deepEqual(goalPayload(await callWorkspace("get_goal", {}, rawA)), unboundStatus);
        assert.deepEqual(readExternalWorkspaceState(f.codexHome).bindings, []);
        const setWorkspaceTool = await workspace.callTool({
            name: "set_workspace",
            arguments: { workspace: "AutoDev" },
            _meta: meta(rawA)
        });
        assert.match(content(setWorkspaceTool), /assigned/u);
        const probe = await callWorkspace(GOAL_UI_TOOL, {}, rawA);
        assert.equal(probe.isError ?? false, false);
        assert.deepEqual(probe.structuredContent, { probeReady: true });
        assert.equal((await workspace.callTool({ name: GOAL_UI_TOOL, arguments: {} })).isError, true);
        const automaticProbe = await callWorkspace(GOAL_UI_TOOL, { mode: "automatic" }, rawA);
        assert.equal(automaticProbe.isError ?? false, false);
        // The SDK types a tool result's structured content as an object with no
        // known keys, so the permit is read through the key the tool publishes.
        const automaticContent = automaticProbe.structuredContent;
        const permit = isRecord(automaticContent) ? automaticContent.probePermit : undefined;
        assert.equal(typeof permit, "string");
        assert.equal(
            (
                await workspace.callTool({
                    name: GOAL_UI_CLAIM_TOOL,
                    arguments: { permit, widgetResourceUri: GOAL_UI_URI }
                })
            ).isError,
            true
        );
        const initialGoal = await callWorkspace("get_goal", {}, rawA);
        assert.deepEqual(goalPayload(initialGoal), {
            status: "empty",
            revision: 0,
            goal: null,
            continuationTransport: "unqualified",
            userConfirmedContinuation: "configured"
        });
        const objective =
            "Fix the scoped API while preserving workspace isolation\n\n" +
            "- Preserve authenticated workspace and conversation isolation.\n".repeat(100).trimEnd();
        const setGoal = {
            expectedRevision: 0,
            idempotencyKey: "set-goal-key-000001",
            title: "Fix the scoped API",
            allowUserConfirmedFallback: true,
            rawCommand: `/goal ${objective}`,
            progressPercent: 15,
            evidence: ["Authenticated workspace assigned"],
            workspace: "AutoDev"
        };
        for (const nomination of ["RacingGame", f.projectB]) {
            const wrongWorkspace = await callWorkspace("set_goal", { ...setGoal, workspace: nomination }, rawA);
            assert.equal(wrongWorkspace.isError, true);
            assert.match(content(wrongWorkspace), /already bound to another workspace/u);
        }
        assert.deepEqual(goalPayload(await callWorkspace("get_goal", {}, rawA)), goalPayload(initialGoal));
        assert.match(content(await callWorkspace("get_workspace", {}, rawA)), /AutoDev/u);
        const firstSet = await callWorkspace("set_goal", setGoal, rawA);
        const retriedSet = await callWorkspace("set_goal", setGoal, rawA);
        assert.equal(firstSet.isError ?? false, false);
        assert.equal(content(retriedSet), content(firstSet));
        const started = goalPayload(await callWorkspace("get_goal", {}, rawA));
        assert.partialDeepStrictEqual(started, {
            goal: { objective }
        });
        assert.equal(goalPayload(firstSet).revision, 1);
        assert.equal((await callWorkspace(GOAL_UI_CLAIM_TOOL, { permit, widgetResourceUri: GOAL_UI_URI }, rawA)).isError, true);
        assert.equal((await callWorkspace(GOAL_UI_TOOL, { mode: "automatic" }, rawA)).isError, true);
        const updateGoal = {
            expectedRevision: 1,
            idempotencyKey: "update-goal-key-0001",
            title: "API review",
            status: "blocked",
            stopCode: "human_input_or_approval_required",
            blockerEvidence: {
                kind: "human_approval",
                attemptedRecovery: "Reviewed the change and requested approval",
                requiredAction: "Operator must approve the API change"
            },
            progressPercent: 45,
            progressSummary: "Waiting on review",
            evidence: ["Review requested"],
            continuationRequest: "requested"
        };
        const firstUpdate = await callWorkspace("update_goal", updateGoal, rawA);
        assert.equal(goalPayload(firstUpdate).revision, 2);
        const retriedUpdate = await callWorkspace("update_goal", updateGoal, rawA);
        assert.equal(content(retriedUpdate), content(firstUpdate));
        const updatedGoal = await goalOperations.callTool({
            name: "get_goal",
            arguments: {},
            _meta: meta(rawA)
        });
        const updatedPayload = goalPayload(updatedGoal);
        assert.equal(updatedPayload.status, "set");
        const updatedFields = updatedPayload.goal as Record<string, unknown>;
        assert.equal(updatedFields.status, "blocked");
        assert.equal(updatedFields.title, "API review");
        assert.equal(updatedFields.objective, objective);
        assert.equal(updatedFields.continuationRequest, "not_requested");
        assert.deepEqual(updatedFields.evidence, ["Review requested"]);
        const staleGoalUpdate = await callWorkspace(
            "update_goal",
            {
                ...updateGoal,
                idempotencyKey: "stale-goal-key-0001",
                expectedRevision: 1
            },
            rawA
        );
        assert.equal(staleGoalUpdate.isError, true);
        const [alpha, beta] = await Promise.all([
            files.callTool({
                name: "read_text_file",
                arguments: { path: path.join(f.projectA, "marker.txt") },
                _meta: meta(rawA)
            }),
            files.callTool({
                name: "read_text_file",
                arguments: { path: path.join(f.projectB, "marker.txt") },
                _meta: meta(rawB)
            })
        ]);
        assert.match(content(alpha), /alpha/u);
        assert.match(content(beta), /beta/u);
        const getWorkspaceToolForBeta = await workspace.callTool({
            name: "get_workspace",
            arguments: {},
            _meta: meta(rawB)
        });
        assert.match(content(getWorkspaceToolForBeta), /RacingGame/u);
        const otherScopeGoal = await callWorkspace("get_goal", {}, rawB);
        assert.deepEqual(goalPayload(otherScopeGoal), {
            status: "empty",
            revision: 0,
            goal: null,
            continuationTransport: "unqualified",
            userConfirmedContinuation: "configured"
        });
        // An existing goal must not disappear into an abandoned binding.
        const refusedGoalSwitch = await callWorkspace(
            "change_workspace",
            {
                workspace: "RacingGame"
            },
            rawA
        );
        assert.equal(refusedGoalSwitch.isError, true);
        assert.match(content(refusedGoalSwitch), /Clear the current goal before changing workspace/u);
        assert.equal(goalPayload(await callWorkspace("get_goal", {}, rawA)).revision, 2);
        const sameWorkspace = await callWorkspace(
            "change_workspace",
            {
                workspace: f.projectA
            },
            rawA
        );
        assert.equal(sameWorkspace.isError ?? false, false);
        assert.equal(goalPayload(await callWorkspace("get_goal", {}, rawA)).revision, 2);

        const clearGoal = {
            expectedRevision: 2,
            idempotencyKey: "clear-goal-key-000001",
            rawCommand: "/goal clear"
        };
        const firstClear = await callWorkspace("clear_goal", clearGoal, rawA);
        assert.equal(goalPayload(firstClear).revision, 3);
        const retriedClear = await callWorkspace("clear_goal", clearGoal, rawA);
        assert.equal(content(retriedClear), content(firstClear));
        const clearedGoal = await callWorkspace("get_goal", {}, rawA);
        assert.deepEqual(goalPayload(clearedGoal), {
            status: "empty",
            revision: 3,
            goal: null,
            continuationTransport: "unqualified",
            userConfirmedContinuation: "configured"
        });
        const cross = await files.callTool({
            name: "read_text_file",
            arguments: { path: path.join(f.projectB, "marker.txt") },
            _meta: meta(rawA)
        });
        assert.equal(cross.isError, true);
        const denied = await workspace.callTool({
            name: "set_workspace",
            arguments: { workspace: "RacingGame" },
            _meta: meta(rawA)
        });
        assert.equal(denied.isError, true);
        const switched = await workspace.callTool({
            name: "change_workspace",
            arguments: { workspace: "RacingGame" },
            _meta: meta(rawA)
        });
        assert.equal(switched.isError ?? false, false);
        const markerPath = path.join(f.projectB, "marker.txt");
        const readMarkerTool = await files.callTool({
            name: "read_text_file",
            arguments: { path: markerPath },
            _meta: meta(rawA)
        });
        assert.match(content(readMarkerTool), /beta/u);

        const privateObjective = "Preserve the revoked conversation's private goal";
        const pending = await callWorkspace(
            "set_goal",
            {
                expectedRevision: 0,
                idempotencyKey: "revoked-binding-private-goal",
                title: privateObjective,
                allowUserConfirmedFallback: true,
                rawCommand: "/goal " + privateObjective
            },
            rawB
        );
        assert.notEqual(pending.isError, true);
        const conversationKey = createHash("sha256").update(rawB).digest("hex").slice(0, 24);
        const revoked = revokeExternalWorkspace({ codexHome: f.codexHome, conversationKey, role: ROLE });
        assert.equal(revoked.revoked, true);
        assert.deepEqual(goalPayload(await callWorkspace("get_goal", {}, rawB)), unboundStatus);
        const records = createChatgptGoalStore(path.join(mcpGatewayDirectory(f.codexHome), "goals")).listOperatorGoals(
            readExternalWorkspaceState(f.codexHome).bindings
        );
        assert.partialDeepStrictEqual(records, [{ orphaned: true, goal: { title: privateObjective } }]);
    } finally {
        await Promise.allSettled(clients.map((client) => client.close()));
        await pool.close();
    }
});

test("a delegated role binding authorizes exactly the workspace its delegation names", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-delegated-roles-"));
    const f = fixture(root.path);
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    const explorerTools = ["list_workspaces", "get_workspace", "bind_role"] as const;
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            surface: {
                primaryRole: ROLE,
                servers: {
                    workspace: { [ROLE]: "orchestrator.workspace", explorer: "explorer.workspace" }
                }
            },
            servers: {
                "orchestrator.workspace": { kind: "workspace-control", server: "workspace", role: ROLE, tools: [...WORKSPACE_CONTROL_TOOLS] },
                "explorer.workspace": { kind: "workspace-control", server: "workspace", role: "explorer", tools: [...explorerTools] }
            }
        },
        { gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome }, admission }
    );
    const workspaceClient = new Client({ name: "delegated-workspace", version: "1.0.0" });
    try {
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/chatgpt.workspace`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await workspaceClient.connect(transport);
        const call = (conversation: string, name: string, arguments_: Record<string, unknown>) =>
            workspaceClient.callTool({
                name,
                arguments: arguments_,
                _meta: { "openai/session": conversation }
            });
        const text = (result: Awaited<ReturnType<typeof call>>) =>
            (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

        const roles = createChatgptConversationRoleStore(f.codexHome);
        const delegation = {
            workerSession: "worker-session",
            coordinatorSession: "coordinator-session",
            workspace: f.projectB
        };
        const issued = roles.issueChallenge("explorer", delegation);
        // The browser service stamps the challenge with the execution it admitted.
        assert.equal(roles.stampExecution(issued.id, "8f1f4d0c-9a6b-4d2e-8f3a-1b2c3d4e5f60"), true);
        const bound = await call("delegated-conversation", "bind_role", { challenge: issued.challenge });
        assert.notEqual(bound.isError, true, text(bound));
        assert.equal(roles.bindingOf(issued.id)?.delegation?.workspace, f.projectB);
        // The delegated workspace is authorized without the worker selecting one.
        const workspace = await call("delegated-conversation", "get_workspace", {});
        assert.notEqual(workspace.isError, true, text(workspace));
        assert.match(text(workspace), /RacingGame/u);

        // A delegation that names a workspace the standing policy refuses
        // leaves no binding behind: it authorizes nothing.
        const refused = roles.issueChallenge("explorer", { ...delegation, workspace: f.outside });
        assert.equal(roles.stampExecution(refused.id, "3a2b1c0d-9e8f-4a7b-8c9d-0e1f2a3b4c5d"), true);
        const refusedBound = await call("refused-conversation", "bind_role", { challenge: refused.challenge });
        assert.equal(refusedBound.isError, true);
        assert.equal(roles.bindingOf(refused.id), null, "a revoked binding authorizes nothing");

        // A delegated conversation cannot move its own tools to another project.
        const primary = roles.issueChallenge(ROLE, delegation);
        assert.equal(roles.stampExecution(primary.id, "c4d5e6f7-8a9b-4c0d-9e1f-2a3b4c5d6e7f"), true);
        const primaryBound = await call("delegated-primary-conversation", "bind_role", { challenge: primary.challenge });
        assert.notEqual(primaryBound.isError, true, text(primaryBound));
        const drift = await call("delegated-primary-conversation", "set_workspace", { workspace: "AutoDev" });
        assert.equal(drift.isError, true);
        assert.match(text(drift), /delegated workspace/u);
    } finally {
        await Promise.allSettled([workspaceClient.close(), pool.close()]);
    }
});

test("the ChatGPT gateway exposes workspace and goal operations on their role-scoped MCP routes", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-conversation-roles-"));
    const f = fixture(root.path);
    const admission = createGatewayAdmission({
        repositoryRoot: f.projectA,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.projectA,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    const explorerTools = ["list_workspaces", "get_workspace", "bind_role"] as const;
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            surface: {
                primaryRole: ROLE,
                servers: {
                    workspace: { [ROLE]: "orchestrator.workspace", explorer: "explorer.workspace" },
                    "workspace-goals": { [ROLE]: "orchestrator.workspace-goals" }
                }
            },
            servers: {
                "orchestrator.workspace": { kind: "workspace-control", server: "workspace", role: ROLE, tools: [...WORKSPACE_CONTROL_TOOLS] },
                "explorer.workspace": { kind: "workspace-control", server: "workspace", role: "explorer", tools: [...explorerTools] },
                "orchestrator.workspace-goals": {
                    kind: "workspace-goals",
                    server: "workspace-goals",
                    role: ROLE,
                    tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                }
            }
        },
        { gatewayEnv: { HOME: f.home, CODEX_HOME: f.codexHome }, admission }
    );
    const workspaceClient = new Client({ name: "conversation-role-workspace", version: "1.0.0" });
    const goalClient = new Client({ name: "conversation-role-goals", version: "1.0.0" });
    const goalToolNames = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
    try {
        const workspaceTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/chatgpt.workspace`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        const goalTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/chatgpt.workspace-goals`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        });
        await Promise.all([workspaceClient.connect(workspaceTransport), goalClient.connect(goalTransport)]);
        const [workspaceTools, goalTools] = await Promise.all([workspaceClient.listTools(), goalClient.listTools()]);
        assert.ok(workspaceTools.tools.some((tool) => tool.name === "set_workspace"));
        assert.ok(goalTools.tools.some((tool) => tool.name === "set_goal"));
        assert.ok(workspaceTools.tools.some((tool) => tool.name === "bind_role"));
        const call = (conversation: string, name: string, arguments_: Record<string, unknown>) =>
            (goalToolNames.has(name) ? goalClient : workspaceClient).callTool({
                name,
                arguments: arguments_,
                _meta: { "openai/session": conversation }
            });
        const text = (result: Awaited<ReturnType<typeof call>>) =>
            (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");

        // A role turn's conversation presents its single-use challenge.
        const roles = createChatgptConversationRoleStore(f.codexHome);
        const { id, challenge } = roles.issueChallenge("explorer");
        const bound = await call("role-turn-conversation", "bind_role", { challenge });
        assert.notEqual(bound.isError, true, text(bound));
        assert.match(text(bound), /"role":"explorer"/u);
        assert.notEqual(roles.presentedBy(id), null);
        // A challenge binds once.
        const replayed = await call("another-conversation", "bind_role", { challenge });
        assert.equal(replayed.isError, true);

        // The bound conversation runs as the explorer: a tool outside its role is
        // refused before any backend sees it, and its own tools answer.
        await assert.rejects(
            call("role-turn-conversation", "set_workspace", { workspace: "AutoDev" }),
            /workspace__set_workspace is not available to the explorer role/u
        );
        const listedByExplorer = await call("role-turn-conversation", "list_workspaces", {});
        assert.notEqual(listedByExplorer.isError, true, text(listedByExplorer));
        await assert.rejects(
            call("role-turn-conversation", "set_goal", {
                title: "Explorer cannot register a goal",
                rawCommand: "/goal Explorer cannot register a goal",
                expectedRevision: 0,
                idempotencyKey: "explorer-goal-denied"
            }),
            /workspace-goals__set_goal is not available to the explorer role/u
        );

        // Each conversation is told what its own role holds, not what the app lists.
        const access = async (conversation: string) =>
            (JSON.parse(text(await call(conversation, "get_workspace", {}))) as { readonly access: RoleAccess }).access;
        assert.deepEqual(await access("role-turn-conversation"), describeRoleAccess("explorer"));
        assert.deepEqual(await access("operator-conversation"), describeRoleAccess(ROLE));

        // A conversation with no binding is the operator's own: the primary role.
        const assigned = await call("operator-conversation", "set_workspace", { workspace: "AutoDev" });
        assert.notEqual(assigned.isError, true, text(assigned));
        const goal = await call("operator-conversation", "set_goal", {
            title: "Operator registers a goal",
            rawCommand: "/goal Operator registers a goal",
            expectedRevision: 0,
            idempotencyKey: "operator-goal-allowed",
            allowUserConfirmedFallback: true
        });
        assert.notEqual(goal.isError, true, text(goal));
    } finally {
        await Promise.allSettled([workspaceClient.close(), goalClient.close(), pool.close()]);
    }
});
