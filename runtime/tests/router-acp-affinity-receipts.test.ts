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
const validBody = JSON.stringify({ role: "orchestrator", cwd: "/fixture", promptOrTask: "fixture only" });

async function closeServer(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("only actual ACP creation and unresolved dispatch own affinity; definitive validation receipts and unknown items own nothing", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "ad-acp-receipt-"));
    const deleteEntered = Promise.withResolvers<void>();
    const deleteRelease = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const pins = new Set<string>();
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
        executeTurn(...parameters: Parameters<XacpxSessionManager["executeTurn"]>) {
            const [request] = parameters;
            if (request.role === "ineligible") throw new Error("no eligible provider");
            parameters[4]?.();
            executions.push(request.sessionId);
            if (request.sessionId === "ambiguous") throw new Error("execution returned an uncertain failure");
            pins.add(request.sessionId);
            return Promise.resolve({ session: { sessionId: request.sessionId } });
        },
        promptSession(id: string) {
            if (!pins.has(id)) throw new Error("no pinned session");
            return Promise.resolve({ session: { sessionId: id } });
        },
        closeSession: (id: string) => Promise.resolve(pins.delete(id)),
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
        if (!(await didHandleAcpRoute(request, response, pathname, manager))) response.writeHead(404).end();
    });
    const ingress = new RouterIngress();
    ingress.openSessionHistory(directory.path);
    try {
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
        const closeSession = (id: string) => fetch(base + collection + "/" + id, { method: "DELETE" });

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
        const ineligible = JSON.stringify({ role: "ineligible", cwd: "/fixture", promptOrTask: "fixture only" });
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
    } finally {
        for (const { release } of gates.values()) release.resolve();
        deleteRelease.resolve();
        closed.resolve();
        await Promise.all([closeServer(ingress.server), closeServer(worker)]);
        ingress.closeSessionHistory();
    }
});
