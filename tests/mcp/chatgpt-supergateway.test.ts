import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import {
    chatgptRoleEnvironment,
    chatgptSupergatewayEnvironment,
    DEFAULT_CHATGPT_SESSION_TIMEOUT_MS,
    parseRulesyncExternalMcpPermissions,
    qualifiedToolNames,
    renderChatgptBackendPoolConfig,
    renderChatgptSupergatewayConfig
} from "../../runtime/src/config/render-chatgpt-supergateway.ts";
import { enrollChatgptConversation } from "../../runtime/src/mcp/chatgpt-browser-continuation.ts";
import { createBrowserEnrollmentStore } from "../../runtime/src/mcp/chatgpt-browser-enrollments.ts";
import { type ChatgptBrowserTabDriver, type ChatgptTurnState } from "../../runtime/src/mcp/chatgpt-browser-turns.ts";
import { diagnosticsVerificationPrompt } from "../../runtime/src/mcp/chatgpt-conversation-aliases.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../../runtime/src/mcp/chatgpt-goals.ts";
import { preflightFailureKind } from "../../runtime/src/mcp/chatgpt-supergateway-probe.ts";

/**
The inventory failure the probe classifies, with the stack it reads.
*/
class InventoryStackFailure extends Error {
    constructor(stack: string) {
        super("private data must-not-be-printed");
        Object.defineProperty(this, "stack", { value: stack });
    }
}

/**
The inventory contract failure the probe classifies: its name, diagnostic
fields and stack all carry allowlisted metadata.
*/
class ApprovedInventoryFailure extends Error {
    override readonly name = "ApprovedMcpInventoryError";
    readonly diagnosticCode = "tool_inventory_mismatch";
    readonly diagnosticDetail = "missing-only";
    readonly diagnosticNamespaces: readonly string[] = ["commands", "filesystem", "private-server"];

    constructor(stack: string) {
        super("private data must-not-be-printed");
        Object.defineProperty(this, "stack", { value: stack });
    }
}

/**
The schema validation failure the probe classifies.
*/
class SchemaValidationFailure extends Error {
    override readonly name = "ZodError";
    readonly issues: readonly { readonly code: string; readonly path: readonly (string | number)[]; readonly message?: string }[] = [
        { code: "invalid_type", path: ["servers", "AUTODEV_GITHUB_TOKEN", "tools"], message: "token=must-not-be-printed" },
        { code: "custom", path: ["discovery", "roots", 29], message: "/private/path must-not-be-printed" },
        { code: "credential-value", path: ["untrusted-field"] }
    ];

    constructor(stack: string) {
        super("token=must-not-be-printed");
        Object.defineProperty(this, "stack", { value: stack });
    }
}

test("preflight failure diagnostics expose only allowlisted metadata", () => {
    const failure = Object.assign(new Error("token=must-not-be-printed"), { code: "ENOENT" });
    assert.equal(preflightFailureKind(failure), "Error ENOENT");
    assert.equal(preflightFailureKind(new Error("token=must-not-be-printed")), "Error");
    assert.equal(preflightFailureKind({ name: "Error", code: "/private/token" }), "UnknownError");
    const tokenFailure = Object.assign(new Error("token=must-not-be-printed"), { code: "AUTODEV_GITHUB_TOKEN" });
    assert.equal(preflightFailureKind(tokenFailure), "Error");
    const inventoryFailure = new InventoryStackFailure(
        [
            "Error: private data must-not-be-printed",
            "    at verifyListedMcpInventory (file:///private/.codex/.src-private/mcp/chatgpt-supergateway-probe.ts:202:15)"
        ].join("\n")
    );
    assert.equal(preflightFailureKind(inventoryFailure), "Error at chatgpt-supergateway-probe.ts:202");
    const contractFailure = new ApprovedInventoryFailure(
        [
            "ApprovedMcpInventoryError: private data must-not-be-printed",
            "    at verifyListedMcpInventory (file:///private/.codex/.src-private/mcp/chatgpt-supergateway-probe.ts:202:15)"
        ].join("\n")
    );
    assert.equal(
        preflightFailureKind(contractFailure),
        "ApprovedMcpInventoryError tool_inventory_mismatch missing-only missing-namespaces=commands,filesystem at chatgpt-supergateway-probe.ts:202"
    );
    const validationFailure = new SchemaValidationFailure(
        [
            "ZodError: token=must-not-be-printed",
            "    at parse (file:///private/node_modules/zod/index.js:10:2)",
            "    at startChatgptBackendPool (file:///private/.codex/.src-private/mcp/chatgpt-backend-pool.ts:4650:39)"
        ].join("\n")
    );
    assert.equal(
        preflightFailureKind(validationFailure),
        "ZodError invalid_type@servers.<key>.tools,custom@discovery.roots[29],validation@<key> at chatgpt-backend-pool.ts:4650"
    );
});

