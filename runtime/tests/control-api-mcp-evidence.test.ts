import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CONTROL_API_MCP_CATALOG_OPERATION_NAME, CONTROL_API_MCP_RUNTIME_OPERATION_NAME } from "@simulatorlife/autodev-core";

import { CONTROL_API_OPERATIONS_PATH } from "../src/control-api/operations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import {
    collectNativeTaskEvidence,
    GatewayCallObservations,
    mcpRuntimeServersFromGateway,
    nativeTaskCounts,
    publishedGatewayCallObservations,
    readMcpGatewayObservations
} from "../src/mcp/gateway-observations.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { ensurePrivateDirectory, privateWrite } from "../src/shared/private-service-files.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "m".repeat(64);
const OPERATOR_ACTOR = "mcp-evidence-operator";
const MCP_CATALOG_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`;
const MCP_RUNTIME_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_RUNTIME_OPERATION_NAME}`;

interface McpCatalogRecord {
    readonly name: string;
    readonly enabled: boolean | null;
    readonly transport: string;
    readonly declared: boolean;
    readonly roles: readonly string[];
}

type Call = (method: string, pathname: string) => Promise<{ status: number; body: Record<string, unknown> | null }>;

function request(method: string, url: string): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method,
        url,
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": OPERATOR_ACTOR
        }
    }) as unknown as IncomingMessage;
}

function harness(codexHome?: string): {
    readonly restore: () => void;
    readonly call: Call;
} {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;

    return {
        restore: () => {
            if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
            else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
            if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
            else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
        },
        call: async (method, pathname) => {
            const response = responseRecorder();
            await didHandleControlApiRequest(request(method, pathname), response, pathname, codexHome === undefined ? {} : { codexHome });
            let parsed: Record<string, unknown> | null = null;
            if (response.body) {
                try {
                    parsed = JSON.parse(response.body) as Record<string, unknown>;
                } catch {
                    parsed = null;
                }
            }
            const data =
                parsed?.ok === true && typeof parsed.data === "object" && parsed.data !== null ? (parsed.data as Record<string, unknown>) : parsed;
            return { status: response.statusCode, body: data };
        }
    };
}

async function readCatalog(call: Call): Promise<readonly McpCatalogRecord[]> {
    const read = await call("GET", MCP_CATALOG_OPERATION_PATH);
    const servers = read.body?.servers as McpCatalogRecord[] | undefined;
    assert.ok(servers, "the MCP catalog must carry its servers");
    return servers;
}

/**
A Codex home whose gateway directory exists, as an installed gateway's does.
*/
function gatewayHome(): { readonly codexHome: string; remove(): void } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-mcp-evidence-"));
    const codexHome = path.join(root, ".codex");
    ensurePrivateDirectory(codexHome);
    ensurePrivateDirectory(mcpGatewayDirectory(codexHome));
    return {
        codexHome,
        remove: () => rmSync(root, { recursive: true, force: true })
    };
}

const AT = new Date("2026-11-27T12:00:00.000Z");

test("the MCP catalog stays a configuration read and carries no runtime evidence", async () => {
    const h = harness();
    try {
        const read = await h.call("GET", MCP_CATALOG_OPERATION_PATH);
        assert.equal(read.status, 200);
        assert.equal(read.body?.schema, "autodev-control-mcps-v3");
        const servers = await readCatalog(h.call);
        assert.ok(servers.length > 0);
        // A declared server is not a reached server. The catalog says what each
        // server is, and says nothing about whether the Runtime has seen it, so
        // no row may carry an observation.
        for (const server of servers) {
            assert.equal("runtime" in server, false, `${server.name} must not carry runtime evidence`);
        }
    } finally {
        h.restore();
    }
});

test("the MCP runtime read reports unavailable observations when no gateway has published", async () => {
    const home = gatewayHome();
    const h = harness(home.codexHome);
    try {
        const read = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(read.status, 200);
        assert.equal(read.body?.schema, "autodev-control-mcp-runtime-v4");
        assert.equal(read.body?.source, "mcp-gateway");
        assert.equal(read.body?.publishedAt, null);
        assert.equal(read.body?.inFlight, null);
        assert.equal(read.body?.nativeTasks, null);
        assert.equal(read.body?.nativeTaskScopes, null);
        assert.equal(read.body?.commandScheduler, null);
        // No gateway has reported. Reporting an empty observation here would say
        // "agents reached no MCP server", which is a different claim from
        // "nothing could be asked".
        assert.equal(read.body?.observedServers, null);
        assert.equal(read.body?.health, null);
        assert.deepEqual(read.body?.servers, []);
    } finally {
        h.restore();
        home.remove();
    }
});

