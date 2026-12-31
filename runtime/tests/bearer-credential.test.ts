import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type ClientRequest, createServer, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH, type ControlApiActor } from "@simulatorlife/autodev-core";

import { agentActivity } from "../src/agents/agent-activity.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createBackendPoolHttpServer, type PoolHttpRoute } from "../src/mcp/chatgpt-backend-pool-http.ts";
import { startGitHubProxy } from "../src/mcp/commands-github-proxy.ts";
import { createAutoDevelopmentControlCli } from "../src/operations/control-api.ts";
import { RouterEventRecorder, setDefaultRouterEventRecorder } from "../src/router/events.ts";
import { RouterIngress } from "../src/router/ingress.ts";
import { RouterIngressSupervisor } from "../src/router/ingress-control.ts";
import { didHandleObservationRoute } from "../src/router/observation-routes.ts";
import { getDefaultUsageTracker, safePrivacyWorkspace } from "../src/router/usage.ts";
import { isExactBearerHeader, isExactBearerRequest, readExactAuthorizationHeader } from "../src/shared/bearer-credential.ts";
import { localAdmissionPaths, mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { NATIVE_SESSION_EVENTS_PATH } from "../src/shared/native-session-observation.ts";
import { SKILL_READ_EVENTS_PATH } from "../src/shared/skill-read-observation.ts";
import { withControlApiCredential } from "./support/control-api-harness.ts";

interface RawHttpResponse {
    readonly statusCode: number;
    readonly rawHeaders: string;
    readonly body: string;
    readonly raw: string;
}

function decodeChunkedBody(encoded: string): string {
    let cursor = 0;
    let decoded = "";
    while (cursor < encoded.length) {
        const lineEnd = encoded.indexOf("\r\n", cursor);
        if (lineEnd === -1) break;
        const size = Number.parseInt(encoded.slice(cursor, lineEnd).trim(), 16);
        if (size === 0 || !Number.isFinite(size)) break;
        const chunkStart = lineEnd + 2;
        decoded += encoded.slice(chunkStart, chunkStart + size);
        cursor = chunkStart + size + 2;
    }
    return decoded;
}

function sendRawHttpRequest(
    target: number | { readonly socketPath: string },
    options: {
        readonly method: string;
        readonly path: string;
        readonly headers?: readonly (readonly [string, string])[];
        readonly body?: string;
    }
): Promise<RawHttpResponse> {
    return new Promise((resolve, reject) => {
        const socket = connect(typeof target === "number" ? { host: "127.0.0.1", port: target } : { path: target.socketPath });
        const hostHeader = typeof target === "number" ? `127.0.0.1:${target}` : "localhost";
        const chunks: Buffer[] = [];
        socket.once("error", reject);
        socket.on("data", (chunk: Buffer) => {
            chunks.push(Buffer.from(chunk));
        });
        socket.once("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const separator = raw.indexOf("\r\n\r\n");
            assert.ok(separator > 0, `expected HTTP response header separator in: ${raw}`);
            const headerBlock = raw.slice(0, separator);
            const rawBody = raw.slice(separator + 4);
            const firstLineEnd = headerBlock.indexOf("\r\n");
            const statusLine = firstLineEnd === -1 ? headerBlock : headerBlock.slice(0, firstLineEnd);
            const match = /^HTTP\/1\.[01] (\d{3})\b/u.exec(statusLine);
            assert.ok(match?.[1], `expected HTTP status line, received: ${statusLine}`);
            const isChunked = /\r\ntransfer-encoding:\s*chunked\b/iu.test(headerBlock);
            resolve({
                statusCode: Number(match[1]),
                rawHeaders: headerBlock,
                body: isChunked ? decodeChunkedBody(rawBody) : rawBody,
                raw
            });
        });
        socket.once("connect", () => {
            const bodyBuffer = options.body === undefined ? null : Buffer.from(options.body, "utf8");
            const lines: Buffer[] = [
                Buffer.from(`${options.method} ${options.path} HTTP/1.1\r\n`, "utf8"),
                Buffer.from(`Host: ${hostHeader}\r\n`, "utf8"),
                Buffer.from("Connection: close\r\n", "utf8")
            ];
            const requestHeaders = options.headers ?? [];
            for (const [name, value] of requestHeaders) {
                lines.push(Buffer.from(`${name}: ${value}\r\n`, "utf8"));
            }
            if (bodyBuffer !== null) {
                lines.push(Buffer.from(`Content-Length: ${bodyBuffer.length}\r\n`, "utf8"));
            }
            lines.push(Buffer.from("\r\n", "utf8"));
            if (bodyBuffer !== null) {
                lines.push(bodyBuffer);
            }
            socket.end(Buffer.concat(lines));
        });
    });
}