const catalogue = {
    "future-server": { command: "example", args: ["--mcp", "a b"] },
    filesystem: { command: "bash", args: ["-lc", "exec launcher filesystem"] }
};
const http = { port: 3312, apiKeyFile: "/var/run/autodev/supergateway.key" };
const workspaceTools = [
    "list_workspaces",
    "get_workspace",
    "set_workspace",
    "change_workspace",
    "bind_role",
    "goal_continuation_bridge",
    "get_goal_enrollment_proof",
    "render_goal_probe",
    "claim_goal_probe",
    "get_goal_probe_status"
];
const workspaceMember = {
    url: "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.workspace",
    type: "streamableHttp",
    oauth2Bearer: "${AUTODEV_MCP_POOL_TOKEN}",
    toolPrefix: "workspace__",
    tools: workspaceTools
};
// The goal tools are published by their own server, so the goal surface and
// the workspace-control surface are routed separately.
const workspaceGoalsTools = ["get_goal", "set_goal", "update_goal", "clear_goal", "request_goal_continuation"];
const workspaceGoalsMember = {
    url: "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.workspace-goals",
    type: "streamableHttp",
    oauth2Bearer: "${AUTODEV_MCP_POOL_TOKEN}",
    toolPrefix: "workspace_goals__",
    tools: workspaceGoalsTools
};

/**
The enrollment challenge prompt the operator enrollment sends into the bound
tab, captured through the public enrollment entry point.
*/
async function captureEnrollmentPrompts(directory: string): Promise<string[]> {
    const conversationId = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
    const observedAt = Date.now();
    const state: ChatgptTurnState = {
        host: "chatgpt.com",
        conversationId,
        unitCount: 4,
        userUnitCount: 2,
        assistantUnitCount: 2,
        lastRole: "assistant",
        lastAssistantFinal: true,
        lastUserPromptId: "prompt-1",
        composerReady: true,
        composerHasDraft: false,
        generating: false,
        observedAt,
        journal: {
            instanceId: "11111111-1111-4111-8111-111111111111",
            installedAt: observedAt - 60_000,
            generating: false,
            generationStartedAt: observedAt - 20_000,
            generationEndedAt: observedAt - 10_000,
            generations: 1,
            lastMutationAt: observedAt - 10_000,
            stopActivatedAt: null,
            humanSubmitAt: null,
            humanInputAt: null,
            automatedInput: false
        }
    };
    const sent: string[] = [];
    const driver: ChatgptBrowserTabDriver = {
        async rebindConversation(_session, expectedConversationId) {
            if (expectedConversationId !== conversationId) return null;
            return { url: `https://chatgpt.com/c/${conversationId}`, pageId: "PAGE-A", contextId: "fixture-profile", state };
        },
        async observe() {
            return state;
        },
        async send(_target, text) {
            sent.push(text);
            return true;
        },
        async unbind() {}
    };
    const enrollments = createBrowserEnrollmentStore(directory);
    await enrollChatgptConversation({ enrollments, driver, conversationId });
    return sent;
}

