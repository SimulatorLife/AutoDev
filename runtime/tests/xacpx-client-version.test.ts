/**
The client version a peer host reported when it opened a managed session.

The host names itself in the request it opens the session with, and the
build it runs beside that name. A delegated child inherits the host that
delegated it, so the whole delegation carries one client. The canonical pin
ledger keeps that origin evidence with its source, so a session that
rejoins after a restart carries the client its peer reported even though
that request is gone.
*/

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { didHandleAcpRoute } from "../src/xacpx/http.ts";
import { type PlanSessionRequest, XacpxSessionManager, type XacpxTurnEvent } from "../src/xacpx/manager.ts";
import { AcpPinLedgerPublisher, acpPinsFile } from "../src/xacpx/pin-ledger.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";

/**
A routing policy that knows which models the scripted provider offers, so a
turn is allocated without a live provider discovery.
*/
function seededRoutingPolicy(): RoutingPolicy {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: process.env
    });
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    return policy;
}

/**
An agent that answers the turn the manager drives.
*/
function scriptedAgent(launch: AcpProviderLaunchSpec): AgentApp {
    const config = acpAdapterSessionConfig(launch);
    return new AgentApp({ name: "client-version-agent" })
        .onRequest(AGENT_METHODS.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: { loadSession: false }
        }))
        .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: "acp-client-version-agent", configOptions: config.options() }))
        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
        .onRequest(AGENT_METHODS.session_prompt, async ({ client }) => {
            await client.notify("session/update", {
                sessionId: "acp-client-version-agent",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }
            });
            return { stopReason: "end_turn" };
        })
        .onRequest(AGENT_METHODS.session_close, async () => ({}));
}

async function withIsolatedAdmissionHome(run: () => Promise<void>): Promise<void> {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-client-version-home-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    ensureLocalAdmission(codexHome);
    try {
        await run();
    } finally {
        if (previousCodexHome === undefined) {
            delete process.env.CODEX_HOME;
        } else {
            process.env.CODEX_HOME = previousCodexHome;
        }
        rmSync(codexHome, { recursive: true, force: true });
    }
}

/**
Run the turns against a scripted agent and return the turn events they
produced.
*/
async function turnEvents(
    turns: readonly {
        readonly sessionId: string;
        readonly parentSessionId?: string;
        readonly clientSurface?: PlanSessionRequest["clientSurface"];
        readonly clientVersion?: string;
    }[]
): Promise<XacpxTurnEvent[]> {
    const events: XacpxTurnEvent[] = [];
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            eventSink: {
                emit: (event) => {
                    events.push(event);
                }
            },
            acpTransportFactory: (launch) => ({ target: scriptedAgent(launch) })
        });
        try {
            for (const turn of turns) {
                await manager.executeTurn({
                    sessionId: turn.sessionId,
                    role: "worker",
                    cwd: process.cwd(),
                    systemPrompt: "Worker",
                    promptOrTask: "do the work",
                    ...(turn.parentSessionId && { parentSessionId: turn.parentSessionId }),
                    ...(turn.clientSurface && { clientSurface: turn.clientSurface }),
                    ...(turn.clientVersion && { clientVersion: turn.clientVersion })
                });
            }
        } finally {
            await manager.closeAllSessions();
        }
    });
    return events;
}

/**
The response the managed ingress writes to: the parts of a server response
the ingress touches, and nothing else.
*/
function mockResponse(): ServerResponse {
    const listeners = new Map<string, Set<() => void>>();
    const response = {
        destroyed: false,
        headersSent: false,
        writableFinished: false,
        on(event: string, listener: () => void) {
            const registered = listeners.get(event) ?? new Set<() => void>();
            registered.add(listener);
            listeners.set(event, registered);
            return response;
        },
        once(event: string, listener: () => void) {
            const registered = listeners.get(event) ?? new Set<() => void>();
            registered.add(listener);
            listeners.set(event, registered);
            return response;
        },
        off(event: string, listener: () => void) {
            listeners.get(event)?.delete(listener);
            return response;
        },
        writeHead: () => response,
        end: () => {
            response.writableFinished = true;
            return response;
        },
        setHeader: () => response
    };
    return response as unknown as ServerResponse;
}

/**
The plan request the managed ingress builds from the peer's own request.
*/
async function ingressPlanRequest(headers: Record<string, string>): Promise<PlanSessionRequest | null> {
    const captured: PlanSessionRequest[] = [];
    const manager = new XacpxSessionManager({});
    manager.executeTurn = (async (request: PlanSessionRequest) => {
        captured.push(request);
        return { session: { sessionId: "ingress-session" } } as unknown as Awaited<ReturnType<XacpxSessionManager["executeTurn"]>>;
    }) as XacpxSessionManager["executeTurn"];
    const body = JSON.stringify({ role: "worker", cwd: "/tmp/repo", promptOrTask: "do the work" });
    const request = Object.assign(Readable.from([body]), {
        method: "POST",
        headers: { "content-type": "application/json", ...headers }
    }) as unknown as IncomingMessage;
    const response = mockResponse();
    await didHandleAcpRoute(request, response, "/v1/acp/sessions", manager);
    return captured[0] ?? null;
}