async function closeServer(server: Server): Promise<void> {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
}

function syntheticRequest(options: {
    readonly headers?: Record<string, string | string[] | undefined>;
    readonly rawHeaders?: string[];
}): IncomingMessage {
    return {
        headers: options.headers ?? {},
        ...(options.rawHeaders && { rawHeaders: options.rawHeaders })
    } as unknown as IncomingMessage;
}

function createStubUpstream(
    onRequest: () => void
): (options: { readonly method: "GET" | "POST"; readonly path: string }, callback: (response: IncomingMessage) => void) => ClientRequest {
    return (_options, callback) => {
        onRequest();
        const stubRequest = {
            setTimeout: () => stubRequest,
            once: () => stubRequest,
            destroy: () => stubRequest,
            end: () => {
                queueMicrotask(() => {
                    const response = Object.assign(Readable.from([Buffer.from("advertised\n", "utf8")]), {
                        statusCode: 200,
                        headers: {
                            "content-type": "application/x-git-receive-pack-advertisement",
                            "content-length": String(Buffer.byteLength("advertised\n"))
                        }
                    }) as unknown as IncomingMessage;
                    callback(response);
                });
                return stubRequest;
            }
        } as unknown as ClientRequest;
        return stubRequest;
    };
}

function assertRedactedRefusal(response: RawHttpResponse, secrets: readonly string[]): void {
    assert.equal(response.statusCode, 401);
    for (const secret of secrets) {
        assert.equal(response.raw.includes(secret), false, "refusal response must not echo any credential");
    }
}

test("shared exact bearer primitive enforces strict scheme, ASCII token, length, and raw-header policies", () => {
    const token = "secret-token-0123456789abcdef";

    assert.equal(isExactBearerHeader(`Bearer ${token}`, token), true);
    assert.equal(isExactBearerHeader(undefined, token), false);
    assert.equal(isExactBearerHeader(null, token), false);
    assert.equal(isExactBearerHeader("", token), false);
    assert.equal(isExactBearerHeader("Bearer ", ""), false);
    assert.equal(isExactBearerHeader("Bearer café", "café"), false);

    // Malformed schemes
    assert.equal(isExactBearerHeader(`bearer ${token}`, token), false);
    assert.equal(isExactBearerHeader(`BEARER ${token}`, token), false);
    assert.equal(isExactBearerHeader(`Basic ${token}`, token), false);
    assert.equal(isExactBearerHeader("Bearer", token), false);
    assert.equal(isExactBearerHeader(token, token), false);

    // Whitespace
    assert.equal(isExactBearerHeader(` Bearer ${token}`, token), false);
    assert.equal(isExactBearerHeader(`Bearer  ${token}`, token), false);
    assert.equal(isExactBearerHeader(`Bearer\t${token}`, token), false);
    assert.equal(isExactBearerHeader(`Bearer ${token} `, token), false);
    assert.equal(isExactBearerHeader(`Bearer ${token}\t`, token), false);

    // Non-ASCII and length mismatch (including identical UTF-16 length with larger UTF-8 byte length)
    assert.equal(isExactBearerHeader(`Bearer é${token.slice(1)}`, token), false);
    assert.equal(isExactBearerHeader(`Bearer ${token.slice(0, -1)}`, token), false);
    assert.equal(isExactBearerHeader(`Bearer ${token}x`, token), false);
    assert.equal(isExactBearerHeader(`Bearer ${"x".repeat(token.length)}`, token), false);

    // Explicit header policies
    const parsedOnly = syntheticRequest({ headers: { authorization: `Bearer ${token}` } });
    assert.equal(readExactAuthorizationHeader(parsedOnly, { headerPolicy: "raw-headers-only" }), null);
    assert.equal(isExactBearerRequest(parsedOnly, token, { headerPolicy: "raw-headers-only" }), false);
    assert.equal(readExactAuthorizationHeader(parsedOnly, { headerPolicy: "raw-headers-or-parsed" }), `Bearer ${token}`);
    assert.equal(isExactBearerRequest(parsedOnly, token, { headerPolicy: "raw-headers-or-parsed" }), true);

    const duplicateParsed = syntheticRequest({ headers: { authorization: [`Bearer ${token}`, `Bearer ${token}`] } });
    assert.equal(readExactAuthorizationHeader(duplicateParsed, { headerPolicy: "raw-headers-or-parsed" }), null);

    const duplicateRaw = syntheticRequest({
        headers: { authorization: `Bearer ${token}` },
        rawHeaders: ["Authorization", `Bearer ${token}`, "authorization", `Bearer ${token}`]
    });
    assert.equal(readExactAuthorizationHeader(duplicateRaw, { headerPolicy: "raw-headers-only" }), null);
    assert.equal(readExactAuthorizationHeader(duplicateRaw, { headerPolicy: "raw-headers-or-parsed" }), null);
    assert.equal(isExactBearerRequest(duplicateRaw, token, { headerPolicy: "raw-headers-or-parsed" }), false);
});