test("ChatGPT goal enrollment, identity verification, and continuation prompts target mounted canonical operations", async () => {
    const inventory = qualifiedToolNames(
        JSON.parse(
            renderChatgptSupergatewayConfig(
                catalogue,
                [{ role: "orchestrator", grants: { filesystem: ["read_text_file"] }, reviewed: { filesystem: ["read_text_file"] } }],
                "/project",
                http
            )
        )
    );
    const promptTool = (prompt: string) => /Call (\w+) with /u.exec(prompt)?.[1];
    const now = Date.now();
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-mounted-goal-prompts-"));
    const store = createChatgptGoalStore(root.path);
    const dispatchPrompts: string[] = [];
    for (const [conversationKey, mode] of [
        ["1234567890abcdef12345678", "user_confirmed"],
        ["abcdef1234567890abcdef12", "automatic"]
    ] as const) {
        const binding = { conversationKey, workspace: "/project", role: "orchestrator", session: "test-session" };
        store.set(
            binding,
            chatgptGoalSetInputSchema.parse({
                expectedRevision: 0,
                idempotencyKey: "test-goal-key-000001",
                title: "Continue documented objective",
                acceptanceCriteria: ["Done"],
                remainingWork: ["Step one"]
            })
        );
        const dispatch = store.beginContinuationDispatch(binding, {
            mode,
            expectedRevision: 1,
            ...(mode === "automatic"
                ? {
                      transportState: "qualified",
                      automaticReadiness: { enrollmentId: "00000000-0000-4000-8000-0000000000e1", turnKey: "journal:1:prompt", observedAt: now }
                  }
                : { transportState: "user_confirmed_only" }),
            now
        });
        assert.equal(dispatch.dispatched, true);
        assert.ok(dispatch.prompt.includes('"dispatchId":'));
        dispatchPrompts.push(dispatch.prompt);
    }
    const enrollmentPrompts = await captureEnrollmentPrompts(root.path);
    assert.ok(enrollmentPrompts.length > 0, "the enrollment challenge reaches the bound tab");
    for (const prompt of [...enrollmentPrompts, diagnosticsVerificationPrompt("challenge"), ...dispatchPrompts]) {
        const tool = promptTool(prompt);
        assert.ok(tool && inventory.includes(tool), `Prompt tool ${tool} is not mounted`);
        assert.equal(tool, "workspace_goals__get_goal");
    }
});

test("Supergateway config is generated from the canonical catalogue with loopback stateful Streamable HTTP", () => {
    const result = JSON.parse(
        renderChatgptSupergatewayConfig(
            catalogue,
            [
                {
                    role: "orchestrator",
                    grants: {
                        "future-server": ["search"],
                        filesystem: ["read_text_file"]
                    },
                    reviewed: {
                        "future-server": ["search"],
                        filesystem: ["read_text_file"]
                    }
                }
            ],
            "/project",
            http
        )
    );
    assert.deepEqual(result, {
        host: "127.0.0.1",
        port: 3312,
        logLevel: "none",
        logFormat: "json",
        healthEndpoint: ["/readyz"],
        mcpServers: {
            chatgpt: {
                path: "/chatgpt",
                outputTransport: "streamableHttp",
                streamableHttpPath: "/mcp",
                stateful: true,
                apiKeyFile: "/var/run/autodev/supergateway.key",
                mcpServers: {
                    "future-server": {
                        url: "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.future-server",
                        type: "streamableHttp",
                        oauth2Bearer: "${AUTODEV_MCP_POOL_TOKEN}",
                        toolPrefix: "future_server__",
                        tools: ["search"]
                    },
                    filesystem: {
                        url: "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.filesystem",
                        type: "streamableHttp",
                        oauth2Bearer: "${AUTODEV_MCP_POOL_TOKEN}",
                        toolPrefix: "filesystem__",
                        tools: ["read_text_file"]
                    },
                    workspace: workspaceMember,
                    "workspace-goals": workspaceGoalsMember
                }
            }
        }
    });
    const withTimeout = JSON.parse(
        renderChatgptSupergatewayConfig(
            catalogue,
            [
                {
                    role: "orchestrator",
                    grants: { "future-server": ["search"] },
                    reviewed: { "future-server": ["search"] }
                }
            ],
            "/project",
            { ...http, sessionTimeout: DEFAULT_CHATGPT_SESSION_TIMEOUT_MS }
        )
    );
    assert.equal(withTimeout.mcpServers.chatgpt.sessionTimeout, DEFAULT_CHATGPT_SESSION_TIMEOUT_MS);
});

test("ungranted servers, unknown names, wildcard and empty grants fail closed", () => {
    const result = JSON.parse(
        renderChatgptSupergatewayConfig(
            catalogue,
            [
                {
                    role: "orchestrator",
                    grants: { "future-server": ["search"] },
                    reviewed: { "future-server": ["search"] }
                }
            ],
            "/project",
            http
        )
    );
    assert.deepEqual(Object.keys(result.mcpServers.chatgpt.mcpServers), ["future-server"]);
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { shell: ["exec"] },
                        reviewed: { shell: ["exec"] }
                    }
                ],
                "/project",
                http
            ),
        /Unknown/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { filesystem: ["*"] },
                        reviewed: { filesystem: ["read_text_file"] }
                    }
                ],
                "/project",
                http
            ),
        /wildcards/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { filesystem: [] },
                        reviewed: { filesystem: ["read_text_file"] }
                    }
                ],
                "/project",
                http
            ),
        /Explicit/
    );
    assert.throws(() => renderChatgptSupergatewayConfig(catalogue, [{ role: "orchestrator", grants: {}, reviewed: {} }], "/project", http), /No MCP/);
});