test("a running gateway that has served nothing is an observation of nothing", async () => {
    const home = gatewayHome();
    const ledger = publishedGatewayCallObservations(home.codexHome);
    const h = harness(home.codexHome);
    try {
        const read = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(read.body?.observedServers, 0);
        assert.deepEqual(read.body?.inFlight, { scopes: [], overflowCalls: 0 });
        assert.equal(typeof read.body?.publishedAt, "string");
        assert.deepEqual(read.body?.health, {
            ready: 0,
            error: 0,
            stale: 0,
            configured: 0,
            observed: 0
        });
    } finally {
        ledger.close();
        h.restore();
        home.remove();
    }
});

test("the MCP runtime read exposes pending first calls independently of completed history", async () => {
    const home = gatewayHome();
    const ledger = publishedGatewayCallObservations(home.codexHome, {
        delayMs: 0
    });
    const h = harness(home.codexHome);
    try {
        const identity = {
            server: "lsp",
            tool: "lsp_hover",
            role: "explorer",
            workspace: "owner/repository",
            sessionId: "session-1"
        };
        const first = ledger.observations.begin(identity);
        const second = ledger.observations.begin(identity);
        await delay(0);
        const active = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(active.status, 200);
        assert.equal(active.body?.observedServers, 0);
        assert.deepEqual(active.body?.servers, []);
        assert.deepEqual(active.body?.inFlight, {
            scopes: [{ ...identity, count: 2 }],
            overflowCalls: 0
        });
        first("ok");
        await delay(0);
        const partial = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(partial.body?.observedServers, 1);
        assert.deepEqual(partial.body?.inFlight, {
            scopes: [{ ...identity, count: 1 }],
            overflowCalls: 0
        });
        ledger.close();
        const stopped = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(stopped.body?.inFlight, null);
        assert.equal(stopped.body?.observedServers, 1);
        second("error");
    } finally {
        ledger.close();
        h.restore();
        home.remove();
    }
});

test("the MCP runtime read publishes the calls the gateway served", async () => {
    const home = gatewayHome();
    const at = new Date();
    const ledger = publishedGatewayCallObservations(home.codexHome, {
        delayMs: 0,
        now: () => at
    });
    const h = harness(home.codexHome);
    try {
        const call = { server: "lsp", tool: "lsp_goto_definition" } as const;
        ledger.observations.record({
            ...call,
            role: "worker",
            status: "ok",
            durationMs: 30
        });
        ledger.observations.record({
            ...call,
            role: "worker",
            status: "ok",
            durationMs: 50
        });
        ledger.observations.record({
            server: "context7",
            tool: "resolve-library-id",
            role: null,
            status: "error",
            durationMs: 10
        });
        // Allow the coalesced publication, without stopping the publisher.
        await delay(0);
        const read = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(read.status, 200);
        assert.equal(read.body?.observedServers, 2);
        assert.deepEqual(read.body?.health, {
            ready: 1,
            error: 1,
            stale: 0,
            configured: 0,
            observed: 0
        });
        assert.deepEqual(read.body?.servers, [
            {
                name: "context7",
                health: "error",
                lastSeenAt: at.toISOString(),
                lastStatus: "error",
                initAttempts: null,
                toolDiscoveryAttempts: null,
                failures: 1,
                toolCalls: 1,
                averageDurationMs: 10,
                // The call's admission verified no role, so none is claimed.
                roles: [],
                tools: [{ name: "resolve-library-id", count: 1, errors: 1 }]
            },
            {
                name: "lsp",
                health: "ready",
                lastSeenAt: at.toISOString(),
                lastStatus: "ok",
                initAttempts: null,
                toolDiscoveryAttempts: null,
                failures: 0,
                toolCalls: 2,
                averageDurationMs: 40,
                roles: [
                    {
                        role: "worker",
                        health: "ready",
                        lastSeenAt: at.toISOString(),
                        lastStatus: "ok"
                    }
                ],
                tools: [{ name: "lsp_goto_definition", count: 2, errors: 0 }]
            }
        ]);
        ledger.close();
        const stopped = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(stopped.body?.observedServers, 2);
        assert.deepEqual(stopped.body?.health, {
            ready: 0,
            error: 0,
            stale: 2,
            configured: 0,
            observed: 0
        });
    } finally {
        ledger.close();
        h.restore();
        home.remove();
    }
});