test("backend pool local HTTP server enforces exact bearer credentials and rejects duplicates without leaking secrets", async (t) => {
    const tokenA = "pool-valid-token-aaaaaaaaaaaaaaaa";
    const tokenB = "pool-valid-token-bbbbbbbbbbbbbbbb";
    const presentedSentinel = "pool-presented-sentinel-secret-99";
    const resolveRoute = (): PoolHttpRoute | undefined => undefined;

    const poolA = await createBackendPoolHttpServer(tokenA, resolveRoute);
    t.after(() => closeServer(poolA.server));
    const poolB = await createBackendPoolHttpServer(tokenB, resolveRoute);
    t.after(() => closeServer(poolB.server));

    // Distinct valid credentials
    const okA = await sendRawHttpRequest(poolA.port, {
        method: "GET",
        path: "/readyz",
        headers: [["Authorization", `Bearer ${tokenA}`]]
    });
    assert.equal(okA.statusCode, 200);
    assert.equal(okA.body, "ok\n");

    const okB = await sendRawHttpRequest(poolB.port, {
        method: "GET",
        path: "/readyz",
        headers: [["Authorization", `Bearer ${tokenB}`]]
    });
    assert.equal(okB.statusCode, 200);
    assert.equal(okB.body, "ok\n");

    const crossA = await sendRawHttpRequest(poolA.port, {
        method: "GET",
        path: "/readyz",
        headers: [["Authorization", `Bearer ${tokenB}`]]
    });
    assertRedactedRefusal(crossA, [tokenA, tokenB]);

    const rejectedCases: readonly (readonly (readonly [string, string])[])[] = [
        [],
        [
            ["Authorization", `Bearer ${tokenA}`],
            ["Authorization", `Bearer ${tokenA}`]
        ],
        [
            ["Authorization", `Bearer ${tokenA}`],
            ["authorization", `Bearer ${presentedSentinel}`]
        ],
        [
            ["Authorization", `Bearer ${presentedSentinel}`],
            ["Authorization", `Bearer ${tokenA}`]
        ],
        [["Authorization", `bearer ${tokenA}`]],
        [["Authorization", `Basic ${tokenA}`]],
        [["Authorization", "Bearer"]],
        [["Authorization", `Bearer  ${tokenA}`]],
        [["Authorization", `Bearer\t${tokenA}`]],
        [["Authorization", `Bearer ${tokenA} extra`]],
        [["Authorization", `Bearer é${tokenA.slice(1)}`]],
        [["Authorization", `Bearer ${tokenA.slice(0, -1)}`]],
        [["Authorization", `Bearer ${tokenA}z`]],
        [["Authorization", `Bearer ${presentedSentinel}`]]
    ];

    for (const headers of rejectedCases) {
        const result = await sendRawHttpRequest(poolA.port, { method: "GET", path: "/readyz", headers });
        assertRedactedRefusal(result, [tokenA, tokenB, presentedSentinel]);
    }
});

