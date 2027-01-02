import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTROL_API_OPERATIONS_PATH } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createBrowserEnrollmentStore } from "../src/mcp/chatgpt-browser-enrollments.ts";
import { type ChatgptBrowserTabDriver, createBrowserTurnHistoryStore } from "../src/mcp/chatgpt-browser-turns.ts";
import {
    createChatgptConversationAliasStore,
    diagnosticsVerificationPrompt,
    resolveChatgptConversationAlias,
    syncVerifiedEnrollmentsToAliases,
    verifyChatgptConversation
} from "../src/mcp/chatgpt-conversation-aliases.ts";
import { createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { readExternalWorkspaceState } from "../src/mcp/external-workspace-state.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import type { WorkspaceControl } from "../src/mcp/workspace-control.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import type { WorkspaceGoalOperationsContext } from "../src/operations/workspace-goals.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { chatgptConversationDigest } from "../src/shared/native-session-observation.ts";
import { installControlApiCredential, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";
import { callIncurMcpTool } from "./support/incur-mcp-client.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function createChatgptDiagnosticsCli(
    codexHome: string,
    options: {
        readonly chatgptBrowserTabDriver?: () => ChatgptBrowserTabDriver;
        readonly workspaceGoals?: WorkspaceGoalOperationsContext;
    } = {}
): ReturnType<typeof createAutoDevelopmentCli> {
    return createAutoDevelopmentCli({
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-chatgpt-diagnostics-test",
            CODEX_HOME: codexHome
        },
        operatorActor: "test-operator",
        fullDiagnosticsAccess: true,
        ...options
    });
}

async function runIncurOperation(
    codexHome: string,
    arguments_: string[],
    options: { readonly chatgptBrowserTabDriver?: () => ChatgptBrowserTabDriver } = {}
): Promise<{ readonly status: number; readonly output: string }> {
    const chunks: string[] = [];
    let status = 0;
    const cli = createChatgptDiagnosticsCli(codexHome, options);
    await cli.serve(arguments_, {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { status, output: chunks.join("") };
}
function cliValue(output: string): unknown {
    const envelope = JSON.parse(output) as { readonly data?: unknown };
    return envelope.data ?? envelope;
}

function cliResult(output: string): Record<string, unknown> {
    const result = cliValue(output);
    assert.ok(typeof result === "object" && result !== null && !Array.isArray(result));
    return result as Record<string, unknown>;
}

function uuidForIndex(index: number): string {
    const tail = index.toString(16).padStart(12, "0");
    return `6b16ca76-a258-43ea-8f02-${tail}`;
}

function createVerificationDriver(expectedUuid: string, sent: string[], onUnbind: () => void): ChatgptBrowserTabDriver {
    const driver: ChatgptBrowserTabDriver = {
        async rebindConversation(session, uuid) {
            assert.equal(uuid, expectedUuid);
            const state = await driver.observe({
                openCliSession: session,
                contextId: "test-profile",
                pageId: "cdp-page-303"
            });
            assert.ok("conversationId" in state);
            return { url: `https://chatgpt.com/c/${expectedUuid}`, pageId: "cdp-page-303", contextId: "test-profile", state };
        },
        async observe() {
            return {
                host: "chatgpt.com",
                conversationId: expectedUuid,
                unitCount: 2,
                userUnitCount: 1,
                assistantUnitCount: 1,
                lastRole: "assistant",
                lastAssistantFinal: true,
                lastUserPromptId: "msg-1",
                composerReady: true,
                composerHasDraft: false,
                generating: false,
                journal: {
                    instanceId: uuidForIndex(999),
                    installedAt: Date.now() - 20_000,
                    generating: false,
                    generationStartedAt: Date.now() - 15_000,
                    generationEndedAt: Date.now() - 10_000,
                    generations: 1,
                    lastMutationAt: Date.now() - 10_000,
                    stopActivatedAt: null,
                    humanSubmitAt: null,
                    humanInputAt: null,
                    automatedInput: false
                },
                observedAt: Date.now()
            };
        },
        async send(_target, text) {
            sent.push(text);
            return true;
        },
        async unbind() {
            onUnbind();
        }
    };
    return driver;
}

test("durable alias store retains more than 64 conversations independently of goal-tab enrollment eviction and revocation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-aliases-64plus-"));
    const codexHome = root.path;
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const goalsDirectory = path.join(gatewayDirectory, "goals");
    mkdirSync(goalsDirectory, { recursive: true, mode: 0o700 });

    const aliases = createChatgptConversationAliasStore(gatewayDirectory);
    const enrollments = createBrowserEnrollmentStore(goalsDirectory, {
        onVerified(entry) {
            aliases.recordVerified({ ...entry, provenance: "browser_enrollment" });
        }
    });

    const total = 75;
    const expected = new Map<string, string>();
    for (let index = 1; index <= total; index += 1) {
        const uuid = uuidForIndex(index);
        const identity = `openai-session-identity-${index}`;
        const key = chatgptConversationDigest(identity);
        expected.set(uuid, `native:chatgpt:${key}`);
        const { enrollment, challenge } = enrollments.begin({
            browserConversationId: uuid,
            openCliSession: `autodev-goal-${index.toString(16).padStart(12, "0")}`,
            contextId: null,
            pageId: `page-${index}`
        });
        assert.ok(enrollments.confirm(challenge, { conversationKey: key, role: "orchestrator", conversationIdentity: identity }));
        // Revoke each enrollment so browser-tabs.json evicts older revoked entries past 64.
        enrollments.revoke(enrollment.id, "Completed and closed.");
    }

    // browser-tabs.json is capped at 64 records, so the earliest enrollments are evicted from it.
    assert.equal(enrollments.list().length, 64);
    // Yet EVERY single one of the 75 conversations still resolves via the durable alias store!
    for (const [uuid, sessionId] of expected) {
        assert.deepEqual(resolveChatgptConversationAlias(codexHome, uuid), { status: "resolved", sessionId });
    }
});

