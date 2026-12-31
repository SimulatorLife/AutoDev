import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
    type RetirementProof,
    type RouterGenerationEndpoint,
    RouterIngress,
    type RouterIngressEvent,
    SESSION_GENERATION_LOST,
    SESSION_RETIREMENT_PENDING
} from "../src/router/ingress.ts";
import type { XacpxCheckpointSuccession } from "../src/shared/xacpx-recovery-contract.ts";
import {
    hasXacpxCoordinatorJournal,
    openXacpxCoordinatorJournal,
    readXacpxCheckpointSuccession,
    xacpxCheckpointRequiredVersion
} from "../src/xacpx/coordinator-journal.ts";

async function worker(
    id: string,
    options: { ready?: boolean; token?: string } = {}
): Promise<{
    server: Server;
    endpoint: RouterGenerationEndpoint;
    finishStreams: () => void;
}> {
    const streams = new Set<ServerResponse>();
    const server = createServer((request, response) => {
        if (request.url === "/health/readiness") {
            response.writeHead(options.ready === false ? 503 : 200, {
                "content-type": "application/json"
            });
            response.end(
                JSON.stringify({
                    status: options.ready === false ? "draining" : "ready",
                    router: "codex-model-router",
                    lifecycle: {
                        state: options.ready === false ? "draining" : "ready",
                        draining: options.ready === false,
                        changedAt: "2026-11-16T00:00:00.000Z",
                        activeResponseRequests: 0
                    }
                })
            );
            return;
        }
        if (options.token && request.headers.authorization !== "Bearer " + options.token) {
            response.writeHead(401);
            response.end("unauthorized");
            return;
        }
        if (request.url === "/headers") {
            response.writeHead(200, {
                connection: "close, X-Worker-Hop",
                "x-worker-hop": "private",
                "proxy-authenticate": "Basic realm=worker",
                "proxy-authorization": "private",
                "proxy-connection": "private",
                te: "trailers",
                trailer: "X-Worker-Trailer",
                upgrade: "private",
                "x-end-to-end": "preserved"
            });
            response.write(JSON.stringify(request.headers));
            response.addTrailers({ "X-Worker-Trailer": "private" });
            response.end();
            return;
        }
        if (request.url === "/stall") {
            return;
        }
        if (request.url === "/stream") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write("data: " + id + "-first\n\n");
            streams.add(response);
            response.once("close", () => streams.delete(response));
            return;
        }
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
        });
        request.on("end", () => {
            response.setHeader("x-worker", id);
            response.setHeader("x-seen-request-id", String(request.headers["x-request-id"] ?? ""));
            response.end(Buffer.concat(chunks).toString() || id);
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
        server,
        endpoint: { id, host: "127.0.0.1", port: address.port },
        finishStreams: () => {
            for (const response of streams) response.end("data: " + id + "-done\n\n");
        }
    };
}

function activateTestGeneration(ingress: RouterIngress, endpoint: RouterGenerationEndpoint): Promise<string | null> {
    return ingress.activateGeneration(endpoint, undefined, async () => {
        const state = ingress.getStatus().generations.find((generation) => generation.id === endpoint.id);
        return state?.inFlight === 0 && state.activeExecutions === 0 ? "confirmed" : "open";
    });
}

