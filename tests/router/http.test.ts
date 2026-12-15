import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH, CONTROL_API_PROVIDERS_OPERATION_NAME, type ControlApiProvidersResponse } from "@simulatorlife/autodev-core";
import { ensureLocalAdmission } from "@simulatorlife/autodev-runtime/mcp/gateway-admission";
import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";
import { getRouterStatus, handleRequest, requestSession, workspaceContextFromRequest } from "@simulatorlife/autodev-runtime/router/http";
import { RoutingPolicy } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { didHandleAcpRoute, SHARED_XACPX_SESSION_MANAGER } from "@simulatorlife/autodev-runtime/xacpx/http";
import { XacpxSessionManager } from "@simulatorlife/autodev-runtime/xacpx/manager";

import { readControlApiLiveAgentCounts } from "../../runtime/src/control-api/live-agent-source.ts";
import { readControlApiModelCatalog } from "../../runtime/src/control-api/model-catalog.ts";
import { readControlApiProviderCatalogSnapshot } from "../../runtime/src/control-api/provider-catalog.ts";
import { controlApiProviderHealth } from "../../runtime/src/control-api/provider-health.ts";
import { installControlApiSources, removeControlApiSources } from "../../runtime/src/router/control-api-sources.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../../runtime/src/shared/short-temporary-directory.ts";
import { startXacpxOrchestrationIpcServer } from "../../runtime/src/xacpx/orchestration-ipc.ts";

// ACP launches sign their sessions' gateway grants: give the test process's
// isolated CODEX_HOME the gateway's admission files.
ensureLocalAdmission(process.env.CODEX_HOME!);

class FakeRequest extends EventTarget {
    private readonly body: Buffer;
    method: string;
    url: string;
    headers: Record<string, string>;
    socket: { remoteAddress: string };
    complete = true;

    constructor(method: string, url: string, body: unknown = "") {
        super();
        this.method = method;
        this.url = url;
        this.headers = { host: "127.0.0.1" };
        this.socket = { remoteAddress: "127.0.0.1" };
        this.body = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    }

    async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
        if (this.body.length > 0) yield this.body;
    }

    // The request lifecycle listeners the router registers on a real request.
    once(_event: string, _listener: (...arguments_: unknown[]) => void): this {
        return this;
    }

    removeListener(_event: string, _listener: (...arguments_: unknown[]) => void): this {
        return this;
    }
}

class RecordedHttpResponse extends Writable {
    private readonly chunks: Buffer[] = [];
    statusCode = 0;
    headers: Record<string, string> = {};
    body = "";
    headersSent = false;

    setHeader(name: string, value: string): this {
        this.headers[name.toLowerCase()] = value;
        return this;
    }

    writeHead(status: number, headers: Record<string, string> = {}): this {
        this.statusCode = status;
        for (const [key, value] of Object.entries(headers)) {
            this.headers[key.toLowerCase()] = value;
        }
        this.headersSent = true;
        return this;
    }

    override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        this.body = Buffer.concat(this.chunks).toString("utf8");
        callback();
    }
}

function responseRecorder(): any {
    return new RecordedHttpResponse();
}

test("workspace and session resolution prefer explicit continuity metadata", () => {
    const workspace = workspaceContextFromRequest(
        { headers: {} },
        {},
        JSON.stringify({
            workspaces: {
                "/Users/henrykirk/AutoDev": {
                    workspace_id: "workspace-123",
                    associated_remote_urls: { origin: "git@github.com:Owner/Repo.git" }
                }
            }
        })
    );
    assert.deepEqual(workspace, {
        key: "Owner/Repo",
        cwd: "AutoDev",
        workspace_id: "workspace-123"
    });

    const session = requestSession({ headers: { "x-codex-session-id": " session-7 " } } as any, {});
    assert.deepEqual(session, {
        key: "session-7",
        scope: "identified",
        thread: null,
        clientSurface: null,
        sessionId: "session-7"
    });
    assert.equal(requestSession({ headers: {} } as any, {}).scope, "process-fallback");
});