test("syncVerifiedEnrollmentsToAliases safely backfills pre-existing verified enrollments idempotently", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-aliases-backfill-"));
    const codexHome = root.path;
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const goalsDirectory = path.join(gatewayDirectory, "goals");
    mkdirSync(goalsDirectory, { recursive: true, mode: 0o700 });

    // Create enrollments WITHOUT onVerified callback (simulating pre-upgrade state).
    const enrollments = createBrowserEnrollmentStore(goalsDirectory);
    const uuid = uuidForIndex(101);
    const identity = "legacy-verified-conversation";
    const key = chatgptConversationDigest(identity);
    const { enrollment, challenge } = enrollments.begin({
        browserConversationId: uuid,
        openCliSession: "autodev-goal-000000000101",
        contextId: null,
        pageId: "page-101"
    });
    const verified = enrollments.confirm(challenge, { conversationKey: key, role: "orchestrator", conversationIdentity: identity });
    assert.ok(verified);
    enrollments.revoke(enrollment.id, "Closed.");

    const migrated = syncVerifiedEnrollmentsToAliases(codexHome);
    assert.equal(migrated, 1);
    // Idempotent on second call.
    assert.equal(syncVerifiedEnrollmentsToAliases(codexHome), 0);

    const list = createChatgptConversationAliasStore(gatewayDirectory).list();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.browserConversationId, uuid);
    assert.equal(list[0]?.conversationKey, key);
    assert.equal(list[0]?.provenance, "browser_enrollment");
    assert.equal(list[0]?.verifiedAt, verified.verifiedAt);
});