test("remote Streamable HTTP descriptors render credential-free pool routes and remote specs", () => {
    const remoteCatalogue = {
        ...catalogue,
        openaiDeveloperDocs: { url: "https://developers.openai.com/mcp" },
        context7: {
            url: "https://mcp.context7.com/mcp",
            bearer_token_env_var: "CONTEXT7_API_KEY"
        },
        googleDeveloperKnowledge: {
            url: "https://developerknowledge.googleapis.com/mcp",
            http_headers: {
                "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
            }
        }
    };
    const remoteGrants = {
        filesystem: ["read_text_file"],
        openaiDeveloperDocs: ["search_openai_docs"],
        context7: ["resolve-library-id", "query-docs"],
        googleDeveloperKnowledge: ["search_documents"]
    };
    const surfaces = [{ role: "orchestrator", grants: remoteGrants, reviewed: remoteGrants }];
    const rendered = renderChatgptSupergatewayConfig(remoteCatalogue, surfaces, "/project", http);
    assert.doesNotMatch(rendered, /Bearer\s+[A-Za-z0-9]/u);
    assert.doesNotMatch(rendered, /CONTEXT7_API_KEY|GOOGLE_DEVELOPER_KNOWLEDGE/u);
    const servers = JSON.parse(rendered).mcpServers.chatgpt.mcpServers;
    assert.equal(servers.openaiDeveloperDocs.url, "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.openaiDeveloperDocs");
    assert.equal(servers.openaiDeveloperDocs.toolPrefix, "openaiDeveloperDocs__");
    // The pool resolves credentials from the named variables at call time; the
    // manifest carries only their names and header templates.
    const pool = JSON.parse(renderChatgptBackendPoolConfig(remoteCatalogue, surfaces, "/project")).servers;
    assert.deepEqual(pool["orchestrator.openaiDeveloperDocs"], {
        kind: "remote",
        role: "orchestrator",
        server: "openaiDeveloperDocs",
        url: "https://developers.openai.com/mcp",
        tools: ["search_openai_docs"]
    });
    assert.deepEqual(pool["orchestrator.context7"], {
        kind: "remote",
        role: "orchestrator",
        server: "context7",
        url: "https://mcp.context7.com/mcp",
        bearer_token_env_var: "CONTEXT7_API_KEY",
        tools: ["resolve-library-id", "query-docs"]
    });
    assert.deepEqual(pool["orchestrator.googleDeveloperKnowledge"].http_headers, {
        "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
    });
});

test("reject incompatible transports, credentials, workspace, HTTP options and colliding namespaces", () => {
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                { docs: { url: "http://example.test/mcp" } },
                [
                    {
                        role: "orchestrator",
                        grants: { docs: ["search"] },
                        reviewed: { docs: ["search"] }
                    }
                ],
                "/project",
                http
            ),
        /Unsupported/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                {
                    docs: {
                        url: "https://example.test/mcp",
                        http_headers: { Authorization: "Bearer literal-secret" }
                    }
                },
                [
                    {
                        role: "orchestrator",
                        grants: { docs: ["search"] },
                        reviewed: { docs: ["search"] }
                    }
                ],
                "/project",
                http
            ),
        /Unsupported/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                { docs: { command: "example", env: { SECRET: "x" } } },
                [
                    {
                        role: "orchestrator",
                        grants: { docs: ["search"] },
                        reviewed: { docs: ["search"] }
                    }
                ],
                "/project",
                http
            ),
        /Unsupported/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                { docs: { command: "example", cwd: "/other" } },
                [
                    {
                        role: "orchestrator",
                        grants: { docs: ["search"] },
                        reviewed: { docs: ["search"] }
                    }
                ],
                "/project",
                http
            ),
        /cwd/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                { "a-b": { command: "example" }, a_b: { command: "example" } },
                [
                    {
                        role: "orchestrator",
                        grants: { "a-b": ["search"], a_b: ["search"] },
                        reviewed: { "a-b": ["search"], a_b: ["search"] }
                    }
                ],
                "/project",
                http
            ),
        /Colliding/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { filesystem: ["read_text_file"] },
                        reviewed: { filesystem: ["read_text_file"] }
                    }
                ],
                "/project",
                { port: 80, apiKeyFile: "/var/run/supergateway.key" }
            ),
        /port/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { filesystem: ["read_text_file"] },
                        reviewed: { filesystem: ["read_text_file"] }
                    }
                ],
                "/project",
                { port: 3312, apiKeyFile: "relative/supergateway.key" }
            ),
        /API key file/
    );
});