async function close(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("only proven empty XACPX coordinators re-register after generation or ingress loss", async (t) => {
    const temporaryDirectory = tmpdir();
    const root = realpathSync(mkdtempSync(path.join(temporaryDirectory, "autodev-idle-xacpx-")));
    const workspace = path.join(root, "workspace");
    const foreign = path.join(root, "foreign");
    const history = path.join(root, "history");
    mkdirSync(workspace);
    mkdirSync(foreign);
    const previous = await worker("previous");
    const successor = await worker("successor");
    const ingress = new RouterIngress();
    ingress.openSessionHistory(history);
    t.after(async () => {
        await Promise.all([close(previous.server), close(successor.server)]);
        rmSync(root, { recursive: true, force: true });
    });
    const register = (owner: RouterIngress, session: string, cwd = workspace) =>
        owner.admitXacpxRequest(session, false, {
            registrationWorkspace: cwd,
            readOnly: false
        });
    const admitted = (result: ReturnType<RouterIngress["admitXacpxRequest"]>, id: string) => {
        assert.ok(result && typeof result !== "symbol");
        assert.equal(result.generationId, id);
        result.finish();
    };
    try {
        await activateTestGeneration(ingress, previous.endpoint);
        admitted(register(ingress, "idle"), "previous");
        admitted(ingress.admitXacpxRequest("idle", false, { readOnly: true }), "previous");
        admitted(register(ingress, "dirty"), "previous");
        admitted(ingress.admitXacpxRequest("dirty", false, { readOnly: false }), "previous");
        // A subsequent registration must not erase evidence of possible work.
        admitted(register(ingress, "dirty"), "previous");
        admitted(ingress.admitXacpxRequest("legacy", false), "previous");
        const heldWith = (readSuccession: (session: string) => XacpxCheckpointSuccession | null) =>
            Object.fromEntries(ingress.activeOwnership(readSuccession).heldCoordinators);
        assert.deepEqual(
            heldWith(() => null),
            { dirty: { isSettling: false }, legacy: { isSettling: false } },
            "only the proven empty coordinator survives a replacement"
        );
        assert.deepEqual(
            heldWith((session) => (session === "idle" ? "settling" : session === "dirty" ? "restorable" : "inherited")),
            { idle: { isSettling: true } },
            "an existing journal outranks the empty-session evidence, and a final hold passes to the successor"
        );
        ingress.failGeneration("previous");
        await activateTestGeneration(ingress, successor.endpoint);
        assert.equal(register(ingress, "idle", foreign), SESSION_GENERATION_LOST);
        assert.equal(ingress.admitXacpxRequest("idle", false, { readOnly: true }), SESSION_GENERATION_LOST);
        assert.equal(register(ingress, "dirty"), SESSION_GENERATION_LOST);
        assert.equal(
            ingress.admitXacpxRequest("dirty", false, {
                registrationWorkspace: workspace,
                readOnly: false,
                checkpointAvailable: true,
                journalExists: true
            }),
            SESSION_GENERATION_LOST,
            "a legacy successor cannot restore a journal"
        );
        assert.equal(register(ingress, "legacy"), SESSION_GENERATION_LOST);
        admitted(register(ingress, "idle"), "successor");
    } finally {
        ingress.closeSessionHistory();
    }
    const restarted = new RouterIngress();
    restarted.openSessionHistory(history);
    try {
        await activateTestGeneration(restarted, {
            ...successor.endpoint,
            xacpxJournalVersion: 1
        });
        // The legacy idle marker cannot override a managed journal that is
        // corrupt, inaccessible, bound to another workspace, or still leased.
        assert.equal(
            restarted.admitXacpxRequest("idle", false, {
                registrationWorkspace: workspace,
                readOnly: false,
                checkpointAvailable: false,
                journalExists: true
            }),
            SESSION_GENERATION_LOST
        );
        assert.equal(
            restarted.admitXacpxRequest("idle", false, { readOnly: true }),
            SESSION_GENERATION_LOST,
            "a rejected registration must not pin the successor"
        );
        admitted(
            restarted.admitXacpxRequest("idle", false, {
                registrationWorkspace: workspace,
                readOnly: false,
                checkpointAvailable: true,
                journalExists: true
            }),
            "successor"
        );
        // A journal may also survive an acknowledged close (which removes
        // the affinity claim). Use a real checkpoint and directory lease to
        // verify that no owner can be claimed until its predecessor settles.
        const journalRoot = path.join(root, "journals");
        const journal = openXacpxCoordinatorJournal(journalRoot, "closed", workspace);
        const registration = (cwd: string) =>
            restarted.admitXacpxRequest("closed", false, {
                registrationWorkspace: cwd,
                readOnly: false,
                journalExists: hasXacpxCoordinatorJournal(journalRoot, "closed"),
                checkpointAvailable: xacpxCheckpointRequiredVersion(journalRoot, "closed", cwd) !== null
            });
        try {
            const checkpoint = {
                version: 1 as const,
                coordinatorSession: "closed",
                workspaceRoot: workspace,
                createdAt: new Date().toISOString(),
                tasks: [],
                groups: [],
                peers: []
            };
            assert.equal(readXacpxCheckpointSuccession(journalRoot, "closed"), "unverifiable", "a journal without a checkpoint proves nothing");
            journal.save({ ...checkpoint, mayHaveExecuted: true });
            assert.equal(readXacpxCheckpointSuccession(journalRoot, "closed"), "unverifiable", "possible execution without receipts is unresolved");
            journal.save({ ...checkpoint, mayHaveExecuted: false });
            assert.equal(readXacpxCheckpointSuccession(journalRoot, "closed"), "restorable", "the live owner's lease does not hide its evidence");
            assert.equal(registration(workspace), SESSION_GENERATION_LOST);
            assert.equal(
                restarted.admitXacpxRequest("closed", false, {
                    readOnly: true,
                    journalExists: true
                }),
                SESSION_GENERATION_LOST
            );
        } finally {
            journal.close();
        }
        assert.equal(registration(foreign), SESSION_GENERATION_LOST);
        admitted(registration(workspace), "successor");
        assert.equal(register(restarted, "dirty"), SESSION_GENERATION_LOST);
        assert.equal(
            restarted.admitXacpxRequest("dirty", false, {
                registrationWorkspace: workspace,
                readOnly: false,
                checkpointAvailable: true,
                checkpointVersion: 2,
                journalExists: true
            }),
            SESSION_GENERATION_LOST,
            "a v1 rollback worker cannot restore receipt-aware journals"
        );
        admitted(
            restarted.admitXacpxRequest("dirty", false, {
                registrationWorkspace: workspace,
                readOnly: false,
                checkpointAvailable: true,
                checkpointVersion: 1,
                journalExists: true
            }),
            "successor"
        );
        admitted(restarted.admitXacpxRequest("idle", false, { readOnly: false }), "successor");
        restarted.failGeneration("successor");
        await activateTestGeneration(restarted, previous.endpoint);
        assert.equal(register(restarted, "idle"), SESSION_GENERATION_LOST);
    } finally {
        restarted.closeSessionHistory();
    }
});

test("ingress readiness reflects its last active worker health observation without dropping affinity", async () => {
    const ingress = new RouterIngress();
    const health = { ready: true };
    const current = await worker("current", health);
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, current.endpoint);
        assert.equal((await fetch(base + "/_autodev/ingress/readiness")).status, 200);
        health.ready = false;
        assert.equal(await ingress.probeGenerationReadiness("current"), false);
        assert.equal(ingress.getStatus().activeGenerationId, "current");
        assert.equal(ingress.getStatus().ready, false);
        assert.equal((await fetch(base + "/_autodev/ingress/readiness")).status, 503);
        assert.equal(await (await fetch(base + "/")).text(), "current", "unready does not unpin or kill a worker");
        health.ready = true;
        assert.equal(await ingress.probeGenerationReadiness("current"), true);
        assert.equal((await fetch(base + "/_autodev/ingress/readiness")).status, 200);
    } finally {
        await Promise.all([close(ingress.server), close(current.server)]);
    }
});