test("the managed ingress reads the client and its build from the peer's own request", async () => {
    const plan = await ingressPlanRequest({
        originator: "codex_cli_rs",
        "user-agent": "codex_cli_rs/0.171.0 (Mac OS 26.5.0; arm64) xterm"
    });
    assert.equal(plan?.clientSurface, "codex_cli");
    assert.equal(plan?.clientVersion, "0.171.0");

    // The Codex app drives `codex app-server`, whose `initialize`
    // contract carries the app's `clientInfo.version`; the app-server
    // presents that build beside the app's own identifier, while the build
    // after the product token is the Codex core the app embeds.
    const app = await ingressPlanRequest({
        originator: "Codex Desktop",
        "user-agent": "Codex Desktop/0.178.0-alpha.5 (Mac OS 26.5.0; arm64) unknown (Codex Desktop; 26.1212.42035)"
    });
    assert.equal(app?.clientSurface, "codex_desktop");
    assert.equal(app?.clientVersion, "26.1212.42035");

    // The core's build is the core's: without the app's own build beside its
    // identifier the app reports no client build at all.
    const coreOnly = await ingressPlanRequest({
        originator: "Codex Desktop",
        "user-agent": "Codex Desktop/0.178.0-alpha.5 (Mac OS 26.5.0; arm64) unknown"
    });
    assert.equal(coreOnly?.clientSurface, "codex_desktop");
    assert.equal(coreOnly?.clientVersion, null);

    // A browser chat names no client build of its own, and an unrecognised
    // product is an observed client AutoDev cannot place, never a guess.
    const browser = await ingressPlanRequest({ "user-agent": "Mozilla/5.0 (Macintosh)" });
    assert.equal(browser?.clientSurface, "other");
    assert.equal(browser?.clientVersion, null);
});

test("a restarted Runtime restores the client origin its peer reported", async () => {
    const restored: XacpxTurnEvent[] = [];
    let persisted: ReturnType<AcpPinLedgerPublisher["clientOrigin"]> = null;
    await withIsolatedAdmissionHome(async () => {
        const ledgerFile = acpPinsFile(process.env.CODEX_HOME ?? "");
        const firstLedger = new AcpPinLedgerPublisher(() => ledgerFile);
        const first = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            pinLedger: firstLedger,
            acpTransportFactory: (launch) => ({ target: scriptedAgent(launch) })
        });
        try {
            await first.executeTurn({
                sessionId: "restored-parent",
                role: "worker",
                cwd: process.cwd(),
                systemPrompt: "Worker",
                promptOrTask: "do the work",
                clientSurface: "codex_cli",
                clientVersion: "0.171.0"
            });
            await first.executeTurn({
                sessionId: "restored-child",
                role: "worker",
                cwd: process.cwd(),
                systemPrompt: "Worker",
                promptOrTask: "do the delegated work",
                parentSessionId: "restored-parent"
            });
        } finally {
            await first.closeAllSessions();
        }
        // The canonical pin ledger keeps the origin evidence with the source
        // the peer reported it from, not just a version string.
        persisted = firstLedger.clientOrigin("restored-child");

        // A restarted Runtime over the same ledger: the peer's request is
        // gone, and the evidence it left behind is not.
        const second = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            pinLedger: new AcpPinLedgerPublisher(() => ledgerFile),
            eventSink: {
                emit: (event) => {
                    restored.push(event);
                }
            },
            acpTransportFactory: (launch) => ({ target: scriptedAgent(launch) })
        });
        try {
            await second.executeTurn({
                sessionId: "restored-parent",
                role: "worker",
                cwd: process.cwd(),
                systemPrompt: "Worker",
                promptOrTask: "do the work again"
            });
            await second.executeTurn({
                sessionId: "restored-child",
                role: "worker",
                cwd: process.cwd(),
                systemPrompt: "Worker",
                promptOrTask: "do the delegated work again",
                parentSessionId: "restored-parent"
            });
        } finally {
            await second.closeAllSessions();
        }
    });

    assert.deepEqual(persisted, {
        clientSurface: "codex_cli",
        clientVersion: { version: "0.171.0", source: "http_user_agent", surface: "codex_cli" }
    });
    const parent = restored.find((event) => event.type === "turn_started" && event.sessionId === "restored-parent");
    assert.equal(parent?.clientSurface, "codex_cli");
    assert.equal(parent?.clientVersion, "0.171.0");
    const child = restored.find((event) => event.type === "turn_started" && event.sessionId === "restored-child");
    assert.equal(child?.clientSurface, "codex_cli");
    assert.equal(child?.clientVersion, "0.171.0");
});