test("Supergateway receives an explicit credential-free role-aware process environment", () => {
    const orchestratorEnvironment = chatgptSupergatewayEnvironment(
        {
            home: "/home/test",
            codexHome: "/home/test/.codex",
            repositoryRoot: "/project"
        },
        "/project",
        "/bin/node",
        "/bin",
        { environment: { PNPM_HOME: "/trusted/pnpm", OPENAI_API_KEY: "must-not-forward" } }
    );
    assert.deepEqual(orchestratorEnvironment, {
        HOME: "/home/test",
        CODEX_HOME: "/home/test/.codex",
        PATH: "/bin",
        PNPM_HOME: "/trusted/pnpm",
        AUTODEV_REPO_ROOT: "/project",
        AUTODEV_NODE_BIN: "/bin/node",
        AUTODEV_MCP_WORKSPACE: "/project",
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_XACPX_WORKSPACE: "/project",
        AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt:orchestrator:project",
        XACPX_ORCHESTRATION_SOCKET: "/home/test/.codex/run/xacpx-orchestration.sock"
    });
    assert.equal("AUTODEV_MCP_READ_ONLY" in orchestratorEnvironment, false);
    assert.equal("AUTODEV_MCP_WORKSPACE_ONLY" in orchestratorEnvironment, false);

    const explorerEnvironment = chatgptSupergatewayEnvironment(
        {
            home: "/home/test",
            codexHome: "/home/test/.codex",
            repositoryRoot: "/project"
        },
        "/project",
        "/bin/node",
        "/bin",
        { role: "explorer" }
    );
    assert.equal(explorerEnvironment.AUTODEV_AGENT_ROLE, "explorer");
    // Read-only confinement belongs to the published surface, not to the shared
    // gateway process, so one role's read-only grant never reaches another's.
    assert.equal("AUTODEV_MCP_READ_ONLY" in explorerEnvironment, false);
    assert.deepEqual(chatgptRoleEnvironment("explorer", "/project"), {
        AUTODEV_AGENT_ROLE: "explorer",
        AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt:explorer:project",
        AUTODEV_MCP_READ_ONLY: "1"
    });
    assert.deepEqual(chatgptRoleEnvironment("orchestrator", "/project"), {
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt:orchestrator:project"
    });
});

test("local grants may narrow but not expand authorized role permissions", () => {
    const reviewed = { filesystem: ["read_text_file"] };
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { "future-server": ["search"] },
                        reviewed: reviewed
                    }
                ],
                "/project",
                http
            ),
        /authorized role policy/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: { filesystem: ["write_file"] },
                        reviewed: reviewed
                    }
                ],
                "/project",
                http
            ),
        /authorized role policy/
    );
    assert.doesNotThrow(() =>
        renderChatgptSupergatewayConfig(
            catalogue,
            [
                {
                    role: "orchestrator",
                    grants: { filesystem: ["read_text_file"] },
                    reviewed: reviewed
                }
            ],
            "/project",
            http
        )
    );
});

test("key paths survive Supergateway interpolation and external stdio backends require dynamic admission", () => {
    const shellCatalogue = {
        filesystem: {
            command: "bash",
            args: ["-lc", 'exec "${CODEX_HOME:-$HOME/.codex}/hooks/run-autodev-mcp.sh" filesystem']
        }
    };
    const surfaces = [
        {
            role: "orchestrator",
            grants: { filesystem: ["read_text_file"] },
            reviewed: { filesystem: ["read_text_file"] }
        }
    ];
    const result = JSON.parse(
        renderChatgptSupergatewayConfig(shellCatalogue, surfaces, "/a$b", {
            port: 3312,
            apiKeyFile: "/a$b/supergateway.key"
        })
    );
    assert.equal(result.mcpServers.chatgpt.apiKeyFile, "/a$$b/supergateway.key");
    // External workspace-dependent servers never bake the install-time workspace
    // or static stdio command into the pool manifest.
    const entry = JSON.parse(renderChatgptBackendPoolConfig(shellCatalogue, surfaces, "/a$b")).servers["orchestrator.filesystem"];
    assert.deepEqual(entry, {
        kind: "external-admitted",
        role: "orchestrator",
        server: "filesystem",
        tools: ["read_text_file"]
    });
});