test("a ledger whose gateway has exited describes the past, not a server that is up", () => {
    const observations = new GatewayCallObservations({ now: () => AT });
    observations.record({
        server: "lsp",
        tool: "lsp_hover",
        role: "explorer",
        status: "ok",
        durationMs: 5
    });
    const [server] = mcpRuntimeServersFromGateway(observations.snapshot(), () => false, AT.getTime()) ?? [];
    assert.equal(server?.health, "stale");
    assert.equal(server?.roles[0]?.health, "stale");
    assert.equal(server?.toolCalls, 1);
});

test("freshness requires a running recent publisher, including when its PID is reused", () => {
    const observations = new GatewayCallObservations({ now: () => AT });
    const empty = observations.snapshot();
    const now = AT.getTime();
    assert.deepEqual(
        mcpRuntimeServersFromGateway(empty, () => true, now),
        []
    );
    assert.equal(
        mcpRuntimeServersFromGateway(empty, () => false, now),
        null
    );
    assert.equal(
        mcpRuntimeServersFromGateway(empty, () => true, now + 10_001),
        null
    );
    assert.equal(
        mcpRuntimeServersFromGateway(empty, () => true, now - 1),
        null
    );
    observations.record({
        server: "lsp",
        tool: "lsp_hover",
        role: "explorer",
        status: "ok",
        durationMs: 5
    });
    const snapshot = observations.snapshot();
    assert.equal(mcpRuntimeServersFromGateway(snapshot, () => true, now)?.[0]?.health, "ready");
    const stale = mcpRuntimeServersFromGateway(snapshot, () => true, now + 10_001)?.[0];
    assert.equal(stale?.health, "stale");
    assert.equal(stale?.toolCalls, 1);
    assert.equal(stale?.roles[0]?.health, "stale");
});

test("pending invocations are distinct from completed calls and settle exactly once", () => {
    const ledger = new GatewayCallObservations();
    const identity = {
        server: "lsp",
        tool: "lsp_hover",
        role: "explorer",
        workspace: "owner/repository",
        sessionId: "session-1"
    };
    const first = ledger.begin(identity);
    const second = ledger.begin(identity);
    const foreign = ledger.begin({ ...identity, sessionId: "session-2" });
    assert.equal(ledger.snapshot().servers.length, 0);
    assert.deepEqual(ledger.snapshot().inFlight, {
        scopes: [
            { ...identity, count: 2 },
            { ...identity, sessionId: "session-2", count: 1 }
        ],
        overflowCalls: 0
    });
    first("ok");
    first("error");
    assert.equal(ledger.snapshot().inFlight?.scopes[0]?.count, 1);
    assert.equal(ledger.snapshot().servers[0]?.calls, 1);
    foreign("error");
    second("ok");
    assert.deepEqual(ledger.snapshot().inFlight, {
        scopes: [],
        overflowCalls: 0
    });
    assert.equal(ledger.snapshot().servers[0]?.calls, 3);
    assert.equal(ledger.snapshot().servers[0]?.failures, 1);
});

test("pending invocation scope is bounded, validated and never silently dropped", () => {
    const ledger = new GatewayCallObservations();
    const identity = {
        server: "lsp",
        tool: "lsp_hover",
        role: "invalid role",
        workspace: "/private/path",
        sessionId: "https://private.example/session"
    };
    const first = ledger.begin(identity);
    assert.deepEqual(ledger.snapshot().inFlight?.scopes, [
        {
            server: "lsp",
            tool: "lsp_hover",
            role: null,
            workspace: null,
            sessionId: null,
            count: 1
        }
    ]);
    const ends = Array.from({ length: 1024 }, (_, index) => ledger.begin({ ...identity, sessionId: `fixture-${index}` }));
    assert.equal(ledger.snapshot().inFlight?.scopes.length, 1024);
    assert.equal(ledger.snapshot().inFlight?.overflowCalls, 1);
    assert.equal(ledger.snapshot("stopped").inFlight, null);
    first("ok");
    // A completion with an overflowed scope must not remove a tracked scope.
    ends[1023]?.("error");
    assert.equal(ledger.snapshot().inFlight?.scopes.length, 1023);
    assert.equal(ledger.snapshot().inFlight?.overflowCalls, 0);
    for (const end of ends) end("ok");
    assert.deepEqual(ledger.snapshot().inFlight, {
        scopes: [],
        overflowCalls: 0
    });
    assert.equal(ledger.snapshot().servers[0]?.calls, 1025);
    assert.equal(ledger.snapshot().servers[0]?.failures, 1);
});