test("diagnostics-only verification uses the canonical Incur workspace-goal operation without creating an enrollment or binding a workspace", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-verify-mcp-"));
    const codexHome = root.path;
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const goalsDirectory = path.join(gatewayDirectory, "goals");
    mkdirSync(goalsDirectory, { recursive: true, mode: 0o700 });

    const aliases = createChatgptConversationAliasStore(gatewayDirectory);
    const browserTabs = createBrowserEnrollmentStore(goalsDirectory);
    const goals = createChatgptGoalStore(goalsDirectory);
    const uuid = uuidForIndex(202);
    const identity = "ordinary-chat-no-goal";
    const key = chatgptConversationDigest(identity);
    const verification = aliases.beginVerification(uuid);

    const control: WorkspaceControl = {
        list: () => [],
        resolve: () => {
            throw new Error("no workspace");
        },
        get: () => null,
        goals,
        browserTabs,
        conversationAliases: aliases,
        select: () => {
            throw new Error("should not select workspace");
        }
    };
    const workspaceGoals: WorkspaceGoalOperationsContext = {
        role: "orchestrator",
        control,
        conversationKey: (metadata) => {
            const raw = (metadata as Record<string, unknown> | undefined)?.["openai/session"];
            return typeof raw === "string" ? chatgptConversationDigest(raw) : null;
        },
        conversationIdentity: (metadata) => {
            const raw = (metadata as Record<string, unknown> | undefined)?.["openai/session"];
            return typeof raw === "string" ? raw : null;
        }
    };
    const cli = createChatgptDiagnosticsCli(codexHome, { workspaceGoals });

    const result = await callIncurMcpTool(cli, "get_goal", { enrollmentChallenge: verification.challenge }, { "openai/session": identity });
    assert.notEqual(result.isError, true);
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.status, "unbound");
    assert.equal(structured.identityVerified, true);
    assert.equal(structured.continuationTransport, "unqualified");

    assert.deepEqual(resolveChatgptConversationAlias(codexHome, uuid), {
        status: "resolved",
        sessionId: `native:chatgpt:${key}`
    });
    assert.equal(browserTabs.list().length, 0);

    const replay = await callIncurMcpTool(cli, "get_goal", { enrollmentChallenge: verification.challenge }, { "openai/session": identity });
    assert.equal(replay.isError, true);
});
test("explicit diagnostics verification submits single-use prompt and immediately unbinds the selected tab", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-verify-focused-"));
    const aliases = createChatgptConversationAliasStore(root.path);
    const uuid = uuidForIndex(303);
    const sent: string[] = [];
    let unboundCount = 0;

    const driver = createVerificationDriver(uuid, sent, () => {
        unboundCount += 1;
    });

    const result = await verifyChatgptConversation({ aliases, driver, expectedUuid: uuid });
    assert.equal(result.submitted, true);
    assert.equal(result.browserConversationId, uuid);
    assert.equal(sent.length, 1);
    assert.match(sent[0] ?? "", /\[AutoDev session verification\]/u);
    assert.equal(unboundCount, 1);
});

test("a definite browser refusal retires only that unsent diagnostics challenge", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-alias-refused-"));
    const aliases = createChatgptConversationAliasStore(mcpGatewayDirectory(root.path));
    const uuid = uuidForIndex(703);
    const driver = createVerificationDriver(uuid, [], () => {});
    driver.send = async () => false;
    const result = await verifyChatgptConversation({ aliases, driver, expectedUuid: uuid });
    assert.equal(result.submitted, false);
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid), { status: "unresolved" });
});

test("a superseding diagnostics challenge fences the earlier browser send without retiring its successor", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-alias-superseded-"));
    const aliases = createChatgptConversationAliasStore(mcpGatewayDirectory(root.path));
    const uuid = uuidForIndex(704);
    const driver = createVerificationDriver(uuid, [], () => {});
    let replacement: ReturnType<typeof aliases.beginVerification> | undefined;
    driver.send = async (_target, _text, _uuid, isSubmissionCurrent) => {
        assert.equal(isSubmissionCurrent?.(), true);
        replacement = aliases.beginVerification(uuid);
        assert.equal(isSubmissionCurrent?.(), false);
        return false;
    };
    const result = await verifyChatgptConversation({ aliases, driver, expectedUuid: uuid });
    assert.equal(result.submitted, false);
    assert.ok(replacement);
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid), { status: "pending", expiresAt: replacement.expiresAt });
    assert.ok(aliases.confirmVerification(replacement.challenge, { conversationKey: chatgptConversationDigest("replacement"), role: null }));
});

test("an expired diagnostics challenge cannot activate the browser send control", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-alias-expired-send-"));
    const aliases = createChatgptConversationAliasStore(mcpGatewayDirectory(root.path));
    const uuid = uuidForIndex(706);
    const driver = createVerificationDriver(uuid, [], () => {});
    let now = Date.now();
    driver.send = async (_target, _text, _uuid, isSubmissionCurrent) => {
        assert.equal(isSubmissionCurrent?.(), true);
        now += 60 * 60 * 1000;
        assert.equal(isSubmissionCurrent?.(), false);
        return false;
    };
    const result = await verifyChatgptConversation({ aliases, driver, expectedUuid: uuid, now: () => now });
    assert.equal(result.submitted, false);
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid, now), { status: "unresolved" });
});