test("missing or malformed reviewed policy fails closed", () => {
    const grants = { filesystem: ["read_text_file"] };
    assert.throws(
        () => renderChatgptSupergatewayConfig(catalogue, [{ role: "orchestrator", grants: grants, reviewed: undefined }], "/project", http),
        /reviewed/
    );
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                catalogue,
                [
                    {
                        role: "orchestrator",
                        grants: grants,
                        reviewed: {
                            filesystem: ["*"]
                        }
                    }
                ],
                "/project",
                http
            ),
        /reviewed/
    );
});

test("different prefixes cannot produce identical qualified names", () => {
    const grants = { a: ["b__c"], a__b: ["c"] };
    assert.throws(
        () =>
            renderChatgptSupergatewayConfig(
                { a: { command: "example" }, a__b: { command: "example" } },
                [{ role: "orchestrator", grants: grants, reviewed: grants }],
                "/project",
                http
            ),
        /Colliding MCP qualified tool name/
    );
});

test("canonical .rulesync/permissions.jsonc derives reviewed ChatGPT MCP permissions without duplication", () => {
    const permissionsUrl = new URL("../../.rulesync/permissions.jsonc", import.meta.url);
    const summary = parseRulesyncExternalMcpPermissions(readFileSync(permissionsUrl, "utf8"));
    assert.deepEqual([...summary.allowedServers].sort(compareStrings), [
        "context7",
        "exa",
        "filesystem",
        "googleDeveloperKnowledge",
        "lsp",
        "openaiDeveloperDocs",
        "xacpx"
    ]);
    assert.deepEqual([...summary.deniedServers].sort(compareStrings), ["playtest", "playwright"]);
    assert.deepEqual(summary.allowedTools, {
        "cocoindex-code": ["search"],
        "code-graph": ["graph_status", "find_symbols", "find_callers", "find_callees", "file_dependencies"]
    });
});

test("one ChatGPT surface lists the union of the published roles' tools and routes each role to its own backend", () => {
    const fsCatalogue = { filesystem: { command: "example-fs" }, lsp: { command: "example-lsp" } };
    const surfaces = [
        {
            role: "orchestrator",
            grants: { filesystem: ["read_text_file", "write_file"] },
            reviewed: { filesystem: ["read_text_file", "write_file"] }
        },
        {
            role: "explorer",
            grants: { filesystem: ["read_text_file", "search_files"], lsp: ["lsp_hover"] },
            reviewed: { filesystem: ["read_text_file", "search_files"], lsp: ["lsp_hover"] }
        }
    ];
    const published = JSON.parse(renderChatgptSupergatewayConfig(fsCatalogue, surfaces, "/project", http)).mcpServers;
    assert.deepEqual(Object.keys(published), ["chatgpt"]);
    assert.equal(published.chatgpt.path, "/chatgpt");
    assert.deepEqual(published.chatgpt.mcpServers.filesystem.tools, ["read_text_file", "write_file", "search_files"]);
    assert.deepEqual(published.chatgpt.mcpServers.lsp.tools, ["lsp_hover"]);
    assert.equal(published.chatgpt.mcpServers.lsp.url, "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.lsp");
    const pool = JSON.parse(renderChatgptBackendPoolConfig(fsCatalogue, surfaces, "/project"));
    // Each role keeps its own backend with its own allowlist.
    assert.deepEqual(pool.servers["explorer.filesystem"].tools, ["read_text_file", "search_files"]);
    assert.deepEqual(pool.servers["orchestrator.filesystem"].tools, ["read_text_file", "write_file"]);
    assert.deepEqual(pool.surface, {
        primaryRole: "orchestrator",
        servers: {
            filesystem: { orchestrator: "orchestrator.filesystem", explorer: "explorer.filesystem" },
            workspace: { orchestrator: "orchestrator.workspace", explorer: "explorer.workspace" },
            "workspace-goals": { orchestrator: "orchestrator.workspace-goals", explorer: "explorer.workspace-goals" },
            lsp: { explorer: "explorer.lsp" }
        }
    });
});