test("GitHub proxy local HTTP server enforces exact raw-header bearer credentials without leaking secrets", async (t) => {
    const originToken = "ghp-origin-secret-token-do-not-leak";
    const presentedSentinel = "push-presented-sentinel-secret-88";
    let upstreamCallsA = 0;
    let upstreamCallsB = 0;

    const proxyA = await startGitHubProxy(
        { repository: { owner: "AutoDev", repository: "fixture-a" }, access: { operation: "push", branch: "feature-a" }, token: originToken },
        {
            requestUpstream: createStubUpstream(() => {
                upstreamCallsA += 1;
            })
        }
    );
    t.after(() => proxyA.close());

    const proxyB = await startGitHubProxy(
        { repository: { owner: "AutoDev", repository: "fixture-b" }, access: { operation: "push", branch: "feature-b" }, token: originToken },
        {
            requestUpstream: createStubUpstream(() => {
                upstreamCallsB += 1;
            })
        }
    );
    t.after(() => proxyB.close());

    const portA = Number(new URL(proxyA.endpoint).port);
    const portB = Number(new URL(proxyB.endpoint).port);
    const tokenA = proxyA.clientAuthorization.slice("Bearer ".length);
    const tokenB = proxyB.clientAuthorization.slice("Bearer ".length);
    const pathA = "/AutoDev/fixture-a.git/info/refs?service=git-receive-pack";
    const pathB = "/AutoDev/fixture-b.git/info/refs?service=git-receive-pack";

    const rejectedCases: readonly (readonly (readonly [string, string])[])[] = [
        [],
        [
            ["Authorization", `Bearer ${tokenA}`],
            ["Authorization", `Bearer ${tokenA}`]
        ],
        [
            ["Authorization", `Bearer ${tokenA}`],
            ["authorization", `Bearer ${presentedSentinel}`]
        ],
        [
            ["Authorization", `Bearer ${presentedSentinel}`],
            ["Authorization", `Bearer ${tokenA}`]
        ],
        [["Authorization", `Bearer ${tokenB}`]],
        [["Authorization", `bearer ${tokenA}`]],
        [["Authorization", `Basic ${tokenA}`]],
        [["Authorization", "Bearer"]],
        [["Authorization", `Bearer  ${tokenA}`]],
        [["Authorization", `Bearer\t${tokenA}`]],
        [["Authorization", `Bearer é${tokenA.slice(1)}`]],
        [["Authorization", `Bearer ${tokenA.slice(0, -1)}`]],
        [["Authorization", `Bearer ${tokenA}z`]],
        [["Authorization", `Bearer ${presentedSentinel}`]]
    ];

    for (const headers of rejectedCases) {
        const result = await sendRawHttpRequest(portA, { method: "GET", path: pathA, headers });
        assertRedactedRefusal(result, [tokenA, tokenB, originToken, presentedSentinel]);
    }
    assert.equal(upstreamCallsA, 0, "rejected requests must never reach upstream");

    const okA = await sendRawHttpRequest(portA, {
        method: "GET",
        path: pathA,
        headers: [["Authorization", `Bearer ${tokenA}`]]
    });
    assert.equal(okA.statusCode, 200);
    assert.equal(okA.body, "advertised\n");
    assert.equal(upstreamCallsA, 1);

    const okB = await sendRawHttpRequest(portB, {
        method: "GET",
        path: pathB,
        headers: [["Authorization", `Bearer ${tokenB}`]]
    });
    assert.equal(okB.statusCode, 200);
    assert.equal(okB.body, "advertised\n");
    assert.equal(upstreamCallsB, 1);
});