test("an uncertain browser submission preserves its challenge for a possible delayed receipt", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-alias-uncertain-"));
    const aliases = createChatgptConversationAliasStore(mcpGatewayDirectory(root.path));
    const uuid = uuidForIndex(705);
    const driver = createVerificationDriver(uuid, [], () => {});
    driver.send = async () => ({ kind: "observation_error", reason: "Delivery unknown." });
    const result = await verifyChatgptConversation({ aliases, driver, expectedUuid: uuid });
    assert.equal(result.submitted, false);
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid), { status: "pending", expiresAt: result.expiresAt });
    driver.send = async () => {
        throw new Error("Transport disconnected after activating send.");
    };
    await assert.rejects(verifyChatgptConversation({ aliases, driver, expectedUuid: uuid }), /Transport disconnected/);
    assert.equal(resolveChatgptConversationAlias(root.path, uuid).status, "pending");
});

test("an active diagnostics challenge is pending, not resolved or missing, and expires without linking another conversation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-alias-pending-"));
    const aliases = createChatgptConversationAliasStore(mcpGatewayDirectory(root.path));
    const uuid = uuidForIndex(701);
    const other = uuidForIndex(702);
    const now = Date.now();
    const pending = aliases.beginVerification(uuid, now);
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid, now), { status: "pending", expiresAt: pending.expiresAt });
    assert.deepEqual(resolveChatgptConversationAlias(root.path, other, now), { status: "unresolved" });
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid, Date.parse(pending.expiresAt)), { status: "unresolved" });
    const key = chatgptConversationDigest("verified-test-identity");
    assert.ok(aliases.confirmVerification(pending.challenge, { conversationKey: key, role: "orchestrator", now: now + 1 }));
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid, now + 1), { status: "resolved", sessionId: `native:chatgpt:${key}` });
    aliases.beginVerification(uuid, now + 2);
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid, now + 2), { status: "resolved", sessionId: `native:chatgpt:${key}` });
    aliases.recordVerified({
        browserConversationId: uuid,
        conversationKey: chatgptConversationDigest("other-test-identity"),
        provenance: "diagnostics_verification",
        role: null
    });
    assert.deepEqual(resolveChatgptConversationAlias(root.path, uuid, now + 2), { status: "conflict" });
});

test("alias resolver detects conflicting identities (same UUID to two digests, or same digest to two UUIDs)", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-aliases-conflict-"));
    const codexHome = root.path;
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const aliases = createChatgptConversationAliasStore(gatewayDirectory);

    const uuidA = uuidForIndex(401);
    const uuidB = uuidForIndex(402);
    const key1 = chatgptConversationDigest("conv-1");
    const key2 = chatgptConversationDigest("conv-2");

    aliases.recordVerified({ browserConversationId: uuidA, conversationKey: key1, provenance: "diagnostics_verification", role: "orchestrator" });
    aliases.recordVerified({ browserConversationId: uuidA, conversationKey: key2, provenance: "diagnostics_verification", role: "orchestrator" });
    assert.deepEqual(resolveChatgptConversationAlias(codexHome, uuidA), { status: "conflict" });

    // Also test one digest claimed by two distinct UUIDs.
    const root2 = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-aliases-shared-"));
    try {
        const aliases2 = createChatgptConversationAliasStore(mcpGatewayDirectory(root2.path));
        aliases2.recordVerified({
            browserConversationId: uuidA,
            conversationKey: key1,
            provenance: "diagnostics_verification",
            role: "orchestrator"
        });
        aliases2.recordVerified({
            browserConversationId: uuidB,
            conversationKey: key1,
            provenance: "diagnostics_verification",
            role: "orchestrator"
        });
        assert.deepEqual(resolveChatgptConversationAlias(root2.path, uuidA), { status: "conflict" });
        assert.deepEqual(resolveChatgptConversationAlias(root2.path, uuidB), { status: "conflict" });
    } finally {
        root2[Symbol.dispose]();
    }
});