test("the private reader does not expose stale pending invocation counts", async () => {
    const home = gatewayHome();
    let now = new Date();
    const ledger = publishedGatewayCallObservations(home.codexHome, {
        now: () => now,
        delayMs: 0,
        heartbeatMs: 10
    });
    try {
        const finish = ledger.observations.begin({
            server: "lsp",
            tool: "lsp_hover",
            role: "explorer",
            workspace: "owner/repository",
            sessionId: "session-1"
        });
        await delay(0);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.inFlight?.scopes.length, 1);
        now = new Date(0);
        await delay(30);
        assert.equal(ledger.observations.snapshot().inFlight?.scopes.length, 1);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.inFlight, null);
        finish("ok");
        ledger.close();
        const stopped = readMcpGatewayObservations(home.codexHome);
        assert.equal(stopped?.inFlight, null);
        assert.equal(stopped?.servers[0]?.calls, 1);
    } finally {
        ledger.close();
        home.remove();
    }
});

test("native Task attribution preserves totals at the scope limit and strips unverified labels", () => {
    const identity = {
        server: "lsp",
        tool: "hover",
        role: "invalid role",
        workspace: "/private/path",
        sessionId: "https://private.example/session"
    };
    const evidence = collectNativeTaskEvidence([
        { identity, status: "working" },
        { identity, status: "working" },
        ...Array.from({ length: 1024 }, (_, index) => ({
            identity: { ...identity, sessionId: `fixture-${index}` },
            status: "completed" as const
        })),
        { status: "uncertainBackends" }
    ]);
    assert.equal(evidence.counts.working, 2);
    assert.equal(evidence.counts.completed, 1024);
    assert.equal(evidence.counts.uncertainBackends, 1);
    assert.equal(evidence.attribution.scopes.length, 1024);
    assert.equal(evidence.attribution.overflowTasks, 1);
    assert.deepEqual(evidence.attribution.scopes[0], {
        server: "lsp",
        tool: "hover",
        role: null,
        workspace: null,
        sessionId: null,
        status: "working",
        count: 2
    });
    assert.equal(evidence.attribution.scopes.reduce((sum, scope) => sum + scope.count, 0) + evidence.attribution.overflowTasks, 1026);
});

test("inconsistent Task scope totals cannot be read as gateway evidence", () => {
    const home = gatewayHome();
    try {
        const observations = new GatewayCallObservations();
        const evidence = collectNativeTaskEvidence([
            {
                identity: {
                    server: "lsp",
                    tool: "hover",
                    role: null,
                    workspace: null,
                    sessionId: null
                },
                status: "working"
            }
        ]);
        const snapshot = observations.snapshot("running", evidence);
        const file = path.join(mcpGatewayDirectory(home.codexHome), "observations.json");
        privateWrite(file, JSON.stringify(snapshot));
        assert.ok(readMcpGatewayObservations(home.codexHome));
        privateWrite(
            file,
            JSON.stringify({
                ...snapshot,
                nativeTasks: { ...evidence.counts, working: 0 }
            })
        );
        assert.equal(readMcpGatewayObservations(home.codexHome), null);
        privateWrite(
            file,
            JSON.stringify({
                ...snapshot,
                nativeTaskScopes: null
            })
        );
        assert.equal(readMcpGatewayObservations(home.codexHome), null);
    } finally {
        home.remove();
    }
});