test("Control API local HTTP server rejects duplicate/malformed bearer headers and preserves actor and playtesting policies", async (t) => {
    const serviceToken = "control-service-secret-0123456789ab";
    const playtestToken = "playtest-service-secret-9876543210z";
    const presentedSentinel = "control-presented-sentinel-secret-7";
    const openApiPath = `${CONTROL_API_OPERATIONS_PATH}/openapi.json`;
    const playtestPath = `${CONTROL_API_OPERATIONS_PATH}/playtesting/runs`;

    const previousPlaytestToken = process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
    const previousPlaytestRole = process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
    process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN = playtestToken;
    process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE = "runner";
    t.after(() => {
        if (previousPlaytestToken === undefined) delete process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
        else process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN = previousPlaytestToken;
        if (previousPlaytestRole === undefined) delete process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
        else process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE = previousPlaytestRole;
    });

    const admittedActors: ControlApiActor[] = [];
    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        void didHandleControlApiRequest(request, response, pathname, {
            operationsCliFactory: (operationEnvironment, authenticatedActor) => {
                admittedActors.push(authenticatedActor);
                return createAutoDevelopmentControlCli({
                    environment: operationEnvironment,
                    operatorActor: authenticatedActor.role === "operator" ? authenticatedActor.actor : null
                });
            }
        }).catch(() => {
            if (!response.headersSent) response.writeHead(500).end();
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => closeServer(server));
    const port = (server.address() as AddressInfo).port;

    await withControlApiCredential(
        {
            token: serviceToken,
            operators: "operator-alice",
            viewers: "viewer-bob"
        },
        async () => {
            const rejectedCases: readonly (readonly (readonly [string, string])[])[] = [
                [["X-AutoDev-Actor", "operator-alice"]],
                [
                    ["Authorization", `Bearer ${serviceToken}`],
                    ["Authorization", `Bearer ${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer ${serviceToken}`],
                    ["authorization", `Bearer ${presentedSentinel}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer ${presentedSentinel}`],
                    ["Authorization", `Bearer ${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `bearer ${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Basic ${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", "Bearer"],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer  ${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer\t${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer é${serviceToken.slice(1)}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer ${serviceToken.slice(0, -1)}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer ${serviceToken}z`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer ${playtestToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ],
                [
                    ["Authorization", `Bearer ${presentedSentinel}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ]
            ];

            for (const headers of rejectedCases) {
                const result = await sendRawHttpRequest(port, { method: "GET", path: openApiPath, headers });
                assertRedactedRefusal(result, [serviceToken, playtestToken, presentedSentinel]);
                assert.equal(JSON.parse(result.body).error.code, "autodev_control_api_unauthorized");
            }

            // Duplicate playtesting service credential headers on playtesting operations path must also be refused
            const duplicatePlaytest = await sendRawHttpRequest(port, {
                method: "GET",
                path: playtestPath,
                headers: [
                    ["Authorization", `Bearer ${playtestToken}`],
                    ["Authorization", `Bearer ${playtestToken}`]
                ]
            });
            assertRedactedRefusal(duplicatePlaytest, [serviceToken, playtestToken]);

            // Actor and allowlist policies remain independent of bearer matching
            const missingActor = await sendRawHttpRequest(port, {
                method: "GET",
                path: openApiPath,
                headers: [["Authorization", `Bearer ${serviceToken}`]]
            });
            assert.equal(missingActor.statusCode, 401);
            assert.equal(JSON.parse(missingActor.body).error.code, "autodev_control_api_actor_missing");

            const forbiddenActor = await sendRawHttpRequest(port, {
                method: "GET",
                path: openApiPath,
                headers: [
                    ["Authorization", `Bearer ${serviceToken}`],
                    ["X-AutoDev-Actor", "mallory"]
                ]
            });
            assert.equal(forbiddenActor.statusCode, 403);
            assert.equal(JSON.parse(forbiddenActor.body).error.code, "autodev_control_api_actor_forbidden");

            assert.equal(admittedActors.length, 0);

            // Exact valid credential + allowed actor succeeds
            const ok = await sendRawHttpRequest(port, {
                method: "GET",
                path: openApiPath,
                headers: [
                    ["Authorization", `Bearer ${serviceToken}`],
                    ["X-AutoDev-Actor", "operator-alice"]
                ]
            });
            assert.equal(ok.statusCode, 200);
            assert.equal(admittedActors.length, 1);
            assert.equal(admittedActors[0]?.actor, "operator-alice");
            assert.equal(admittedActors[0]?.role, "operator");
        }
    );
});

test("local observation HTTP routes enforce exact raw-header bearer credentials and never record rejected observations", async (t) => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-obs-bearer-"));
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));
    const admissionKey = "a".repeat(64);
    const presentedSentinel = "b".repeat(64);
    const files = localAdmissionPaths(codexHome);
    mkdirSync(mcpGatewayDirectory(codexHome), { mode: 0o700 });
    writeFileSync(files.keyFile, admissionKey, { mode: 0o600 });
    writeFileSync(files.secretFile, "c".repeat(64), { mode: 0o600 });

    const recordedRouterEvents: unknown[] = [];
    const recordedLiveFeedEvents: unknown[] = [];
    setDefaultRouterEventRecorder(
        new RouterEventRecorder({
            logger: (event) => {
                recordedRouterEvents.push(event);
            }
        })
    );
    t.after(() => {
        agentActivity.reset();
        setDefaultRouterEventRecorder(null);
    });

    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        void didHandleObservationRoute(pathname, request, response, {
            codexHome,
            async readRequestBody(incoming) {
                const chunks: Buffer[] = [];
                for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
                return Buffer.concat(chunks).toString("utf8");
            },
            recordLiveFeedEvent(event) {
                recordedLiveFeedEvents.push(event);
            }
        }).catch(() => {
            if (!response.headersSent) response.writeHead(500).end();
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => closeServer(server));
    const port = (server.address() as AddressInfo).port;

    const workspace = "bearer-observation-fixture-workspace";
    const skillUses = () => getDefaultUsageTracker().usageTelemetry.byWorkspace[safePrivacyWorkspace(workspace)]?.skillUses ?? 0;
    const beforeSkillUses = skillUses();

    const nativePayload = JSON.stringify({
        client: "claude_code",
        sessionId: "bearer-obs-session-1",
        event: "prompt",
        model: "fixture-model",
        provider: "anthropic",
        workspace
    });
    const skillPayload = JSON.stringify({
        sessionId: "bearer-obs-session-1",
        eventId: `read:${"d".repeat(64)}`,
        skill: "orchestration",
        outcome: "read",
        role: "orchestrator",
        provider: null,
        model: "fixture-model",
        workspace
    });

    const rejectedCases: readonly (readonly (readonly [string, string])[])[] = [
        [],
        [
            ["Authorization", `Bearer ${admissionKey}`],
            ["Authorization", `Bearer ${admissionKey}`]
        ],
        [
            ["Authorization", `Bearer ${admissionKey}`],
            ["authorization", `Bearer ${presentedSentinel}`]
        ],
        [
            ["Authorization", `Bearer ${presentedSentinel}`],
            ["Authorization", `Bearer ${admissionKey}`]
        ],
        [["Authorization", `bearer ${admissionKey}`]],
        [["Authorization", `Basic ${admissionKey}`]],
        [["Authorization", "Bearer"]],
        [["Authorization", `Bearer  ${admissionKey}`]],
        [["Authorization", `Bearer\t${admissionKey}`]],
        [["Authorization", `Bearer ${admissionKey} extra`]],
        [["Authorization", `Bearer é${admissionKey.slice(1)}`]],
        [["Authorization", `Bearer ${admissionKey.slice(0, -1)}`]],
        [["Authorization", `Bearer ${admissionKey}z`]],
        [["Authorization", `Bearer ${presentedSentinel}`]]
    ];

    for (const headers of rejectedCases) {
        const nativeResult = await sendRawHttpRequest(port, {
            method: "POST",
            path: NATIVE_SESSION_EVENTS_PATH,
            headers: [["Content-Type", "application/json"], ...headers],
            body: nativePayload
        });
        assertRedactedRefusal(nativeResult, [admissionKey, presentedSentinel]);

        const skillResult = await sendRawHttpRequest(port, {
            method: "POST",
            path: SKILL_READ_EVENTS_PATH,
            headers: [["Content-Type", "application/json"], ...headers],
            body: skillPayload
        });
        assertRedactedRefusal(skillResult, [admissionKey, presentedSentinel]);
    }

    assert.equal(agentActivity.listLiveSessions().identitiesObserved.length, 0, "rejected requests must not record native sessions");
    assert.equal(recordedRouterEvents.length, 0, "rejected requests must not record router events");
    assert.equal(recordedLiveFeedEvents.length, 0, "rejected requests must not record live-feed skill events");
    assert.equal(skillUses(), beforeSkillUses, "rejected requests must not increment skill usage");

    const okNative = await sendRawHttpRequest(port, {
        method: "POST",
        path: NATIVE_SESSION_EVENTS_PATH,
        headers: [
            ["Content-Type", "application/json"],
            ["Authorization", `Bearer ${admissionKey}`]
        ],
        body: nativePayload
    });
    assert.equal(okNative.statusCode, 200);
    assert.deepEqual(JSON.parse(okNative.body), { accepted: true });
    assert.equal(agentActivity.listLiveSessions().identitiesObserved.length, 1);
    assert.equal(recordedRouterEvents.length, 1);

    const okSkill = await sendRawHttpRequest(port, {
        method: "POST",
        path: SKILL_READ_EVENTS_PATH,
        headers: [
            ["Content-Type", "application/json"],
            ["Authorization", `Bearer ${admissionKey}`]
        ],
        body: skillPayload
    });
    assert.equal(okSkill.statusCode, 200);
    assert.deepEqual(JSON.parse(okSkill.body), { accepted: true });
    assert.equal(recordedLiveFeedEvents.length, 1);
    assert.equal(skillUses(), beforeSkillUses + 1);
});

test("Router ingress control local HTTP socket enforces exact raw-header bearer credentials and preserves token-file rotation", async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-ing-bearer-"));
    chmodSync(directory, 0o700);
    const releases = path.join(directory, "releases");
    mkdirSync(releases, { mode: 0o700 });
    const controlSocket = path.join(directory, "control.sock");
    const tokenFile = path.join(directory, "control-token");
    const originalToken = "ingress-control-secret-0123456789abcdef";
    const presentedSentinel = "ingress-presented-sentinel-secret-99999";
    writeFileSync(tokenFile, originalToken, { mode: 0o600 });

    const ingress = new RouterIngress({
        readinessTimeoutMs: 5000,
        healthProbeTimeoutMs: 100,
        retirementDrainTimeoutMs: 300
    });
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket,
        releasesDirectory: releases,
        workerHealthCheckIntervalMs: null,
        sharedStateSocket: null
    });
    await supervisor.listen();
    await supervisor.startInitialWorker(null);
    t.after(async () => {
        try {
            await supervisor.close();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    const rejectedCases: readonly (readonly (readonly [string, string])[])[] = [
        [],
        [
            ["Authorization", `Bearer ${originalToken}`],
            ["Authorization", `Bearer ${originalToken}`]
        ],
        [
            ["Authorization", `Bearer ${originalToken}`],
            ["authorization", `Bearer ${presentedSentinel}`]
        ],
        [
            ["Authorization", `Bearer ${presentedSentinel}`],
            ["Authorization", `Bearer ${originalToken}`]
        ],
        [["Authorization", `bearer ${originalToken}`]],
        [["Authorization", `Basic ${originalToken}`]],
        [["Authorization", "Bearer"]],
        [["Authorization", `Bearer  ${originalToken}`]],
        [["Authorization", `Bearer\t${originalToken}`]],
        [["Authorization", `Bearer ${originalToken} extra`]],
        [["Authorization", `Bearer é${originalToken.slice(1)}`]],
        [["Authorization", `Bearer ${originalToken.slice(0, -1)}`]],
        [["Authorization", `Bearer ${originalToken}z`]],
        [["Authorization", `Bearer ${presentedSentinel}`]]
    ];

    for (const headers of rejectedCases) {
        const statusResult = await sendRawHttpRequest({ socketPath: controlSocket }, { method: "GET", path: "/v1/status", headers });
        assertRedactedRefusal(statusResult, [originalToken, presentedSentinel]);
        assert.deepEqual(JSON.parse(statusResult.body), { error: "unauthorized" });

        const rotateResult = await sendRawHttpRequest({ socketPath: controlSocket }, { method: "POST", path: "/v1/control-secret/rotate", headers });
        assertRedactedRefusal(rotateResult, [originalToken, presentedSentinel]);
        assert.deepEqual(JSON.parse(rotateResult.body), { error: "unauthorized" });
    }
    assert.equal(readFileSync(tokenFile, "utf8").trim(), originalToken, "rejected requests must never rotate the control token");

    const okStatus = await sendRawHttpRequest(
        { socketPath: controlSocket },
        { method: "GET", path: "/v1/status", headers: [["Authorization", `Bearer ${originalToken}`]] }
    );
    assert.equal(okStatus.statusCode, 200);

    const okRotate = await sendRawHttpRequest(
        { socketPath: controlSocket },
        { method: "POST", path: "/v1/control-secret/rotate", headers: [["Authorization", `Bearer ${originalToken}`]] }
    );
    assert.equal(okRotate.statusCode, 200);
    assert.deepEqual(JSON.parse(okRotate.body), { rotated: true });

    const rotatedToken = readFileSync(tokenFile, "utf8").trim();
    assert.notEqual(rotatedToken, originalToken);

    const staleTokenResult = await sendRawHttpRequest(
        { socketPath: controlSocket },
        { method: "GET", path: "/v1/status", headers: [["Authorization", `Bearer ${originalToken}`]] }
    );
    assertRedactedRefusal(staleTokenResult, [originalToken, rotatedToken]);

    const rotatedTokenResult = await sendRawHttpRequest(
        { socketPath: controlSocket },
        { method: "GET", path: "/v1/status", headers: [["Authorization", `Bearer ${rotatedToken}`]] }
    );
    assert.equal(rotatedTokenResult.statusCode, 200);
});