test("a workspace switch keeps the binding it ended, without its grant", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-external-ws-history-"));
    const codexHome = path.join(root.path, ".codex");
    const wsA = path.join(root.path, "ProjectA");
    const wsB = path.join(root.path, "ProjectB");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    ensureLocalAdmission(codexHome);

    const key = chatgptConversationDigest("switch-workspaces-conv");
    const first = selectFixtureWorkspace({
        codexHome,
        conversationKey: key,
        role: "orchestrator",
        workspace: wsA,
        now: Date.parse("2026-12-07T10:00:00.000Z")
    });
    const second = selectFixtureWorkspace({
        codexHome,
        conversationKey: key,
        role: "orchestrator",
        workspace: wsB,
        change: true,
        now: Date.parse("2026-12-07T10:05:00.000Z")
    });
    assert.notEqual(first.session, second.session);

    const afterSwitch = readExternalWorkspaceState(codexHome);
    assert.equal(afterSwitch.bindings.length, 1);
    assert.equal(afterSwitch.bindings[0]?.workspaceLabel, "ProjectB");
    assert.equal(afterSwitch.history.length, 1);
    assert.equal(afterSwitch.history[0]?.workspaceLabel, "ProjectA");
    assert.equal(afterSwitch.history[0]?.session, first.session);
    assert.equal(afterSwitch.history[0]?.endedAt, "2026-12-07T10:05:00.000Z");
    assert.equal("grant" in (afterSwitch.history[0] as Record<string, unknown>), false);
});