test("a restored pin ignores a version reported by another client surface", async () => {
    const events: XacpxTurnEvent[] = [];
    let persisted: ReturnType<AcpPinLedgerPublisher["clientOrigin"]> = null;
    await withIsolatedAdmissionHome(async () => {
        const ledgerFile = acpPinsFile(process.env.CODEX_HOME ?? "");
        const initialLedger = new AcpPinLedgerPublisher(() => ledgerFile);
        initialLedger.recordPin({
            sessionId: "mismatched-pin-origin",
            parentSessionId: null,
            role: "worker",
            provider: "claude",
            model: "sonnet",
            reasoningEffort: null,
            transport: "acp",
            cwd: process.cwd(),
            createdAt: "2026-09-18T21:18:00.000Z",
            clientSurface: "codex_desktop",
            clientVersion: { version: "26.1212.42035", source: "http_user_agent", surface: "codex_desktop" }
        });

        const ledger = JSON.parse(readFileSync(ledgerFile, "utf8")) as {
            pins: { sessionId: string; clientVersion?: { surface?: string } }[];
        };
        const pin = ledger.pins.find((entry) => entry.sessionId === "mismatched-pin-origin");
        assert.ok(pin?.clientVersion);
        pin.clientVersion.surface = "codex_vscode";
        writeFileSync(ledgerFile, `${JSON.stringify(ledger)}\n`);

        const restoredLedger = new AcpPinLedgerPublisher(() => ledgerFile);
        const manager = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            pinLedger: restoredLedger,
            eventSink: {
                emit: (event) => {
                    events.push(event);
                }
            },
            acpTransportFactory: (launch) => ({ target: scriptedAgent(launch) })
        });
        try {
            await manager.executeTurn({
                sessionId: "mismatched-pin-origin",
                role: "worker",
                cwd: process.cwd(),
                systemPrompt: "Worker",
                promptOrTask: "continue the work"
            });
        } finally {
            await manager.closeAllSessions();
        }
        persisted = restoredLedger.clientOrigin("mismatched-pin-origin");
    });

    const started = events.find((event) => event.type === "turn_started");
    assert.equal(started?.clientSurface, "codex_desktop");
    assert.equal(started?.clientVersion, null);
    assert.deepEqual(persisted, { clientSurface: "codex_desktop" });
});

test("a managed session carries the build the peer host reported about itself", async () => {
    const events = await turnEvents([{ sessionId: "client-version-parent", clientSurface: "codex_cli", clientVersion: "0.171.0" }]);
    const started = events.find((event) => event.type === "turn_started");
    assert.equal(started?.clientSurface, "codex_cli");
    assert.equal(started?.clientVersion, "0.171.0");
});

test("a delegated child inherits the client version of the session that delegated it", async () => {
    const events = await turnEvents([
        { sessionId: "client-version-parent", clientSurface: "codex_cli", clientVersion: "0.171.0" },
        { sessionId: "client-version-child", parentSessionId: "client-version-parent" }
    ]);
    const child = events.find((event) => event.type === "turn_started" && event.sessionId === "client-version-child");
    assert.equal(child?.clientSurface, "codex_cli");
    assert.equal(child?.clientVersion, "0.171.0");
});

test("a delegated child does not inherit a version from a different client surface", async () => {
    const events = await turnEvents([
        { sessionId: "client-version-desktop-parent", clientSurface: "codex_desktop", clientVersion: "26.1212.42035" },
        { sessionId: "client-version-ide-child", parentSessionId: "client-version-desktop-parent", clientSurface: "codex_vscode" }
    ]);
    const child = events.find((event) => event.type === "turn_started" && event.sessionId === "client-version-ide-child");
    assert.equal(child?.clientSurface, "codex_vscode");
    assert.equal(child?.clientVersion, null);
});

test("a reused session does not pair a later client version with its original surface", async () => {
    const events = await turnEvents([
        { sessionId: "client-version-reused", clientSurface: "codex_desktop" },
        { sessionId: "client-version-reused", clientSurface: "codex_vscode", clientVersion: "1.99.0" }
    ]);
    const turns = events.filter((event) => event.type === "turn_started" && event.sessionId === "client-version-reused");
    assert.equal(turns[1]?.clientSurface, "codex_desktop");
    assert.equal(turns[1]?.clientVersion, null);
});

test("a session whose host reported no build carries no client version", async () => {
    const events = await turnEvents([
        { sessionId: "client-version-unreported", clientSurface: "codex_desktop" },
        { sessionId: "client-version-unreported-child", parentSessionId: "client-version-unreported" }
    ]);
    const started = events.find((event) => event.type === "turn_started" && event.sessionId === "client-version-unreported");
    assert.equal(started?.clientSurface, "codex_desktop");
    assert.equal(started?.clientVersion, null);
    const child = events.find((event) => event.type === "turn_started" && event.sessionId === "client-version-unreported-child");
    assert.equal(child?.clientVersion, null);
});