test("failed successor never replaces the active generation", async () => {
    const ingress = new RouterIngress();
    const current = await worker("current");
    const failed = await worker("failed", { ready: false });
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        assert.equal((await fetch(base + "/_autodev/ingress/readiness")).status, 503);
        assert.equal(await activateTestGeneration(ingress, current.endpoint), null);
        await assert.rejects(activateTestGeneration(ingress, failed.endpoint), /not ready/);
        assert.equal(ingress.getStatus().activeGenerationId, "current");
        const response = await fetch(base + "/");
        assert.equal(response.headers.get("x-worker"), "current");
        assert.equal(await response.text(), "current");
    } finally {
        await Promise.all([close(ingress.server), close(current.server), close(failed.server)]);
    }
});

test("cutover preserves established SSE and waits for safe retirement", async () => {
    const events: RouterIngressEvent[] = [];
    const ingress = new RouterIngress({
        onEvent: (event) => {
            events.push(event);
        }
    });
    const previous = await worker("previous");
    const successor = await worker("successor");
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, previous.endpoint);
        const stream = await fetch(base + "/stream");
        assert.equal(stream.status, 200);
        const reader = stream.body!.getReader();
        assert.match(new TextDecoder().decode((await reader.read()).value), /previous-first/);
        assert.equal(await activateTestGeneration(ingress, successor.endpoint), "previous");
        assert.deepEqual(
            ingress.getStatus().generations.find((entry) => entry.id === "previous"),
            { id: "previous", state: "retiring", inFlight: 1, activeExecutions: 0 }
        );
        const next = await fetch(base + "/", {
            method: "POST",
            headers: {
                "x-request-id": "known-request",
                authorization: "Bearer token"
            },
            body: "posted-body"
        });
        assert.equal(next.headers.get("x-worker"), "successor");
        assert.equal(next.headers.get("x-seen-request-id"), "known-request");
        assert.equal(await next.text(), "posted-body");
        previous.finishStreams();
        assert.match(new TextDecoder().decode((await reader.read()).value), /previous-done/);
        await reader.cancel();
        await ingress.waitForRetirement("previous");
        assert.equal(ingress.getStatus().generations.find((entry) => entry.id === "previous")?.state, "retired");
        assert.ok(
            events.some((event) => event.phase === "generation_retired" && event.generationId === "previous" && event.quiescence === "verified")
        );
        await assert.rejects(ingress.waitForRetirement("successor"), /active/);
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("a transport already admitted before cutover prevents a retirement probe even after the ordinary deadline", { timeout: 5000 }, async () => {
    const ingress = new RouterIngress({ retirementDrainTimeoutMs: 50, executionDrainCeilingMs: 2000 });
    const previous = await worker("previous");
    const successor = await worker("successor");
    let probes = 0;
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await ingress.activateGeneration(previous.endpoint, undefined, async () => {
            probes += 1;
            return "confirmed";
        });
        const stream = await fetch(base + "/stream");
        const reader = stream.body!.getReader();
        await reader.read();
        await activateTestGeneration(ingress, successor.endpoint);
        await delay(120);
        assert.equal(ingress.getStatus().generations[0]?.inFlight, 1);
        assert.equal(probes, 0, "even an affirmative worker fence could race a transport still in transit");
        previous.finishStreams();
        assert.match(new TextDecoder().decode((await reader.read()).value), /previous-done/u);
        assert.equal((await reader.read()).done, true);
        await ingress.waitForRetirement("previous");
        assert.equal(probes, 1);
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("a partial worker fence stays temporarily unavailable until its matching release confirms reopening", { timeout: 5000 }, async () => {
    const ingress = new RouterIngress({ retirementDrainTimeoutMs: 100, executionDrainCeilingMs: 2500 });
    const previous = await worker("previous");
    const successor = await worker("successor");
    const firstEntered = Promise.withResolvers<void>();
    const firstProof = Promise.withResolvers<RetirementProof>();
    let proofs = 0;
    let nextProof: RetirementProof = "unknown";
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await ingress.activateGeneration(previous.endpoint, undefined, async () => {
            proofs += 1;
            if (proofs !== 1) return nextProof;
            firstEntered.resolve();
            return firstProof.promise;
        });
        const ownedRequest = () => fetch(base + "/v1/acp/sessions/old-owned/prompt");
        assert.equal(
            await (await fetch(base + "/v1/acp/sessions", { method: "POST", headers: { "x-autodev-session-id": "old-owned" } })).text(),
            "previous"
        );
        const initialCoordinator = ingress.admitXacpxRequest("old-coordinator", false, { readOnly: true });
        assert.ok(initialCoordinator && typeof initialCoordinator !== "symbol");
        assert.equal(initialCoordinator.generationId, "previous");
        initialCoordinator.finish();
        await activateTestGeneration(ingress, successor.endpoint);
        await firstEntered.promise;
        const pending = await ownedRequest();
        assert.equal(pending.status, 503);
        assert.deepEqual(await pending.json(), { error: { code: "router_generation_retirement_pending" } });
        assert.equal(pending.headers.get("retry-after"), "1");
        assert.equal(ingress.admitXacpxRequest("old-coordinator", false, { readOnly: true }), SESSION_RETIREMENT_PENDING);
        firstProof.resolve("worker_fenced");
        // Subsequent unknown observations must not downgrade a proven
        // tentative closure to accepting requests on a closed worker.
        await delay(220);
        const unknown = await ownedRequest();
        assert.equal(unknown.status, 503);
        assert.deepEqual(await unknown.json(), { error: { code: "router_generation_retirement_pending" } });
        nextProof = "open";
        let isReopened = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const response = await ownedRequest();
            if (response.status === 503) {
                assert.deepEqual(await response.json(), { error: { code: "router_generation_retirement_pending" } });
                await delay(20);
                continue;
            }
            assert.equal(response.status, 200);
            assert.equal(await response.text(), "previous");
            isReopened = true;
            break;
        }
        assert.equal(isReopened, true, "a proved open result restores the original affinity, not the successor");
        const resumedCoordinator = ingress.admitXacpxRequest("old-coordinator", false, { readOnly: true });
        assert.ok(resumedCoordinator && typeof resumedCoordinator !== "symbol");
        assert.equal(resumedCoordinator.generationId, "previous");
        resumedCoordinator.finish();
        nextProof = "confirmed";
        await ingress.waitForRetirement("previous");
    } finally {
        firstProof.resolve("open");
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("retirement deadline aborts only the predecessor's admitted requests", { timeout: 10_000 }, async () => {
    const events: RouterIngressEvent[] = [];
    const ingress = new RouterIngress({
        retirementDrainTimeoutMs: 500,
        executionDrainCeilingMs: 500,
        onEvent: (event) => {
            events.push(event);
        }
    });
    const previous = await worker("previous");
    const successor = await worker("successor");
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, previous.endpoint);

        const stream = await fetch(base + "/stream");
        const reader = stream.body!.getReader();
        assert.match(new TextDecoder().decode((await reader.read()).value), /previous-first/);
        const streamAborted = assert.rejects(reader.read());
        const stallAdmitted = new Promise<void>((resolve) => {
            previous.server.once("request", () => resolve());
        });
        const stallAborted = assert.rejects(fetch(base + "/stall", { method: "POST" }));
        await stallAdmitted;

        await activateTestGeneration(ingress, successor.endpoint);
        assert.deepEqual(ingress.getStatus().generations[0], {
            id: "previous",
            state: "retiring",
            inFlight: 2,
            activeExecutions: 0
        });
        const next = await fetch(base + "/stream");
        const nextReader = next.body!.getReader();
        assert.match(new TextDecoder().decode((await nextReader.read()).value), /successor-first/);

        await ingress.waitForRetirement("previous");
        await Promise.all([streamAborted, stallAborted]);
        assert.deepEqual(ingress.getStatus().generations, [
            { id: "previous", state: "retired", inFlight: 0, activeExecutions: 0 },
            { id: "successor", state: "active", inFlight: 1, activeExecutions: 0 }
        ]);
        assert.deepEqual(
            events.filter((event) => event.generationId === "previous"),
            [
                { phase: "generation_activated", generationId: "previous" },
                {
                    phase: "generation_drain_deadline_expired",
                    generationId: "previous",
                    inFlight: 2
                },
                { phase: "generation_retired", generationId: "previous", quiescence: "unverified" }
            ]
        );
        successor.finishStreams();
        assert.match(new TextDecoder().decode((await nextReader.read()).value), /successor-done/);
        assert.equal((await nextReader.read()).done, true);
        assert.equal(await (await fetch(base)).text(), "successor");
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("running delegated executions hold a retiring generation past its drain deadline", { timeout: 10_000 }, async () => {
    const events: RouterIngressEvent[] = [];
    const ingress = new RouterIngress({
        retirementDrainTimeoutMs: 200,
        executionDrainCeilingMs: 900,
        onEvent: (event) => {
            events.push(event);
        }
    });
    const previous = await worker("previous");
    const successor = await worker("successor");
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, previous.endpoint);
        // A long-poll watch of a running child, admitted on the predecessor.
        const watchAdmitted = new Promise<void>((resolve) => {
            previous.server.once("request", () => resolve());
        });
        let isWatchSettled = false;
        const watchAborted = (async () => {
            try {
                await assert.rejects(fetch(base + "/stall", { method: "POST" }));
            } finally {
                isWatchSettled = true;
            }
        })();
        await watchAdmitted;
        ingress.setGenerationActiveExecutions("previous", 1);

        await activateTestGeneration(ingress, successor.endpoint);
        await delay(500);
        assert.equal(isWatchSettled, false);
        assert.deepEqual(ingress.getStatus().generations[0], {
            id: "previous",
            state: "retiring",
            inFlight: 1,
            activeExecutions: 1
        });
        assert.equal(await (await fetch(base)).text(), "successor");

        // Settlement leaves the watch carrying the terminal result one more
        // drain period rather than aborting it at once.
        ingress.setGenerationActiveExecutions("previous", 0);
        await delay(100);
        assert.equal(isWatchSettled, false);
        await ingress.waitForRetirement("previous");
        await watchAborted;
        assert.deepEqual(
            events.filter((event) => event.generationId === "previous"),
            [
                { phase: "generation_activated", generationId: "previous" },
                {
                    phase: "generation_drain_held",
                    generationId: "previous",
                    inFlight: 1,
                    activeExecutions: 1
                },
                {
                    phase: "generation_drain_deadline_expired",
                    generationId: "previous",
                    inFlight: 1
                },
                { phase: "generation_retired", generationId: "previous", quiescence: "unverified" }
            ]
        );
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("observed delegated executions keep a retiring generation alive without HTTP requests or affinity", { timeout: 10_000 }, async () => {
    const events: RouterIngressEvent[] = [];
    const ingress = new RouterIngress({
        retirementDrainTimeoutMs: 100,
        executionDrainCeilingMs: 2000,
        onEvent: (event) => {
            events.push(event);
        }
    });
    const previous = await worker("previous");
    const successor = await worker("successor");
    try {
        await ingress.listen(0, "127.0.0.1");
        await activateTestGeneration(ingress, previous.endpoint);
        ingress.setGenerationActiveExecutions("previous", 1);
        await activateTestGeneration(ingress, successor.endpoint);
        assert.deepEqual(ingress.getStatus().generations[0], {
            id: "previous",
            state: "retiring",
            inFlight: 0,
            activeExecutions: 1
        });
        await delay(150);
        assert.equal(ingress.getStatus().generations[0]?.state, "retiring");
        assert.ok(events.some((event) => event.phase === "generation_drain_held" && event.generationId === "previous"));
        ingress.setGenerationActiveExecutions("previous", 0);
        await ingress.waitForRetirement("previous");
        assert.equal(ingress.getStatus().generations[0]?.state, "retired");
        assert.equal(
            events.some((event) => event.phase === "generation_drain_deadline_expired"),
            false
        );
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("a known-active generation without affinity holds until the execution ceiling or observed worker exit", { timeout: 10_000 }, async () => {
    for (const exits of [false, true]) {
        const ingress = new RouterIngress({ retirementDrainTimeoutMs: 100, executionDrainCeilingMs: 350 });
        const previous = await worker("previous");
        const successor = await worker("successor");
        try {
            await ingress.listen(0, "127.0.0.1");
            await activateTestGeneration(ingress, previous.endpoint);
            ingress.setGenerationActiveExecutions("previous", 2);
            const startedAt = performance.now();
            await activateTestGeneration(ingress, successor.endpoint);
            assert.equal(ingress.getStatus().generations[0]?.state, "retiring");
            if (exits) ingress.failGeneration("previous");
            await ingress.waitForRetirement("previous");
            assert.equal(ingress.getStatus().generations[0]?.state, "retired");
            if (!exits) assert.ok(performance.now() - startedAt >= 300);
        } finally {
            await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
        }
    }
});

test("the execution ceiling bounds a hold whose executions never settle", { timeout: 10_000 }, async () => {
    const events: RouterIngressEvent[] = [];
    const ingress = new RouterIngress({
        retirementDrainTimeoutMs: 100,
        executionDrainCeilingMs: 400,
        onEvent: (event) => {
            events.push(event);
        }
    });
    const previous = await worker("previous");
    const successor = await worker("successor");
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, previous.endpoint);
        const admitted = new Promise<void>((resolve) => {
            previous.server.once("request", () => resolve());
        });
        const aborted = assert.rejects(fetch(base + "/stall", { method: "POST" }));
        await admitted;
        ingress.setGenerationActiveExecutions("previous", 2);
        const startedAt = performance.now();
        await activateTestGeneration(ingress, successor.endpoint);
        await ingress.waitForRetirement("previous");
        await aborted;
        assert.ok(performance.now() - startedAt >= 350);
        assert.deepEqual(
            events.filter((event) => event.generationId === "previous").map((event) => event.phase),
            ["generation_activated", "generation_drain_held", "generation_drain_deadline_expired", "generation_retired"]
        );
        assert.deepEqual(
            events.find((event) => event.phase === "generation_retired"),
            {
                phase: "generation_retired",
                generationId: "previous",
                quiescence: "unverified"
            }
        );
        // Reports after retirement are ignored.
        ingress.setGenerationActiveExecutions("previous", 0);
        assert.equal(ingress.getStatus().generations[0]?.state, "retired");
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("a drained generation clears its deadline and never aborts the successor", { timeout: 10_000 }, async () => {
    const events: RouterIngressEvent[] = [];
    const ingress = new RouterIngress({
        retirementDrainTimeoutMs: 500,
        onEvent: (event) => {
            events.push(event);
        }
    });
    const previous = await worker("previous");
    const successor = await worker("successor");
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, previous.endpoint);
        const stream = await fetch(base + "/stream");
        const reader = stream.body!.getReader();
        await reader.read();
        await activateTestGeneration(ingress, successor.endpoint);
        previous.finishStreams();
        assert.match(new TextDecoder().decode((await reader.read()).value), /previous-done/);
        assert.equal((await reader.read()).done, true);
        await ingress.waitForRetirement("previous");
        await delay(550);
        assert.equal(events.filter((event) => event.phase === "generation_retired").length, 1);
        assert.ok(events.every((event) => event.phase !== "generation_drain_deadline_expired"));
        assert.equal(await (await fetch(base)).text(), "successor");
    } finally {
        await Promise.all([close(ingress.server), close(previous.server), close(successor.server)]);
    }
});

test("ingress rejects invalid retirement deadlines", () => {
    for (const retirementDrainTimeoutMs of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
        assert.throws(() => new RouterIngress({ retirementDrainTimeoutMs }), /Invalid ingress retirement drain timeout/);
    }
    for (const executionDrainCeilingMs of [100, 1.5, NaN, 2_147_483_648]) {
        assert.throws(
            () =>
                new RouterIngress({
                    retirementDrainTimeoutMs: 200,
                    executionDrainCeilingMs
                }),
            /Invalid ingress execution drain ceiling/
        );
    }
});

async function ingressRequest(port: number, requestPath: string, headers: IncomingHttpHeaders): Promise<IncomingMessage> {
    const request = httpRequest({ host: "127.0.0.1", port, path: requestPath, headers });
    const response = new Promise<IncomingMessage>((resolve, reject) => {
        request.once("response", resolve);
        request.once("error", reject);
        request.once("upgrade", (_response, socket) => {
            socket.destroy();
            reject(new Error("Unexpected protocol upgrade"));
        });
    });
    request.end();
    return response;
}

test("ingress strips hop-by-hop headers in both directions", async () => {
    const ingress = new RouterIngress();
    const current = await worker("current");
    try {
        await ingress.listen(0, "127.0.0.1");
        await activateTestGeneration(ingress, current.endpoint);
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const response = await ingressRequest(address.port, "/headers", {
            connection: "close, X-Client-Hop, X-Request-ID",
            "x-client-hop": "private",
            "x-request-id": "connection-scoped-id",
            "proxy-authorization": "Basic private",
            "proxy-authenticate": "private",
            "proxy-connection": "private",
            te: "trailers",
            authorization: "Bearer fixture",
            "x-end-to-end": "preserved"
        });
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk as Buffer);
        const observed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as IncomingHttpHeaders;
        assert.equal(response.statusCode, 200);
        for (const name of ["proxy-authorization", "proxy-authenticate", "proxy-connection", "te", "trailer", "upgrade"]) {
            assert.equal(observed[name], undefined, name);
            assert.equal(response.headers[name], undefined, name);
        }
        assert.equal(observed["x-client-hop"], undefined);
        assert.equal(response.headers["x-worker-hop"], undefined);
        assert.deepEqual(response.trailers, {});
        assert.equal(observed.authorization, "Bearer fixture");
        assert.equal(observed["x-end-to-end"], "preserved");
        assert.equal(response.headers["x-end-to-end"], "preserved");
        assert.match(observed["x-request-id"] as string, /^[\da-f-]{36}$/i);
    } finally {
        await Promise.all([close(ingress.server), close(current.server)]);
    }
});

test("ingress explicitly refuses upgrades without admitting them", async () => {
    const ingress = new RouterIngress();
    const current = await worker("current");
    try {
        await ingress.listen(0, "127.0.0.1");
        await activateTestGeneration(ingress, current.endpoint);
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        let forwarded = 0;
        current.server.on("request", () => {
            forwarded += 1;
        });
        current.server.on("upgrade", (_request, socket) => {
            forwarded += 1;
            socket.destroy();
        });
        const response = await ingressRequest(address.port, "/stream", {
            connection: "Upgrade",
            upgrade: "websocket"
        });
        response.resume();
        assert.equal(response.statusCode, 501);
        assert.equal(response.headers.connection, "close");
        assert.equal(forwarded, 0);
        assert.equal(ingress.getStatus().generations[0]?.inFlight, 0);
        const ordinary = await fetch("http://127.0.0.1:" + address.port + "/");
        assert.equal(await ordinary.text(), "current");
    } finally {
        await Promise.all([close(ingress.server), close(current.server)]);
    }
});

test("ingress delegates authentication and creates request IDs", async () => {
    const ingress = new RouterIngress();
    const secured = await worker("secured", { token: "fixture-token" });
    try {
        await ingress.listen(0, "127.0.0.1");
        await activateTestGeneration(ingress, secured.endpoint);
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        assert.equal((await fetch(base + "/")).status, 401);
        const response = await fetch(base + "/", {
            headers: { authorization: "Bearer fixture-token" }
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("x-seen-request-id") ?? "", /^[\da-f-]{36}$/i);
    } finally {
        await Promise.all([close(ingress.server), close(secured.server)]);
    }
});

test("ACP and MCP session affinity survives cutover and refuses lost owners", async () => {
    const ingress = new RouterIngress({ retirementDrainTimeoutMs: 400 });
    const acpFirstServer = await worker("first");
    const acpSecondServer = await worker("second");
    // Augment workers with response headers that simulate ACP creation/deletion
    acpFirstServer.server.removeAllListeners("request");
    acpFirstServer.server.on("request", (request, response) => {
        if (request.url === "/health/readiness") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    status: "ready",
                    router: "codex-model-router",
                    lifecycle: { state: "ready", draining: false }
                })
            );
            return;
        }
        if (request.url === "/v1/acp/sessions" && request.method === "POST") {
            const sessionId = request.headers["x-autodev-session-id"] as string;
            response.writeHead(200, {
                "content-type": "application/json",
                "x-autodev-session-id": sessionId,
                "x-autodev-acp-settlement": "1"
            });
            response.end(JSON.stringify({ worker: "first", sessionId }));
            return;
        }
        if (request.url === "/mcp" && request.method === "POST") {
            response.writeHead(200, { "mcp-session-id": "mcp-on-first" }).end();
            return;
        }
        if (request.url === "/v1/acp/sessions/sess-alpha/cancel") {
            response.writeHead(404).end();
            return;
        }
        if (request.url === "/v1/acp/sessions/sess-alpha" && request.method === "DELETE") {
            if (request.headers["x-test-refuse-close"]) {
                response.writeHead(403).end();
                return;
            }
            response.writeHead(200, {
                "content-type": "application/json",
                "x-autodev-session-id": "sess-alpha",
                "x-autodev-session-ended": "1",
                "x-autodev-acp-settlement": "2"
            });
            response.end(JSON.stringify({ worker: "first", closed: true }));
            return;
        }
        response.setHeader("x-worker", "first");
        response.end("first");
    });
    try {
        await ingress.listen(0, "127.0.0.1");
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        await activateTestGeneration(ingress, acpFirstServer.endpoint);

        // 1. Establish two ACP sessions on first generation. A request that only names its caller's session pins nothing.
        const created = await fetch(base + "/v1/acp/sessions", {
            method: "POST",
            headers: { "x-autodev-session-id": "sess-alpha" }
        });
        assert.equal(created.status, 200);
        assert.equal(((await created.json()) as { worker: string }).worker, "first");

        const pinnedFirst = await fetch(base + "/v1/acp/sessions", { method: "POST", headers: { "x-autodev-session-id": "sess-open" } });
        assert.equal(pinnedFirst.headers.get("x-autodev-session-id"), "sess-open");
        const callerSession = { headers: { "session-id": "codex-thread" } };
        assert.equal((await fetch(base + "/status", callerSession)).headers.get("x-worker"), "first");
        const owned = ingress.activeOwnership(() => null).unrestorableSessions;
        assert.deepEqual(Object.fromEntries(owned), { acp: 2 }, "a caller's session header must not hold up a replacement");
        const mcp = await fetch(base + "/mcp", { method: "POST" });
        assert.equal(mcp.headers.get("mcp-session-id"), "mcp-on-first");

        // 2. Cut over to successor: new unpinned and new session traffic move to second.
        await activateTestGeneration(ingress, acpSecondServer.endpoint);
        assert.equal(
            ingress.getStatus().generations.find((entry) => entry.id === "first")?.state,
            "retiring",
            "first generation stays retiring while its ACP sessions remain open"
        );

        const newTraffic = await fetch(base + "/");
        assert.equal(newTraffic.headers.get("x-worker"), "second");
        assert.equal((await fetch(base + "/status", callerSession)).headers.get("x-worker"), "second");
        const newSession = await fetch(base + "/v1/acp/sessions", { method: "POST", headers: { "x-autodev-session-id": "sess-new" } });
        assert.equal(newSession.headers.get("x-worker"), "second");

        const cancelled = await fetch(base + "/v1/acp/sessions/sess-alpha/cancel", {
            method: "POST"
        });
        assert.equal(cancelled.status, 404, "there was no active ACP turn to cancel");
        const refusedClose = await fetch(base + "/v1/acp/sessions/sess-alpha", {
            method: "DELETE",
            headers: { "x-test-refuse-close": "1" }
        });
        assert.equal(refusedClose.status, 403);

        // 3. Existing ACP sessions remain pinned to first.
        const acpPrompt = await fetch(base + "/v1/acp/sessions/sess-alpha/prompt", {
            method: "POST"
        });
        assert.equal(acpPrompt.headers.get("x-worker"), "first");
        const pinnedContinuation = await fetch(base + "/v1/acp/sessions/sess-open/prompt");
        assert.equal(pinnedContinuation.headers.get("x-worker"), "first");
        const continueMcp = await fetch(base + "/mcp", {
            headers: { "mcp-session-id": "mcp-on-first" }
        });
        assert.equal(continueMcp.headers.get("x-worker"), "first");

        // 4. Ending ACP session explicitly removes it; drain deadline cleans up the unclosed one.
        const deleted = await fetch(base + "/v1/acp/sessions/sess-alpha", {
            method: "DELETE"
        });
        assert.equal(deleted.status, 200);
        await ingress.waitForRetirement("first");
        assert.equal(ingress.getStatus().generations.find((entry) => entry.id === "first")?.state, "retired");

        // Expiring a worker's drain does not authorize a new attempt on the successor.
        const postRetire = await fetch(base + "/v1/acp/sessions/sess-open/prompt");
        assert.equal(postRetire.status, 410);
        assert.deepEqual(await postRetire.json(), {
            error: { code: "router_session_generation_lost" }
        });
        assert.equal(postRetire.headers.get("x-worker"), null);
        const lostMcp = await fetch(base + "/mcp", {
            headers: { "mcp-session-id": "mcp-on-first" }
        });
        assert.equal(lostMcp.status, 404);
        assert.equal(lostMcp.headers.get("x-worker"), null);
        assert.deepEqual(await lostMcp.json(), {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32_001, message: "Session not found" }
        });
        const newMcp = await fetch(base + "/mcp", { method: "POST" });
        assert.equal(newMcp.headers.get("x-worker"), "second");
    } finally {
        await Promise.all([close(ingress.server), close(acpFirstServer.server), close(acpSecondServer.server)]);
    }
});

test("admitXacpxRequest returns null (orchestration unavailable) rather than SESSION_GENERATION_LOST when no live generation exists", async () => {
    const ingress = new RouterIngress({ retirementDrainTimeoutMs: 50 });
    const first = await worker("first");
    try {
        await ingress.listen(0, "127.0.0.1");
        await activateTestGeneration(ingress, first.endpoint);
        const admitted = ingress.admitXacpxRequest("coord-1", false, { readOnly: true });
        assert.ok(admitted && typeof admitted !== "symbol");
        admitted.finish();

        // Fail the only generation with no replacement active.
        ingress.failGeneration("first");
        assert.equal(ingress.getStatus().activeGenerationId, null);
        // Should return null (ORCHESTRATION_UNAVAILABLE) so recovery/offline fallback can act,
        // NOT SESSION_GENERATION_LOST (which permanently claims a live replacement lost the session).
        assert.equal(ingress.admitXacpxRequest("coord-1", false, { readOnly: true }), null);
    } finally {
        await Promise.all([close(ingress.server), close(first.server)]);
    }
});