test("conversation verification returns one canonical result through CLI, MCP, and authenticated HTTP", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-api-verify-"));
    const codexHome = root.path;
    const previousViewer = process.env.AUTODEV_CONTROL_API_VIEWER_TOKEN;
    const operatorToken = "o".repeat(64);
    const viewerToken = "v".repeat(64);
    process.env.AUTODEV_CONTROL_API_VIEWER_TOKEN = viewerToken;
    const restoreCredential = installControlApiCredential({ token: operatorToken, operators: "autodev-local" });
    try {
        const uuid = uuidForIndex(505);
        const operationPath = `${CONTROL_API_OPERATIONS_PATH}/begin-chatgpt-conversation-verification`;
        const authedRequest = (method: string, route: string, headers: Record<string, string>, body?: Record<string, unknown>) => {
            const request = makeRequest(method, route, body);
            Object.assign(request.headers, { host: "127.0.0.1", ...headers });
            return request;
        };

        const getResponse = responseRecorder();
        await didHandleControlApiRequest(
            authedRequest("GET", operationPath, {
                authorization: `Bearer ${operatorToken}`,
                "x-autodev-actor": "autodev-local"
            }),
            getResponse,
            operationPath,
            { codexHome }
        );
        assert.equal(getResponse.statusCode, 405, "Incur OpenAPI defines this operation as POST");

        const viewerResponse = responseRecorder();
        await didHandleControlApiRequest(
            authedRequest(
                "POST",
                operationPath,
                {
                    authorization: `Bearer ${operatorToken}`,
                    "x-autodev-actor": "autodev-viewer"
                },
                { conversationId: uuid }
            ),
            viewerResponse,
            operationPath,
            { codexHome }
        );
        assert.equal(viewerResponse.statusCode, 403, "viewer policy is enforced at the authenticated gateway");

        const aliasesPath = `${CONTROL_API_OPERATIONS_PATH}/list-chatgpt-conversation-aliases`;
        const viewerAliasesResponse = responseRecorder();
        await didHandleControlApiRequest(
            authedRequest("GET", aliasesPath, {
                authorization: `Bearer ${operatorToken}`,
                "x-autodev-actor": "autodev-viewer"
            }),
            viewerAliasesResponse,
            aliasesPath,
            { codexHome }
        );
        assert.equal(viewerAliasesResponse.statusCode, 403, "conversation aliases remain operator-scoped even though listing is read-only");

        const invalidResponse = responseRecorder();
        await didHandleControlApiRequest(
            authedRequest(
                "POST",
                operationPath,
                {
                    authorization: `Bearer ${operatorToken}`,
                    "x-autodev-actor": "autodev-local"
                },
                { conversationId: "https://evil.example/c/not-a-conversation" }
            ),
            invalidResponse,
            operationPath,
            { codexHome }
        );
        assert.equal(invalidResponse.statusCode, 400, "the canonical Incur schema rejects unsupported conversation references");

        const okResponse = responseRecorder();
        await didHandleControlApiRequest(
            authedRequest(
                "POST",
                operationPath,
                {
                    authorization: `Bearer ${operatorToken}`,
                    "x-autodev-actor": "autodev-local"
                },
                { conversationId: uuid }
            ),
            okResponse,
            operationPath,
            { codexHome }
        );
        assert.equal(okResponse.statusCode, 200);
        const envelope = responseBody(okResponse) as { readonly data: Record<string, unknown> };
        const result = envelope.data;
        const operation = "begin-chatgpt-conversation-verification";
        const mcpCli = createAutoDevelopmentCli({
            environment: {
                ...process.env,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
                AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
                AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-chatgpt-verification-mcp-test",
                CODEX_HOME: codexHome
            },
            operatorActor: "autodev-local"
        });
        const cliOutput: string[] = [];
        await mcpCli.serve([operation, "--conversation-id", uuid, "--json"], {
            stdout: (chunk) => {
                cliOutput.push(chunk);
            }
        });
        assert.notEqual(cliOutput.join(""), "", "the CLI emits its canonical operation result");
        const cliData = cliResult(cliOutput.join(""));

        const mcpResult = await callIncurMcpTool(mcpCli, operation, { conversationId: uuid });
        assert.notEqual(mcpResult.isError, true);
        const mcpData = mcpResult.structuredContent ?? JSON.parse(mcpResult.content?.find((block) => typeof block.text === "string")?.text ?? "null");
        assert.ok(typeof mcpData === "object" && mcpData !== null && !Array.isArray(mcpData));
        const verified = mcpData as Record<string, unknown>;

        const comparableVerification = (value: Record<string, unknown>): Record<string, unknown> => {
            const challenge = String(value.challenge);
            assert.equal(value.mode, "manual");
            assert.equal(value.browserConversationId, uuid);
            assert.equal(value.prompt, diagnosticsVerificationPrompt(challenge));
            return {
                ...value,
                verificationId: "<generated>",
                challenge: "<generated>",
                expiresAt: "<generated>",
                prompt: diagnosticsVerificationPrompt("<challenge>")
            };
        };
        assert.deepEqual(
            comparableVerification(cliData),
            comparableVerification(verified),
            "MCP returns the same canonical verification result as CLI"
        );
        assert.deepEqual(
            comparableVerification(result),
            comparableVerification(cliData),
            "authenticated HTTP returns the same canonical verification result as CLI"
        );
    } finally {
        restoreCredential();
        if (previousViewer === undefined) delete process.env.AUTODEV_CONTROL_API_VIEWER_TOKEN;
        else process.env.AUTODEV_CONTROL_API_VIEWER_TOKEN = previousViewer;
    }
});
test("browser turn history store deduplicates by turnKey and computes inter-turn timing cleanly", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-browser-turns-"));
    const store = createBrowserTurnHistoryStore(root.path);
    const key = chatgptConversationDigest("turn-history-conv");
    const uuid = uuidForIndex(606);
    const instanceId = uuidForIndex(900);
    const goalId = uuidForIndex(901);
    const dispatchId = uuidForIndex(902);

    const t1 = store.record({
        turnKey: `${instanceId}:1:p1`,
        conversationKey: key,
        browserConversationId: uuid,
        journalInstanceId: instanceId,
        startedAt: "2026-12-07T12:00:00.000Z",
        endedAt: "2026-12-07T12:00:12.000Z",
        outcome: "completed",
        goalId: null,
        continuationDispatchId: null,
        observedAt: "2026-12-07T12:00:18.000Z"
    });
    assert.equal(t1?.durationMs, 12_000);
    assert.equal(t1?.interTurnMs, null);

    // Enriching the same turnKey with goal/dispatch does not duplicate it.
    store.record({
        turnKey: `${instanceId}:1:p1`,
        conversationKey: key,
        browserConversationId: uuid,
        journalInstanceId: instanceId,
        startedAt: "2026-12-07T12:00:00.000Z",
        endedAt: "2026-12-07T12:00:12.000Z",
        outcome: "completed",
        goalId,
        continuationDispatchId: dispatchId,
        observedAt: "2026-12-07T12:00:19.000Z"
    });
    const t2 = store.record({
        turnKey: `${instanceId}:2:p2`,
        conversationKey: key,
        browserConversationId: uuid,
        journalInstanceId: instanceId,
        startedAt: "2026-12-07T12:00:20.000Z",
        endedAt: "2026-12-07T12:00:25.000Z",
        outcome: "cancelled",
        goalId,
        continuationDispatchId: null,
        observedAt: "2026-12-07T12:00:31.000Z"
    });
    assert.equal(t2?.durationMs, 5000);
    assert.equal(t2?.interTurnMs, 8000);
    const list = store.list(key);
    assert.equal(list.length, 2);
    assert.equal(list[0]?.goalId, goalId);
    assert.equal(list[0]?.continuationDispatchId, dispatchId);
    assert.equal(list[1]?.outcome, "cancelled");
});