test("pooled Supergateway config renders loopback Streamable HTTP upstreams paired with backend-pool manifest", () => {
    const mixedCatalogue = {
        filesystem: { command: "example-fs", args: ["--read-only"] },
        context7: {
            url: "https://mcp.context7.com/mcp",
            bearer_token_env_var: "CONTEXT7_API_KEY"
        }
    };
    const grants = {
        filesystem: ["read_text_file"],
        context7: ["query-docs"]
    };
    const gatewayJson = JSON.parse(
        renderChatgptSupergatewayConfig(mixedCatalogue, [{ role: "orchestrator", grants: grants, reviewed: grants }], "/project", {
            ...http,
            sessionTimeout: DEFAULT_CHATGPT_SESSION_TIMEOUT_MS
        })
    );
    assert.equal(DEFAULT_CHATGPT_SESSION_TIMEOUT_MS, 60_000);
    assert.equal(gatewayJson.mcpServers.chatgpt.sessionTimeout, 60_000);
    assert.deepEqual(gatewayJson.mcpServers.chatgpt.mcpServers, {
        filesystem: {
            url: "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.filesystem",
            type: "streamableHttp",
            oauth2Bearer: "${AUTODEV_MCP_POOL_TOKEN}",
            toolPrefix: "filesystem__",
            tools: ["read_text_file"]
        },
        context7: {
            url: "http://127.0.0.1:${AUTODEV_MCP_POOL_PORT}/mcp/chatgpt.context7",
            type: "streamableHttp",
            oauth2Bearer: "${AUTODEV_MCP_POOL_TOKEN}",
            toolPrefix: "context7__",
            tools: ["query-docs"]
        },
        workspace: workspaceMember,
        "workspace-goals": workspaceGoalsMember
    });

    const poolManifest = JSON.parse(
        renderChatgptBackendPoolConfig(mixedCatalogue, [{ role: "orchestrator", grants: grants, reviewed: grants }], "/project")
    );
    assert.deepEqual(poolManifest, {
        version: 1,
        // The one ChatGPT surface reaches each server through its role's route.
        surface: {
            primaryRole: "orchestrator",
            servers: {
                filesystem: { orchestrator: "orchestrator.filesystem" },
                context7: { orchestrator: "orchestrator.context7" },
                workspace: { orchestrator: "orchestrator.workspace" },
                "workspace-goals": { orchestrator: "orchestrator.workspace-goals" }
            }
        },
        servers: {
            "orchestrator.filesystem": {
                kind: "external-admitted",
                role: "orchestrator",
                server: "filesystem",
                tools: ["read_text_file"]
            },
            "orchestrator.context7": {
                kind: "remote",
                role: "orchestrator",
                server: "context7",
                url: "https://mcp.context7.com/mcp",
                bearer_token_env_var: "CONTEXT7_API_KEY",
                tools: ["query-docs"]
            },
            "orchestrator.workspace": {
                kind: "workspace-control",
                server: "workspace",
                role: "orchestrator",
                tools: workspaceTools
            },
            "orchestrator.workspace-goals": {
                kind: "workspace-goals",
                server: "workspace-goals",
                role: "orchestrator",
                tools: workspaceGoalsTools
            }
        }
    });
});

test("parseRulesyncExternalMcpPermissions accepts valid server/tool keys and ignores malformed or ambiguous mcp__ keys", () => {
    const summary = parseRulesyncExternalMcpPermissions(
        JSON.stringify({
            permission: {
                "mcp__my-server": { "*": "allow" },
                mcp__my_server: { "*": "deny" },
                "mcp__my-server__query-docs": { "*": "allow" },
                "mcp__my-server__search.v2": { "*": "allow" },
                "mcp__my-server__GetItem": { "*": "allow" },
                "mcp__my-server__search.v2__extra": { "*": "allow" },
                mcp__bad__server__tool: { "*": "allow" },
                "mcp__-bad": { "*": "allow" },
                mcp__trailing_: { "*": "allow" },
                "mcp__my-server__bad tool": { "*": "allow" },
                "MCP__other-server": { "*": "allow" }
            }
        })
    );

    assert.deepEqual([...summary.allowedServers], ["my-server"]);
    assert.deepEqual([...summary.deniedServers], ["my_server"]);
    assert.deepEqual(summary.allowedTools, {
        "my-server": ["query-docs", "search.v2", "GetItem"]
    });
    assert.deepEqual(summary.deniedTools, {});
});