test("native Task pin evidence is independent of RPCs and becomes unavailable on stale or stopped publication", async () => {
    const home = gatewayHome();
    const h = harness(home.codexHome);
    let now = new Date();
    let evidence: ReturnType<typeof collectNativeTaskEvidence> | null = null;
    const ledger = publishedGatewayCallObservations(home.codexHome, {
        now: () => now,
        heartbeatMs: 10,
        nativeTasks: () => evidence
    });
    try {
        assert.equal(readMcpGatewayObservations(home.codexHome)?.nativeTasks, null);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.nativeTaskScopes, null);
        const initial = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(initial.status, 200);
        assert.equal(initial.body?.nativeTasks, null);
        assert.equal(initial.body?.nativeTaskScopes, null);
        const identity = {
            server: "lsp",
            tool: "hover",
            role: "explorer",
            workspace: "repository",
            sessionId: "session-1"
        };
        evidence = collectNativeTaskEvidence([
            { identity, status: "working" },
            { identity, status: "working" },
            { identity, status: "completed" },
            { identity, status: "terminal_unknown" },
            { status: "uncertainBackends" }
        ]);
        await delay(30);
        const active = readMcpGatewayObservations(home.codexHome);
        assert.deepEqual(active?.nativeTasks, {
            ...nativeTaskCounts(),
            working: 2,
            completed: 1,
            terminal_unknown: 1,
            uncertainBackends: 1
        });
        assert.deepEqual(active?.nativeTaskScopes, evidence.attribution);
        assert.deepEqual(active?.inFlight, { scopes: [], overflowCalls: 0 });
        const published = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.deepEqual(published.body?.nativeTasks, evidence.counts);
        assert.deepEqual(published.body?.nativeTaskScopes, evidence.attribution);
        assert.equal(published.body?.observedServers, 0);
        assert.deepEqual(published.body?.inFlight, {
            scopes: [],
            overflowCalls: 0
        });
        assert.equal(published.body?.publishedAt, active?.publishedAt);
        evidence = collectNativeTaskEvidence([]);
        await delay(30);
        assert.deepEqual(readMcpGatewayObservations(home.codexHome)?.nativeTasks, evidence.counts);
        const empty = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.deepEqual(empty.body?.nativeTasks, evidence.counts);
        assert.deepEqual(empty.body?.nativeTaskScopes, evidence.attribution);
        now = new Date(0);
        await delay(30);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.nativeTasks, null);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.nativeTaskScopes, null);
        const expired = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(expired.body?.nativeTasks, null);
        assert.equal(expired.body?.nativeTaskScopes, null);
        now = new Date();
        await delay(30);
        assert.deepEqual(readMcpGatewayObservations(home.codexHome)?.nativeTasks, evidence.counts);
        ledger.close();
        assert.equal(readMcpGatewayObservations(home.codexHome)?.nativeTasks, null);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.nativeTaskScopes, null);
        const stopped = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(stopped.body?.nativeTasks, null);
        assert.equal(stopped.body?.nativeTaskScopes, null);
    } finally {
        ledger.close();
        h.restore();
        home.remove();
    }
});

test("scheduler evidence is independently published and suppressed when stale or stopped", async () => {
    const home = gatewayHome();
    const h = harness(home.codexHome);
    let now = new Date();
    const counts = {
        activeExecutions: 1,
        activeSubscribers: 3,
        queuedRequests: 2,
        quarantinedWorkspaces: 0,
        executionStarts: 1,
        joinedRequests: 2
    };
    const ledger = publishedGatewayCallObservations(home.codexHome, {
        now: () => now,
        heartbeatMs: 10,
        commandScheduler: () => counts
    });
    try {
        const active = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.deepEqual(active.body?.commandScheduler, counts);
        assert.equal(active.body?.nativeTasks, null);
        assert.deepEqual(active.body?.inFlight, { scopes: [], overflowCalls: 0 });
        now = new Date(0);
        await delay(30);
        const expired = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(expired.body?.commandScheduler, null);
        now = new Date();
        await delay(30);
        assert.deepEqual((await h.call("GET", MCP_RUNTIME_OPERATION_PATH)).body?.commandScheduler, counts);
        ledger.close();
        assert.equal((await h.call("GET", MCP_RUNTIME_OPERATION_PATH)).body?.commandScheduler, null);
    } finally {
        ledger.close();
        h.restore();
        home.remove();
    }
});

test("an idle publisher renews its evidence and a stopped empty publisher is unavailable", async () => {
    const home = gatewayHome();
    const h = harness(home.codexHome);
    let now = Date.now();
    const ledger = publishedGatewayCallObservations(home.codexHome, {
        now: () => new Date(now),
        heartbeatMs: 10
    });
    try {
        const initial = readMcpGatewayObservations(home.codexHome);
        assert.ok(initial);
        now += 1;
        await delay(30);
        const renewed = readMcpGatewayObservations(home.codexHome);
        assert.equal(renewed?.publishedAt, new Date(now).toISOString());
        assert.equal(renewed?.startedAt, initial.startedAt);
        assert.deepEqual(renewed?.servers, []);
        ledger.close();
        const read = await h.call("GET", MCP_RUNTIME_OPERATION_PATH);
        assert.equal(read.body?.observedServers, null);
        assert.equal(read.body?.health, null);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.publisher, "stopped");
        now += 1;
        await delay(30);
        assert.equal(readMcpGatewayObservations(home.codexHome)?.publishedAt, renewed?.publishedAt);
    } finally {
        ledger.close();
        h.restore();
        home.remove();
    }
});