test("canonical Incur CLI resolves ChatGPT conversation references before reading session diagnostics", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-chatgpt-cli-"));
    const codexHome = root.path;
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const runDirectory = path.join(codexHome, "run");
    mkdirSync(gatewayDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });

    const uuid = uuidForIndex(707);
    const key = chatgptConversationDigest("cli-diag-conv");
    const nativeId = `native:chatgpt:${key}`;
    writeFileSync(
        path.join(runDirectory, "codex-model-router.launchd.err.log"),
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp: "2026-12-07T14:00:00.000Z",
            thread: nativeId,
            outcome: "tool_stop",
            clientSurface: "chatgpt",
            provider: "opencli-chatgpt",
            model: null,
            workspace: "AutoDev"
        }) + "\n"
    );

    const unresolved = await runIncurOperation(codexHome, ["get-chatgpt-conversation-lookup", "--conversation-id", uuid, "--json"]);
    assert.equal(unresolved.status, 0);
    assert.deepEqual(cliResult(unresolved.output), { status: "unresolved" });

    const foreign = await runIncurOperation(codexHome, [
        "get-chatgpt-conversation-lookup",
        "--conversation-id",
        `https://evil.example/c/${uuid}`,
        "--json"
    ]);
    assert.notEqual(foreign.status, 0, "the canonical conversation ID schema rejects foreign URLs");

    const aliases = createChatgptConversationAliasStore(gatewayDirectory);
    aliases.recordVerified({ browserConversationId: uuid, conversationKey: key, provenance: "diagnostics_verification", role: "orchestrator" });
    const resolved = await runIncurOperation(codexHome, [
        "get-chatgpt-conversation-lookup",
        "--conversation-id",
        `https://chatgpt.com/c/${uuid}`,
        "--json"
    ]);
    assert.equal(resolved.status, 0);
    const resolvedLookup = cliResult(resolved.output);
    assert.deepEqual(resolvedLookup, { status: "resolved", sessionId: nativeId });

    const diagnostics = await runIncurOperation(codexHome, [
        "get-session-diagnostics",
        "--session-id",
        String(resolvedLookup.sessionId),
        "--offline",
        "true",
        "--json"
    ]);
    assert.equal(diagnostics.status, 0, diagnostics.output);
    assert.equal(cliResult(diagnostics.output).found, true);

    const aliasListing = await runIncurOperation(codexHome, ["list-chatgpt-conversation-aliases", "--json"]);
    assert.equal(aliasListing.status, 0, aliasListing.output);
    const listedAliases = cliValue(aliasListing.output);
    assert.ok(Array.isArray(listedAliases));
    assert.equal(listedAliases.length, 1);
    assert.equal((listedAliases[0] as Record<string, unknown>).sessionId, nativeId);

    const manual = await runIncurOperation(codexHome, ["begin-chatgpt-conversation-verification", "--conversation-id", uuid, "--json"]);
    assert.equal(manual.status, 0, manual.output);
    const manualResult = cliResult(manual.output);
    assert.equal(manualResult.mode, "manual");
    assert.equal(manualResult.browserConversationId, uuid);
    assert.equal(manualResult.prompt, diagnosticsVerificationPrompt(String(manualResult.challenge)));

    const submitted: string[] = [];
    let unboundCount = 0;
    const explicit = await runIncurOperation(
        codexHome,
        ["begin-chatgpt-conversation-verification", "--conversation-id", uuid, "--submit", "true", "--json"],
        {
            chatgptBrowserTabDriver: () =>
                createVerificationDriver(uuid, submitted, () => {
                    unboundCount += 1;
                })
        }
    );
    assert.equal(explicit.status, 0, explicit.output);
    assert.equal(cliResult(explicit.output).mode, "explicit_tab");
    assert.equal((cliResult(explicit.output) as Record<string, unknown>).submitted, true);
    assert.equal(submitted.length, 1);
    assert.match(submitted[0] ?? "", /\[AutoDev session verification\]/u);
    assert.equal(unboundCount, 1, "the explicit browser tab lease is released after submission");
});
