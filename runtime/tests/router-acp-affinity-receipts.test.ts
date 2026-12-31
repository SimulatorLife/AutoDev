import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RouterIngress } from "../src/router/ingress.ts";
import { ACP_CREATE_NOT_ADMITTED, ACP_CREATE_OUTCOME_HEADER, ACP_SESSION_ID_HEADER } from "../src/shared/acp-http-affinity.ts";
import { didHandleAcpRoute } from "../src/xacpx/http.ts";
import type { XacpxSessionManager } from "../src/xacpx/manager.ts";

const collection = "/v1/acp/sessions";
const ineligible = JSON.stringify({ role: "ineligible", cwd: "/fixture", promptOrTask: "fixture only" });
const validBody = JSON.stringify({ role: "orchestrator", cwd: "/fixture", promptOrTask: "fixture only" });

async function closeServer(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

/**
A real ingress and worker HTTP handler over a session manager whose turns and
answers the test holds and releases by name.
*/
async function startAffinityFixture() {
    const directory = mkdtempDisposableSync(path.join(tmpdir(), "ad-acp-receipt-"));
    const deleteEntered = Promise.withResolvers<void>();
    const deleteRelease = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const pins = new Set<string>();
    // As in the real manager, a close ends the running turn and waits for it.
    const running = new Map<string, { readonly ended: PromiseWithResolvers<void>; readonly settled: PromiseWithResolvers<void> }>();
    const executions: string[] = [];
    // Each held request waits for its own gate, named by its header.
    const gates = new Map<string, { readonly entered: PromiseWithResolvers<void>; readonly release: PromiseWithResolvers<void> }>();
    const gate = (name: string) => {
        const created = gates.get(name) ?? { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
        gates.set(name, created);
        return created;
    };
    const manager = {
        getPinnedSession: (id: string) => (pins.has(id) ? { sessionId: id } : null),
        listPinnedSessions: () => Array.from(pins, (sessionId) => ({ sessionId })),
        async executeTurn(...parameters: Parameters<XacpxSessionManager["executeTurn"]>) {
            const [request] = parameters;
            if (request.role === "ineligible") throw new Error("no eligible provider");
            parameters[4]?.();
            executions.push(request.sessionId);
            if (request.sessionId === "ambiguous") throw new Error("execution returned an uncertain failure");
            pins.add(request.sessionId);
            if (request.promptOrTask === "runs until closed") {
                const turn = { ended: Promise.withResolvers<void>(), settled: Promise.withResolvers<void>() };
                running.set(request.sessionId, turn);
                gate(`${request.sessionId}-running`).entered.resolve();
                await turn.ended.promise;
                running.delete(request.sessionId);
                turn.settled.resolve();
                throw new Error("the turn was cancelled");
            }
            return { session: { sessionId: request.sessionId } };
        },
        promptSession(id: string) {
            if (!pins.has(id)) throw new Error("no pinned session");
            return Promise.resolve({ session: { sessionId: id } });
        },
        async closeSession(id: string) {
            const turn = running.get(id);
            turn?.ended.resolve();
            await turn?.settled.promise;
            return pins.delete(id);
        },
        cancelSession: (id: string) => Promise.resolve(pins.has(id))
    } as unknown as XacpxSessionManager;
    const worker = createServer(async (request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/health/readiness") {
            response
                .writeHead(200)
                .end(JSON.stringify({ status: "ready", router: "codex-model-router", lifecycle: { state: "ready", draining: false } }));
            return;
        }
        if (request.method === "DELETE" && pathname === collection + "/read-while-closing") {
            closing.resolve();
            await closed.promise;
        }
        const held = request.headers["x-fixture-hold"];
        if (typeof held === "string") {
            gate(held).entered.resolve();
            await gate(held).release.promise;
        }
        if (request.method === "DELETE" && pathname === collection + "/late-close") {
            // Same bytes as the real worker's unknown DELETE outcome, delivered
            // after an independent create acquired that ID.
            deleteEntered.resolve();
            await deleteRelease.promise;
            response.writeHead(404, { [ACP_SESSION_ID_HEADER]: "late-close", "x-autodev-session-ended": "1" }).end();
            return;
        }
        if (pathname === collection && request.headers[ACP_SESSION_ID_HEADER] === "wrong-receipt") {
            response.writeHead(400, { [ACP_SESSION_ID_HEADER]: "another-id", [ACP_CREATE_OUTCOME_HEADER]: ACP_CREATE_NOT_ADMITTED }).end();
            return;
        }
        // Holds a finished answer back, so another one overtakes it.
        const heldAnswer = request.headers["x-fixture-hold-answer"];
        if (typeof heldAnswer === "string") {
            const end = response.end.bind(response);
            response.end = ((body?: string) => {
                gate(heldAnswer).entered.resolve();
                void gate(heldAnswer).release.promise.then(() => end(body));
                return response;
            }) as typeof response.end;
        }
        if (!(await didHandleAcpRoute(request, response, pathname, manager))) response.writeHead(404).end();
    });
    const successor = createServer((request, response) => {
        const isProbe = request.url?.startsWith("/health/readiness");
        response
            .writeHead(isProbe ? 200 : 418)
            .end(JSON.stringify({ status: "ready", router: "codex-model-router", lifecycle: { state: "ready", draining: false } }));
    });
    const ingress = new RouterIngress();
    ingress.openSessionHistory(directory.path);
    worker.listen(0, "127.0.0.1");
    await once(worker, "listening");
    const endpoint = worker.address();
    assert.ok(endpoint && typeof endpoint !== "string");
    await ingress.listen(0, "127.0.0.1");
    await ingress.activateGeneration({ id: "worker", host: "127.0.0.1", port: endpoint.port });
    const address = ingress.server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const create = (id: string, { body = validBody, headers = {} }: { body?: string; headers?: Record<string, string> } = {}) =>
        fetch(base + collection, {
            method: "POST",
            headers: { "content-type": "application/json", [ACP_SESSION_ID_HEADER]: id, ...headers },
            body
        });
    const owners = () => ingress.activeOwnership(() => null).unrestorableSessions.get("acp") ?? 0;
    const closeSession = (id: string, headers: Record<string, string> = {}) => fetch(base + collection + "/" + id, { method: "DELETE", headers });

    const close = async () => {
        for (const { ended } of running.values()) ended.resolve();
        for (const { release } of gates.values()) release.resolve();
        deleteRelease.resolve();
        closed.resolve();
        await Promise.all([closeServer(ingress.server), closeServer(worker), closeServer(successor)]);
        ingress.closeSessionHistory();
        directory.remove();
    };
    return {
        close,
        base,
        endpoint,
        ingress,
        create,
        closeSession,
        owners,
        gate,
        pins,
        executions,
        closing,
        closed,
        deleteEntered,
        deleteRelease,
        successor
    };
}

test("only actual ACP creation and unresolved dispatch own affinity; definitive validation receipts and unknown items own nothing", async (t) => {
    const fixture = await startAffinityFixture();
    t.after(fixture.close);
    const { base, endpoint, create, closeSession, owners, gate, pins, executions, closing, closed, deleteEntered, deleteRelease } = fixture;
    for (const [suffix, method, status, body] of [
        ["/unknown", "GET", 404, undefined],
        ["/unknown/prompt", "GET", 405, undefined],
        ["/unknown/prompt", "POST", 400, '{"prompt":"fixture"}'],
        ["/unknown/cancel", "POST", 404, undefined],
        ["/unknown", "DELETE", 404, undefined]
    ] as const) {
        const response = await fetch(base + collection + suffix, { method, ...(body && { body }) });
        assert.equal(response.status, status);
        await response.text();
        assert.equal(owners(), 0, `${method} ${suffix} cannot acquire an owner`);
    }
    for (const invalid of ["{}", "{", '{"sessionId":"forged"}', ineligible]) {
        const response = await create("retryable", { body: invalid });
        assert.equal(response.status, 400);
        assert.equal(response.headers.get(ACP_CREATE_OUTCOME_HEADER), null, "private protocol receipt is not a caller header");
        await response.text();
        assert.equal(owners(), 0, "a verified pre-admission failure releases the initial provisional claim");
    }
    assert.deepEqual(executions, []);
    const direct = await fetch(`http://127.0.0.1:${endpoint.port}${collection}`, {
        method: "POST",
        headers: { "content-type": "application/json", [ACP_SESSION_ID_HEADER]: "direct-invalid" },
        body: "{}"
    });
    assert.equal(direct.status, 400);
    assert.equal(direct.headers.get(ACP_SESSION_ID_HEADER), "direct-invalid");
    assert.equal(direct.headers.get(ACP_CREATE_OUTCOME_HEADER), ACP_CREATE_NOT_ADMITTED);
    await direct.text();
    assert.equal((await create("retryable")).status, 200);
    assert.equal(owners(), 1);
    assert.equal((await closeSession("retryable")).status, 200);
    assert.equal(owners(), 0);

    // Inbound proof text is not an authority. The worker removes its own
    // marker before dispatch; an uncertain execution failure retains ownership.
    assert.equal((await create("ambiguous", { headers: { [ACP_CREATE_OUTCOME_HEADER]: ACP_CREATE_NOT_ADMITTED } })).status, 400);
    assert.equal(owners(), 1);

    // A receipt for another ID never releases the request's existing claim.
    assert.equal((await create("wrong-receipt")).status, 503);
    assert.equal(owners(), 2);

    const delayed = create("overlap", { body: "{}", headers: { "x-fixture-hold": "overlap" } });
    await gate("overlap").entered.promise;
    assert.equal((await create("overlap")).status, 200);
    gate("overlap").release.resolve();
    assert.equal((await delayed).status, 400);
    assert.equal(owners(), 3, "a delayed first rejection cannot forget an overlapping create");
    assert.ok(pins.has("overlap"));

    const lateDelete = closeSession("late-close");
    await deleteEntered.promise;
    assert.equal((await create("late-close")).status, 200);
    deleteRelease.resolve();
    assert.equal((await lateDelete).status, 404);
    assert.equal(owners(), 4, "an unknown DELETE response cannot forget a later owner");

    assert.equal((await create("read-while-closing")).status, 200);
    assert.equal(owners(), 5);
    const close = closeSession("read-while-closing");
    await closing.promise;
    assert.equal((await fetch(base + collection + "/read-while-closing")).status, 200);
    closed.resolve();
    assert.equal((await close).status, 200);
    assert.equal(owners(), 4, "a read during a close does not keep the closed session's owner");
});

test("creates overlapping on one ID give up the claim only when none can have left a session", async (t) => {
    const fixture = await startAffinityFixture();
    t.after(fixture.close);
    const { base, create, closeSession, owners, gate } = fixture;
    // Creates overlapping on one ID, answered in the order given: the claim
    // goes only when every one of them was refused before admission.
    for (const [id, bodies, expected] of [
        ["both-refused", ["{}", ineligible], 0],
        ["refused-then-created", ["{}", validBody], 1],
        ["created-then-refused", [validBody, "{}"], 1],
        ["all-three-refused", ["{}", "{}", ineligible], 0]
    ] as const) {
        const before = owners();
        const answers = [];
        for (const [index, body] of bodies.entries()) {
            answers.push(create(id, { body, headers: { "x-fixture-hold": `${id}-${index}` } }));
            await gate(`${id}-${index}`).entered.promise;
        }
        for (const [index, answer] of answers.entries()) {
            assert.equal(owners(), before + 1, `${id}: an unanswered create keeps the claim`);
            gate(`${id}-${index}`).release.resolve();
            assert.equal((await answer).status, bodies[index] === validBody ? 200 : 400);
        }
        assert.equal(owners(), before + expected, id);
    }

    // A create whose caller left may still have been admitted.
    const beforeLost = owners();
    const caller = new AbortController();
    const lost = fetch(base + collection, {
        method: "POST",
        headers: { "content-type": "application/json", [ACP_SESSION_ID_HEADER]: "lost", "x-fixture-hold": "lost" },
        body: "{}",
        signal: caller.signal
    });
    await gate("lost").entered.promise;
    const beside = create("lost", { body: "{}", headers: { "x-fixture-hold": "beside" } });
    await gate("beside").entered.promise;
    caller.abort();
    await assert.rejects(lost);
    gate("beside").release.resolve();
    assert.equal((await beside).status, 400);
    assert.equal(owners(), beforeLost + 1, "an unknown create outcome keeps the claim");
    gate("lost").release.resolve();
    assert.equal((await closeSession("lost")).status, 404);
    assert.equal(owners(), beforeLost, "closing the session settles the unknown outcome");

    const pending = create("closed-early", { headers: { "x-fixture-hold": "closed-early" } });
    await gate("closed-early").entered.promise;
    assert.equal((await closeSession("closed-early")).status, 404);
    gate("closed-early").release.resolve();
    assert.equal((await pending).status, 200);
    assert.equal(owners(), beforeLost + 1, "a close that found nothing cannot forget a create still in flight");
});

test("closing a session during its turn leaves no owner, whichever answer arrives first", async (t) => {
    const fixture = await startAffinityFixture();
    t.after(fixture.close);
    const { create, closeSession, owners, gate } = fixture;
    // A running turn is closed: whichever answer arrives first, nothing is
    // left, on a new session and on an established one.
    const endless = JSON.stringify({ role: "orchestrator", cwd: "/fixture", promptOrTask: "runs until closed" });
    for (const [id, isEstablished, isCloseFirst] of [
        ["new-turn-first", false, false],
        ["new-close-first", false, true],
        ["established-turn-first", true, false],
        ["established-close-first", true, true]
    ] as const) {
        const before = owners();
        if (isEstablished) assert.equal((await create(id)).status, 200);
        const hold = { "x-fixture-hold-answer": `${id}-late` };
        const turn = create(id, { body: endless, headers: isCloseFirst ? hold : {} });
        await gate(`${id}-running`).entered.promise;
        const ended = closeSession(id, isCloseFirst ? {} : hold);
        const first = isCloseFirst ? ended : turn;
        await first;
        assert.equal(owners(), before + 1, `${id}: one answer alone does not settle the session`);
        gate(`${id}-late`).release.resolve();
        assert.deepEqual([(await turn).status, (await ended).status], [400, 200]);
        assert.equal(owners(), before, `${id}: the closed session keeps no owner`);
    }
});

test("a create admitted after a close keeps its owner through a cutover, and a refused one leaves none", async (t) => {
    const fixture = await startAffinityFixture();
    t.after(fixture.close);
    const { base, ingress, create, closeSession, owners, gate, pins, successor } = fixture;
    // A create sent before the close but admitted after it made a session
    // the close never saw, whichever answer arrives first.
    for (const id of ["reopened-close-first", "reopened-create-first"]) {
        const before = owners();
        assert.equal((await create(id)).status, 200);
        const reopened = create(id, { headers: { "x-fixture-hold": id } });
        await gate(id).entered.promise;
        const isCloseLate = id === "reopened-create-first";
        const ended = closeSession(id, isCloseLate ? { "x-fixture-hold-answer": `${id}-late` } : {});
        if (isCloseLate) await gate(`${id}-late`).entered.promise;
        else assert.equal((await ended).status, 200);
        gate(id).release.resolve();
        assert.equal((await reopened).status, 200);
        gate(`${id}-late`).release.resolve();
        assert.equal((await ended).status, 200);
        assert.equal(owners(), before + 1, `${id}: the later session keeps its owner`);
        assert.ok(pins.has(id));
    }

    // A create overlapping the close that is then refused leaves nothing.
    for (const body of ["{}", ineligible]) {
        const before = owners();
        const id = `refused-after-close-${body.length}`;
        assert.equal((await create(id)).status, 200);
        const refused = create(id, { body, headers: { "x-fixture-hold": id } });
        await gate(id).entered.promise;
        assert.equal((await closeSession(id)).status, 200);
        assert.equal(owners(), before + 1, "the unanswered create keeps the claim");
        gate(id).release.resolve();
        assert.equal((await refused).status, 400);
        assert.equal(owners(), before, "nothing is left to own");
    }

    // The owner that was kept still serves its session after a cutover.
    successor.listen(0, "127.0.0.1");
    await once(successor, "listening");
    const next = successor.address();
    assert.ok(next && typeof next !== "string");
    await ingress.activateGeneration({ id: "successor", host: "127.0.0.1", port: next.port });
    assert.equal((await fetch(base + collection + "/reopened-close-first")).status, 200);
    assert.equal((await fetch(base + collection + "/unowned")).status, 418, "other sessions reach the new worker");
});
