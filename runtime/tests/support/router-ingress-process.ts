/**
A real ingress process owner with fixture workers: published releases, the
private control socket, and workers whose retirement replies can be faulted.
*/
import assert from "node:assert/strict";
import { chmod, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { startRouterIngressProcess } from "../../src/router/ingress-process.ts";
import type { HostPressureObservationOwner } from "../../src/shared/host-pressure/host-pressure-monitor.ts";

export const TOKEN = "isolated-ingress-management-secret-0123456789";

async function makeTestDirectoryWritable(directory: string): Promise<void> {
    let entries;
    try {
        entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    for (const entry of entries) if (entry.isDirectory()) await makeTestDirectoryWritable(path.join(directory, entry.name));
    await chmod(directory, 0o755);
}

export async function removeTestDirectory(directory: string): Promise<void> {
    await makeTestDirectoryWritable(directory);
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
}

/**
A worker fixture: answers readiness, echoes its generation, streams on
/stream, exits with code 3 on /crash, blocks its event loop on /stall (three
seconds, or its `ms` query), reports one running delegated execution on /hold
until /settle is called, and records SIGTERM beside itself.
*/
export type FixtureRetirementReply =
    "normal" | "missing" | "wrong_nonce" | "wrong_generation" | "stale_nonce" | "malformed" | "delay_ack" | "lost_ack" | "legacy";

function fixtureRetirementReply(mode: FixtureRetirementReply | undefined): string[] {
    switch (mode) {
        case "missing":
        case "legacy": {
            return ["    return;"];
        }
        case "wrong_nonce": {
            return [
                '    process.send?.({ type:"autodev-router-worker-retirement-result", generationId:id, nonce:"wrong", quiescent:true }); return;'
            ];
        }
        case "wrong_generation": {
            return [
                '    process.send?.({ type:"autodev-router-worker-retirement-result", generationId:id+"-foreign", nonce:message.nonce, quiescent:true }); return;'
            ];
        }
        case "stale_nonce": {
            return [
                '    if (lastProbeNonce) process.send?.({ type:"autodev-router-worker-retirement-result", generationId:id, nonce:lastProbeNonce, quiescent:true }); lastProbeNonce = message.nonce; return;'
            ];
        }
        case "malformed": {
            return [
                '    process.send?.({ type:"autodev-router-worker-retirement-result", generationId:id, nonce:message.nonce, quiescent:"true" }); return;'
            ];
        }
        case "lost_ack": {
            return [
                "    isFenced = true; closedByNonce = message.nonce;",
                '    writeFileSync(new URL("../../" + id + ".retirement-probe", import.meta.url), "closed");'
            ];
        }
        case "delay_ack": {
            return [
                "    if (activeExecutions === 0 && streams.size === 0) { isFenced = true; closedByNonce = message.nonce; }",
                '    writeFileSync(new URL("../../" + id + ".retirement-probe", import.meta.url), isFenced ? "closed" : "busy");',
                '    const reply = () => process.send?.({ type:"autodev-router-worker-retirement-result", generationId:id, nonce:message.nonce, quiescent:isFenced });',
                '    if (isFenced && !existsSync(new URL("../../" + id + ".allow-probe", import.meta.url))) {',
                '      const poll = setInterval(() => { if (existsSync(new URL("../../" + id + ".allow-probe", import.meta.url))) { clearInterval(poll); reply(); } }, 10);',
                "    } else { reply(); }"
            ];
        }
        default: {
            return [
                "    if (activeExecutions === 0 && streams.size === 0) { isFenced = true; closedByNonce = message.nonce; }",
                '    writeFileSync(new URL("../../" + id + ".retirement-probe", import.meta.url), isFenced ? "closed" : "busy");',
                '    process.send?.({ type:"autodev-router-worker-retirement-result", generationId:id, nonce:message.nonce, quiescent:isFenced });'
            ];
        }
    }
}

export function workerSource(
    options: { exitAfterReadiness?: boolean; startupDelayMs?: number; retirementProbe?: FixtureRetirementReply } = {}
): string {
    return [
        'import { createServer } from "node:http";',
        'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
        "const id = process.env.AUTODEV_ROUTER_WORKER_GENERATION;",
        "let activeExecutions = 0; let isFenced = false; let closedByNonce; let lastProbeNonce; let releaseAttempts = 0; let settlements = 0; const streams = new Set();",
        "const server = createServer((req, res) => {",
        '  if (isFenced) { res.writeHead(503); res.end("fenced"); return; }',
        '  if (req.url === "/health/readiness") {',
        '    res.setHeader("content-type", "application/json");',
        '    res.end(JSON.stringify({ status:"ready", router:"codex-model-router",',
        '      lifecycle:{ state:"ready", draining:false, changedAt:"fixture", activeResponseRequests:0 } }));',
        ...(options.exitAfterReadiness ? ["    setTimeout(() => process.exit(3), 50);"] : []),
        "    return;",
        "  }",
        '  if (req.url === "/v1/acp/sessions" && req.method === "POST") {',
        '    res.setHeader("x-autodev-session-id", req.headers["x-autodev-session-id"]);',
        '    res.setHeader("x-autodev-acp-settlement", String(++settlements));',
        "  }",
        '  if (req.url.startsWith("/v1/acp/sessions/") && req.method === "DELETE") {',
        '    res.setHeader("x-autodev-session-id", decodeURIComponent(req.url.slice("/v1/acp/sessions/".length)));',
        '    res.setHeader("x-autodev-session-ended", "1");',
        '    res.setHeader("x-autodev-acp-settlement", String(++settlements));',
        "  }",
        '  if (req.url === "/pid") { res.end(String(process.pid)); return; }',
        '  if (req.url === "/hold-before-report") {',
        '    activeExecutions = 1; writeFileSync(new URL("../../" + id + ".work-started", import.meta.url), "active");',
        "    res.end(String(server.address().port)); return;",
        "  }",
        '  if (req.url === "/hold" || req.url === "/settle") {',
        '    activeExecutions = req.url === "/hold" ? 1 : 0;',
        '    res.on("finish", () => process.send?.({ type:"autodev-router-worker-executions", generationId:id, activeExecutions }));',
        String.raw`    if (req.url === "/settle") for (const stream of streams) stream.end("data: terminal-result\n\n");`,
        "    res.end(String(server.address().port));",
        "    return;",
        "  }",
        '  if (req.url === "/crash") { process.exit(3); }',
        '  if (req.url.startsWith("/stall")) { const end = Date.now() + Number(new URL(req.url, "http://fixture").searchParams.get("ms") ?? 3000); while (Date.now() < end); res.end(id); return; }',
        '  if (req.url === "/stream") {',
        '    res.writeHead(200, { "content-type": "text/event-stream" });',
        String.raw`    res.write("data: " + id + "-first\n\n");`,
        '    streams.add(res); res.once("close", () => streams.delete(res));',
        "    return;",
        "  }",
        "  res.end(id);",
        "});",
        'server.listen(0, "127.0.0.1", () => {',
        options.startupDelayMs
            ? `  setTimeout(() => process.send?.({ type:"autodev-router-worker-listening", generationId:id, port:server.address().port, retirementProtocol:1 }), ${options.startupDelayMs});`
            : options.retirementProbe === "legacy"
              ? '  process.send?.({ type:"autodev-router-worker-listening", generationId:id, port:server.address().port });'
              : '  process.send?.({ type:"autodev-router-worker-listening", generationId:id, port:server.address().port, retirementProtocol:1 });',
        "});",
        'process.on("message", (message) => {',
        '  if (message?.type === "autodev-router-worker-retirement-probe" && message.generationId === id) {',
        ...fixtureRetirementReply(options.retirementProbe),
        "  }",
        '  if (message?.type === "autodev-router-worker-retirement-release" && message.generationId === id) {',
        ...(options.retirementProbe === "missing" || options.retirementProbe === "legacy"
            ? ["    return;"]
            : options.retirementProbe === "lost_ack"
              ? ['    writeFileSync(new URL("../../" + id + ".retirement-release", import.meta.url), String(++releaseAttempts));']
              : [
                    "    const reopened = !isFenced || closedByNonce === message.nonce;",
                    '    if (reopened) { isFenced = false; closedByNonce = undefined; writeFileSync(new URL("../../" + id + ".reopened", import.meta.url), "open"); }',
                    '    process.send?.({ type:"autodev-router-worker-retirement-release-result", generationId:id, nonce:message.nonce, reopened });'
                ]),
        "  }",
        '  if (message?.type === "autodev-router-worker-settle-idle-coordinators" && message.generationId === id) {',
        '    writeFileSync(new URL("../../" + id + ".settle-idle", import.meta.url), "asked");',
        "  }",
        '  if (message?.type === "autodev-xacpx-operator-recovery") {',
        '    process.send?.({ type:"autodev-xacpx-operator-recovery-result", id:message.id, ok:true, result:{ generationId:id, request:message.request } });',
        "  }",
        "});",
        "process.channel?.unref();",
        'process.on("SIGTERM", () => {',
        '  writeFileSync(new URL("../../" + id + ".sigterm", import.meta.url), "received");',
        '  if (id !== "generation-b") server.close();',
        "});"
    ].join("\n");
}

export async function startIngress(
    directory: string,
    releases: string,
    {
        drainMs = 750,
        executionCeilingMs,
        initial,
        hostPressure
    }: {
        drainMs?: number;
        executionCeilingMs?: number;
        initial?: { id: string; entry: string };
        hostPressure?: HostPressureObservationOwner;
    } = {}
) {
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, {
        mode: 0o600
    });
    const started = await startRouterIngressProcess(
        {
            AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: socket,
            AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
            AUTODEV_ROUTER_INGRESS_DRAIN_MS: String(drainMs),
            ...(executionCeilingMs !== undefined && { AUTODEV_ROUTER_INGRESS_EXECUTION_DRAIN_MS: String(executionCeilingMs) }),
            AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000",
            AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
            AUTODEV_ROUTER_INITIAL_GENERATION_ID: initial?.id,
            AUTODEV_ROUTER_INITIAL_WORKER_ENTRY: initial?.entry,
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0"
        },
        undefined,
        hostPressure
    );
    const address = started.ingress.server.address();
    assert.ok(address && typeof address !== "string");
    return {
        ...started,
        socket,
        base: "http://127.0.0.1:" + address.port
    };
}

export async function waitForStatus(
    socket: string,
    isMatchingStatus: (status: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
    const deadline = performance.now() + 10_000;
    do {
        const { body } = await controlRequest(socket, "GET", "/v1/status", TOKEN);
        if (isMatchingStatus(body)) return body;
        await delay(25);
    } while (performance.now() < deadline);
    return assert.fail("Ingress status never matched");
}

export function controlRequest(
    socketPath: string,
    method: string,
    pathname: string,
    token?: string,
    body?: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
        const contents = body === undefined ? undefined : JSON.stringify(body);
        const request = httpRequest(
            {
                socketPath,
                path: pathname,
                method,
                headers: {
                    ...(token && { authorization: "Bearer " + token }),
                    ...(contents && {
                        "content-type": "application/json",
                        "content-length": Buffer.byteLength(contents)
                    })
                }
            },
            async (response) => {
                const chunks: Buffer[] = [];
                try {
                    for await (const chunk of response) chunks.push(chunk as Buffer);
                    resolve({
                        status: response.statusCode ?? 0,
                        body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
                    });
                } catch (error) {
                    reject(error);
                }
            }
        );
        request.once("error", reject);
        request.end(contents);
    });
}

export async function waitForWorkerRetirement(socket: string, generationId: string): Promise<Record<string, unknown>> {
    const deadline = performance.now() + 10_000;
    do {
        const result = await controlRequest(socket, "GET", "/v1/generations/" + generationId + "/retirement", TOKEN);
        if (result.status === 200) return result.body;
        assert.equal(result.status, 202);
        await delay(25);
    } while (performance.now() < deadline);
    return assert.fail("Worker did not retire: " + generationId);
}