test("HTTP status serializes the in-process Router snapshot", async (context) => {
    const now = Date.now();
    context.mock.method(Date, "now", () => now);
    const response = responseRecorder();

    await handleRequest(new FakeRequest("GET", "/status") as any, response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    const snapshot = getRouterStatus(now);
    assert.equal(response.body, JSON.stringify(snapshot));
});

test("HTTP endpoint routing keeps health, status, models, control, and response contracts", async () => {
    const previousControlToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousControlViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousControlOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    const previousSocket = process.env.XACPX_ORCHESTRATION_SOCKET;
    const socketDirectory = createShortTemporaryDirectory("http-ctrl-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(socketDirectory, "xacpx.sock");
    assert.equal(controlApiProviderHealth(Date.now()), null);
    assert.equal(readControlApiLiveAgentCounts(Date.now()), null);
    installControlApiSources({
        modelDiscovery: null,
        modelDiscoveryRefresh: null,
        cliVersions: null,
        quotaReport: null
    });
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        discoveryOnly: true,
        manager: SHARED_XACPX_SESSION_MANAGER,
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog
    });
    process.env.XACPX_ORCHESTRATION_SOCKET = socketPath;
    process.env.AUTODEV_CONTROL_API_TOKEN = "http-control-test-token-0123456789abcdef";
    process.env.AUTODEV_CONTROL_VIEWERS = "http-viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "http-operator";
    try {
        const healthResponse = responseRecorder();
        await handleRequest(new FakeRequest("GET", "/health") as any, healthResponse);
        assert.equal(healthResponse.statusCode, 200);
        assert.deepEqual(JSON.parse(healthResponse.body), {
            status: "ok",
            router: "codex-model-router"
        });

        const statusResponse = responseRecorder();
        await handleRequest(new FakeRequest("GET", "/status") as any, statusResponse);
        assert.equal(statusResponse.statusCode, 200);
        const statusBody = JSON.parse(statusResponse.body) as ReturnType<typeof getRouterStatus>;
        assert.equal(statusBody.schema, "autodev-router-status-v2");

        const providerRequest = new FakeRequest("GET", `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`);
        providerRequest.headers.authorization = "Bearer http-control-test-token-0123456789abcdef";
        providerRequest.headers["x-autodev-actor"] = "http-viewer";
        const providerResponse = responseRecorder();
        await handleRequest(providerRequest as any, providerResponse);
        assert.equal(providerResponse.statusCode, 200);
        const providerEnvelope = JSON.parse(providerResponse.body) as { readonly ok?: boolean; readonly data?: ControlApiProvidersResponse };
        assert.equal(providerEnvelope.ok, true);
        const providerBody = providerEnvelope.data!;
        assert.equal(providerBody.schema, "autodev-control-providers-v5");
        // The router registers its live provider evidence with the Control API.
        for (const provider of providerBody.providers) {
            if (provider.route === null) continue;
            assert.equal(typeof provider.health?.inFlightRequests, "number");
            assert.equal(typeof provider.health?.failureStreak, "number");
            assert.deepEqual(
                statusBody.routing.priorities[provider.id],
                Object.fromEntries(provider.priorities.map(({ tier, group }) => [tier, `P${group}`]))
            );
            const labels = provider.priorities.map(({ tier, group }) => `${tier}: P${group}`);
            assert.equal(statusBody.providers[provider.id]?.routingPriority, labels.join(" · ") || "—");
        }

        const retiredResponses = responseRecorder();
        await handleRequest(new FakeRequest("POST", "/v1/responses", {}) as any, retiredResponses);
        assert.equal(retiredResponses.statusCode, 404);

        const acpResponse = responseRecorder();
        await handleRequest(new FakeRequest("POST", "/v1/acp/sessions", {}) as any, acpResponse);
        assert.equal(acpResponse.statusCode, 400);
        assert.match(JSON.parse(acpResponse.body).error, /Fields `role`, `cwd`, and `promptOrTask` are required/);
    } finally {
        removeControlApiSources();
        assert.equal(controlApiProviderHealth(Date.now()), null);
        assert.equal(readControlApiLiveAgentCounts(Date.now()), null);
        if (previousSocket === undefined) delete process.env.XACPX_ORCHESTRATION_SOCKET;
        else process.env.XACPX_ORCHESTRATION_SOCKET = previousSocket;
        await orchestration.close();
        rmSync(socketDirectory, { recursive: true, force: true });
        if (previousControlToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousControlToken;
        if (previousControlViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousControlViewers;
        if (previousControlOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousControlOperators;
    }
});

test("an ACP session whose pinned provider is under a hard cooldown makes no upstream launch", { concurrency: false }, async () => {
    COOLDOWNS.clearAll();
    let calls = 0;
    const policy = new RoutingPolicy(
        {
            providers: {
                claude: ROUTING_POLICY.config.providers.claude!
            }
        },
        ROUTING_POLICY.configFile,
        {}
    );
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "Sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: async () => {
            calls += 1;
            throw new Error("should not launch ACP while provider is cooling down");
        }
    });
    manager.planDispatch({
        sessionId: "cooled-session-1",
        role: "worker",
        cwd: process.cwd(),
        systemPrompt: "",
        promptOrTask: "initial"
    });
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    try {
        COOLDOWNS.cooldownProvider("claude", {
            failureClass: "quota_exhausted",
            resetsAt,
            structured: true
        });
        const bodyIdentityResponse = responseRecorder();
        await didHandleAcpRoute(
            new FakeRequest("POST", "/v1/acp/sessions", {
                sessionId: "cooled-session-1"
            }) as any,
            bodyIdentityResponse,
            "/v1/acp/sessions",
            manager
        );
        assert.equal(bodyIdentityResponse.statusCode, 400);
        assert.match(JSON.parse(bodyIdentityResponse.body).error, /x-autodev-session-id/u);

        const response = responseRecorder();
        const request = new FakeRequest("POST", "/v1/acp/sessions", {
            role: "worker",
            cwd: process.cwd(),
            promptOrTask: "follow-up"
        });
        request.headers["x-autodev-session-id"] = "cooled-session-1";
        const handled = await didHandleAcpRoute(request as any, response, "/v1/acp/sessions", manager);
        assert.equal(handled, true);
        assert.equal(calls, 0);
        assert.equal(response.statusCode, 400);
        const body = JSON.parse(response.body);
        assert.match(body.error, /Pinned provider 'claude' is cooling down/i);
    } finally {
        COOLDOWNS.clearAll();
    }
});
