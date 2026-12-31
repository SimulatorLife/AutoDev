import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, writeSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { drainRouterIngress, type RouterMaintenanceControl } from "../src/platform/router-maintenance.ts";
import { INGRESS_MAINTENANCE, RouterIngress } from "../src/router/ingress.ts";
import {
    type IngressAdmission,
    IngressMaintenance,
    type IngressMaintenanceOwners,
    MaintenanceRefusedError
} from "../src/router/ingress-maintenance.ts";
import { SharedRouterStateClient } from "../src/router/shared-state-ipc.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import {
    INGRESS_MAINTENANCE_PROTOCOL_VERSION,
    type IngressMaintenanceBlocker,
    type IngressMaintenanceStatus,
    queryIngressMaintenance,
    queryIngressStatus,
    requestIngressMaintenance,
    routerSharedStateSocketPath
} from "../src/shared/router-ingress-client.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { controlRequest, removeTestDirectory, startIngress, TOKEN, waitForStatus, workerSource } from "./support/router-ingress-process.ts";
import { publishRouterWorker } from "./support/router-worker-release.ts";

const HTTP_BLOCKER: IngressMaintenanceBlocker = { kind: "http_requests", count: 1, isSettling: true };

function refusal(code: string): (error: unknown) => boolean {
    return (error) => error instanceof MaintenanceRefusedError && error.code === code;
}

function didEventually(isSettled: () => Promise<boolean>, milliseconds = 8000): Promise<boolean> {
    return didWaitForProbe({ sleep: delay, probe: isSettled }, milliseconds);
}

/**
Owners whose evidence and acknowledgements the test decides.
*/
function fakeOwners() {
    const state = {
        admission: "open" as IngressAdmission,
        blockers: [] as IngressMaintenanceBlocker[],
        closes: 0,
        idleRequests: 0,
        close: async (): Promise<boolean> => true,
        reopen: async (): Promise<boolean> => true,
        reopened: 0
    };
    const owners: IngressMaintenanceOwners = {
        setAdmission: (admission) => {
            state.admission = admission;
        },
        blockers: () => state.blockers,
        settleIdle: () => {
            state.idleRequests += 1;
        },
        close: () => {
            state.closes += 1;
            return state.close();
        },
        reopen: () => state.reopen(),
        onReopened: () => {
            state.reopened += 1;
        }
    };
    const maintenance = new IngressMaintenance(owners);
    return {
        state,
        maintenance,
        request: { incarnation: maintenance.incarnation.id, challenge: maintenance.getStatus().challenge, nonce: randomUUID() }
    };
}

test("maintenance is bound to one incarnation and one unspent nonce, and lost acknowledgements are safe to ask for again", async () => {
    const { maintenance, request, state } = fakeOwners();
    await assert.rejects(maintenance.commit(request), refusal("maintenance_not_prepared"));
    assert.throws(() => maintenance.prepare({ ...request, incarnation: randomUUID() }), refusal("incarnation_mismatch"));
    assert.equal(state.admission, "open");

    assert.equal(maintenance.prepare(request).state, "draining");
    assert.equal(maintenance.prepare(request).state, "draining", "a lost prepare acknowledgement renews the same lease");
    assert.equal(state.admission, "owned_only");
    const other = { ...request, nonce: randomUUID() };
    assert.throws(() => maintenance.prepare(other), refusal("maintenance_in_progress"));
    await assert.rejects(maintenance.commit(other), refusal("maintenance_in_progress"));
    await assert.rejects(maintenance.release(other), refusal("maintenance_in_progress"));

    assert.equal((await maintenance.commit(request)).state, "committed");
    assert.equal((await maintenance.commit(request)).state, "committed", "a lost commit acknowledgement answers from the held proof");
    assert.equal(state.closes, 1);
    assert.equal(state.admission, "closed");
    assert.equal(maintenance.isCommitted(), true);

    assert.equal((await maintenance.release(request)).state, "open");
    assert.equal((await maintenance.release(request)).state, "open", "a lost release acknowledgement is idempotent");
    assert.equal(state.reopened, 1);
    assert.equal(state.admission, "open");
    assert.throws(() => maintenance.prepare(request), refusal("maintenance_not_prepared"), "a delayed duplicate cannot close admission again");
});

test("an owner that appears while the fences close prevents the commit and returns the gate to owned work", async () => {
    const { maintenance, request, state } = fakeOwners();
    maintenance.prepare(request);
    state.blockers = [HTTP_BLOCKER];
    const blocked = await maintenance.commit(request);
    assert.equal(blocked.state, "draining");
    assert.deepEqual(blocked.blockers, [HTTP_BLOCKER]);
    assert.equal(state.closes, 0, "a known owner is never fenced");

    state.blockers = [];
    state.close = async () => {
        state.blockers = [HTTP_BLOCKER];
        return true;
    };
    assert.equal((await maintenance.commit(request)).state, "draining");
    assert.equal(state.admission, "owned_only");
    state.blockers = [];
    state.close = () => Promise.reject(new Error("owner evidence unavailable"));
    assert.equal((await maintenance.commit(request)).state, "draining");
    state.close = async () => true;
    assert.equal((await maintenance.commit(request)).state, "committed");
    await maintenance.release(request);
});

test("expiry reopens a draining and a committed ingress, and a renewal outlives the first lease", async (t) => {
    // The lease reads both clocks, so the test owns both.
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pass = async (milliseconds: number): Promise<void> => {
        clock += milliseconds;
        t.mock.timers.tick(milliseconds);
        await new Promise((resolve) => setImmediate(resolve));
    };
    for (const isCommitting of [false, true]) {
        const { maintenance, request, state } = fakeOwners();
        maintenance.prepare(request, 150);
        await pass(100);
        if (isCommitting) assert.equal((await maintenance.commit(request, 150)).state, "committed");
        else maintenance.prepare(request, 150);
        await pass(149);
        assert.notEqual(state.admission, "open", "the renewed lease is still held");
        await pass(1);
        assert.equal(state.admission, "open");
        assert.equal(maintenance.isCommitted(), false);
        await assert.rejects(maintenance.commit(request), refusal("maintenance_not_prepared"));
        assert.throws(() => maintenance.prepare(request), refusal("maintenance_not_prepared"));
        assert.notEqual(maintenance.getStatus().challenge, request.challenge);
    }
});

test("idle coordinators are asked to settle only once nothing else holds the drain", async () => {
    const { state, maintenance, request } = fakeOwners();
    const idle: IngressMaintenanceBlocker = { kind: "xacpx_coordinator", count: 1, detail: "coordinator", isSettling: true };
    state.blockers = [idle, HTTP_BLOCKER];
    maintenance.prepare(request);
    await maintenance.commit(request);
    state.blockers = [idle, { ...idle, isSettling: false }];
    await maintenance.commit(request);
    assert.equal(state.idleRequests, 0, "workers kept for follow-ups are not given up for a drain that cannot finish yet");
    state.blockers = [idle];
    assert.equal((await maintenance.commit(request)).state, "draining");
    assert.equal(state.idleRequests, 1);
    state.blockers = [];
    assert.equal((await maintenance.commit(request)).state, "committed");
    assert.equal(state.idleRequests, 1);
    maintenance.stop();
});

test("a release that arrives during a commit wins, and waits for the fences still closing", async () => {
    const { maintenance, request, state } = fakeOwners();
    const closing = Promise.withResolvers<boolean>();
    const order: string[] = [];
    state.close = async () => {
        const isClosed = await closing.promise;
        order.push("closed");
        return isClosed;
    };
    state.reopen = async () => {
        order.push("reopened");
        return true;
    };
    maintenance.prepare(request);
    const commit = maintenance.commit(request);
    const release = maintenance.release(request);
    closing.resolve(true);
    assert.notEqual((await commit).state, "committed");
    assert.equal((await release).state, "open");
    assert.deepEqual(order, ["closed", "reopened"]);
});

test("admission stays closed until every fence acknowledges its release", async () => {
    const { maintenance, request, state } = fakeOwners();
    let isAcknowledging = false;
    state.reopen = async () => isAcknowledging;
    maintenance.prepare(request);
    await maintenance.commit(request);
    assert.equal((await maintenance.release(request)).state, "reopening");
    assert.equal(state.admission, "closed");
    assert.equal(maintenance.isHolding(), false, "a stuck release must not also prevent worker replacement");
    isAcknowledging = true;
    assert.ok(await didEventually(async () => state.admission === "open", 4000));
    assert.equal(maintenance.getStatus().state, "open");
});

test("a lost worker ends an unproven drain but not one that already proved it idle", async () => {
    const { maintenance, request, state } = fakeOwners();
    maintenance.prepare(request);
    maintenance.onWorkerLost();
    assert.ok(await didEventually(async () => state.admission === "open", 1000));
    const next = { ...request, challenge: maintenance.getStatus().challenge, nonce: randomUUID() };
    maintenance.prepare(next);
    await maintenance.commit(next);
    maintenance.onWorkerLost();
    assert.equal(maintenance.isCommitted(), true);
    await maintenance.release(next);
});

test("a draining ingress admits only settlement of coordinators it already owns", async (t) => {
    const ingress = new RouterIngress();
    const server = (await import("node:http")).createServer((_request, response) =>
        response.end(JSON.stringify({ status: "ready", router: "codex-model-router", lifecycle: { state: "ready", draining: false } }))
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await ingress.activateGeneration({ id: "active", host: "127.0.0.1", port: address.port });
    const admit = (session: string | null, isStartingWork: boolean) => {
        const admission = ingress.admitXacpxRequest(session, false, { readOnly: !isStartingWork, startsWork: isStartingWork });
        if (admission && typeof admission === "object") admission.finish();
        return admission;
    };
    assert.equal(typeof admit("owned", false), "object");
    ingress.setAdmission("owned_only");
    assert.equal(typeof admit("owned", false), "object", "a terminal watch or cancellation still reaches its owner");
    assert.equal(admit("owned", true), INGRESS_MAINTENANCE);
    assert.equal(admit("fresh", false), INGRESS_MAINTENANCE);
    assert.equal(admit(null, false), INGRESS_MAINTENANCE);
    ingress.setAdmission("closed");
    assert.equal(admit("owned", false), INGRESS_MAINTENANCE);
    ingress.setAdmission("open");
    assert.equal(typeof admit("owned", true), "object");
});

async function ingressFixture(t: TestContext, retirementProbe?: "delay_ack" | "lost_ack") {
    const directory = createShortTemporaryDirectory("adm-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource({ ...(retirementProbe && { retirementProbe }) }));
    const handle = await startIngress(directory, releases, { initial: { id: "active", entry } });
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const observed = await queryIngressMaintenance(handle.socket, TOKEN);
    assert.ok(observed);
    assert.deepEqual(observed.blockers, []);
    assert.equal(observed.incarnation.pid, process.pid);
    const request = { incarnation: observed.incarnation.id, challenge: observed.challenge, nonce: randomUUID() };
    const act = (action: "prepare" | "commit" | "release", leaseMs?: number): Promise<IngressMaintenanceStatus> =>
        requestIngressMaintenance(handle.socket, TOKEN, action, { ...request, ...(leaseMs !== undefined && { leaseMs }) });
    return { ...handle, act, directory, entry, releases, request };
}

test("a real drain refuses fresh work on every surface, serves owned work, and reopens the same worker", { timeout: 20_000 }, async (t) => {
    const { act, base, entry, request, socket } = await ingressFixture(t);
    const pid = await (await fetch(`${base}/pid`)).text();
    const session = { "x-autodev-session-id": "owned" };
    await (await fetch(`${base}/v1/acp/sessions`, { method: "POST", headers: session })).text();
    const launcher = new SharedRouterStateClient({
        socketPath: routerSharedStateSocketPath(socket),
        generationId: "launcher",
        clientKind: "standalone-allocation",
        onSync: () => {}
    });
    t.after(() => launcher.close());
    await launcher.connectAndSync();
    const reserve = (): Promise<unknown> => launcher.call("reserve_specialized_turn", { role: "worker", subject: "subject", sessionId: "session" });

    for (const [token, body, status] of [
        ["wrong-token", request, 401],
        [TOKEN, { ...request, extra: true }, 400],
        [TOKEN, { incarnation: request.incarnation, nonce: request.nonce }, 400],
        [TOKEN, { ...request, incarnation: randomUUID() }, 409],
        [TOKEN, { ...request, challenge: randomUUID() }, 409]
    ] as const) {
        assert.equal((await controlRequest(socket, "POST", "/v1/maintenance/prepare", token, body)).status, status);
    }
    const drained = await act("prepare");
    assert.equal(drained.state, "draining");
    assert.deepEqual(drained.blockers, [{ kind: "session_affinity", count: 1, detail: "acp", isSettling: false }]);
    const fresh = await fetch(base);
    assert.equal(fresh.status, 503);
    assert.equal(fresh.headers.get("retry-after"), "1");
    assert.deepEqual(await fresh.json(), { error: { code: "router_maintenance" } });
    assert.equal((await fetch(`${base}/v1/acp/sessions/owned/prompt`, { method: "POST" })).status, 200);
    await assert.rejects(reserve(), /planned maintenance/u);
    assert.equal((await act("commit")).state, "draining", "an unclosed session is never evicted for maintenance");
    const activation = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: "successor", entry });
    assert.equal(activation.status, 409);
    assert.equal(activation.body.error, "maintenance_in_progress");
    assert.equal((await queryIngressStatus(socket, TOKEN))?.ready, false);

    assert.equal((await fetch(`${base}/v1/acp/sessions/owned`, { method: "DELETE" })).status, 200);
    assert.equal((await act("commit")).state, "committed");
    assert.equal((await fetch(`${base}/v1/acp/sessions/owned/prompt`, { method: "POST" })).status, 503);
    await assert.rejects(reserve(), /planned maintenance/u);

    assert.equal((await act("release")).state, "open");
    assert.equal(await (await fetch(`${base}/pid`)).text(), pid, "the fenced worker itself serves again");
    await assert.rejects(reserve(), (error: Error) => !error.message.includes("planned maintenance"));
});

test("a finished coordinator with an idle worker drains, and one held by a final receipt never blocks", { timeout: 20_000 }, async (t) => {
    const { act, directory, ingress, releases, socket } = await ingressFixture(t);
    const own = (coordinatorSession: string) => {
        const admission = ingress.admitXacpxRequest(coordinatorSession, false, { readOnly: false });
        assert.ok(admission && typeof admission === "object");
        admission.finish();
        const journal = openXacpxCoordinatorJournal(xacpxCoordinatorJournalDirectory(releases), coordinatorSession, directory);
        t.after(() => journal.close());
        const ids: string[] = [];
        const ticket = journal.createAttributedTicket(
            (id) => {
                ids.push(id);
            },
            {
                workerSession: "child",
                taskId: null,
                role: "worker",
                provider: "fixture",
                model: "fixture",
                transport: "acp"
            }
        );
        t.after(() => closeSync(ticket.receipt));
        const save = (recoveryTickets: string[]): void =>
            journal.save({
                version: 1,
                coordinatorSession,
                workspaceRoot: directory,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: recoveryTickets.length > 0,
                recoveryTickets,
                tasks: [],
                groups: [],
                peers: []
            });
        save(ids);
        return { settle: () => save([]), fail: () => writeSync(ticket.receipt, "failed=termination_failed\n") };
    };
    const idle = own("idle");
    const failed = own("failed");
    const read = async () => (await queryIngressMaintenance(socket, TOKEN))?.blockers;
    const held = (detail: string): IngressMaintenanceBlocker => ({ kind: "xacpx_coordinator", count: 1, detail, isSettling: true });
    assert.deepEqual(await read(), [held("idle"), held("failed")]);
    failed.fail();
    assert.deepEqual(await read(), [held("idle")], "only an operator can resolve a failed receipt, before or after a replacement");

    await act("prepare");
    const asked = path.join(releases, "active.settle-idle");
    assert.equal(existsSync(asked), false);
    assert.equal((await act("commit")).state, "draining", "asking is not evidence");
    assert.ok(await didEventually(async () => existsSync(asked)));
    idle.settle();
    assert.equal((await act("commit")).state, "committed");
    await act("release");
});

test("work the worker has not yet reported prevents the commit, and expiry restores service", { timeout: 20_000 }, async (t) => {
    const { act, base, socket } = await ingressFixture(t);
    await (await fetch(`${base}/hold-before-report`)).text();
    const drained = await act("prepare", 1500);
    assert.deepEqual(drained.blockers, [], "every asynchronous count still reads zero");
    assert.equal((await act("commit", 1500)).state, "draining", "the worker's own fence is the evidence, not the counts");
    assert.ok(await didEventually(async () => (await queryIngressMaintenance(socket, TOKEN))?.state === "open"));
    assert.equal(await (await fetch(base)).text(), "active");
});

test("a turn reserved while the worker is fencing prevents the commit and keeps its reservation", { timeout: 20_000 }, async (t) => {
    const { act, base, releases, socket } = await ingressFixture(t, "delay_ack");
    const client = new SharedRouterStateClient({ socketPath: routerSharedStateSocketPath(socket), generationId: "active", onSync: () => {} });
    t.after(() => client.close());
    await client.connectAndSync();
    await act("prepare");
    const commit = act("commit");
    assert.ok(await didEventually(async () => existsSync(path.join(releases, "active.retirement-probe"))));
    // The shared authority refuses once maintenance closes it, so a late
    // worker-side reservation cannot slip in behind the fence.
    await assert.rejects(
        client.call("try_acquire_subagent_slot", { generationId: "active", sessionKey: "late", perSessionLimit: 1 }),
        /admission is closed/u
    );
    await client.call("update_active_provider_requests", { generationId: "active", counts: { claude: 1 } });
    await writeFile(path.join(releases, "active.allow-probe"), "reply");
    const blocked = await commit;
    assert.equal(blocked.state, "draining");
    assert.deepEqual(blocked.blockers, [{ kind: "provider_requests", count: 1, isSettling: true }]);
    await client.call("update_active_provider_requests", { generationId: "active", counts: {} });
    assert.equal((await act("commit")).state, "committed");
    await act("release");
    assert.equal(await (await fetch(base)).text(), "active");
});

test("a worker that never acknowledges its fence is neither committed nor reported open", { timeout: 20_000 }, async (t) => {
    const { act, base } = await ingressFixture(t, "lost_ack");
    await act("prepare");
    assert.equal((await act("commit")).state, "reopening");
    const refused = await fetch(base);
    assert.equal(refused.status, 503);
    assert.deepEqual(await refused.json(), { error: { code: "router_maintenance" } });
});

test("a worker crash during a drain ends it, and the Router recovers", { timeout: 20_000 }, async (t) => {
    const { act, base, socket } = await ingressFixture(t);
    const pid = Number(await (await fetch(`${base}/pid`)).text());
    await act("prepare", 60_000);
    process.kill(pid);
    const status = await waitForStatus(socket, (current) => current.ready === true && current.activeGenerationId !== "active");
    assert.notEqual(status.activeGenerationId, null);
    assert.equal((await queryIngressMaintenance(socket, TOKEN))?.state, "open");
});

test("the client refuses unsettling work without closing admission, and releases a drain that times out", async () => {
    const challenge = randomUUID();
    const incarnation = { id: randomUUID(), pid: 42 };
    const status = (state: IngressMaintenanceStatus["state"], blockers: readonly IngressMaintenanceBlocker[] = []): IngressMaintenanceStatus => ({
        protocolVersion: INGRESS_MAINTENANCE_PROTOCOL_VERSION,
        incarnation,
        challenge,
        state,
        expiresInMs: state === "open" || state === "reopening" ? null : 30_000,
        blockers
    });
    const run = async (overrides: Partial<RouterMaintenanceControl>) => {
        const actions: string[] = [];
        let now = 0;
        const outcome = await drainRouterIngress({
            query: async () => status("open"),
            request: async (action) => {
                actions.push(action);
                return status(action === "commit" ? "committed" : "draining");
            },
            sleep: async (milliseconds) => {
                now += milliseconds;
            },
            now: () => now,
            ...overrides
        });
        return { actions, outcome };
    };
    const missing = await run({ query: async () => null });
    assert.ok("refusal" in missing.outcome);
    const pinned = await run({ query: async () => status("open", [{ kind: "session_affinity", count: 2, detail: "acp", isSettling: false }]) });
    assert.ok("refusal" in pinned.outcome);
    assert.match(pinned.outcome.refusal, /2 session_affinity \(acp\)/u);
    assert.deepEqual([...missing.actions, ...pinned.actions], [], "admission was never touched");

    const committed = await run({});
    assert.ok("lease" in committed.outcome);
    assert.equal(committed.outcome.lease.pid, 42);
    assert.equal(await committed.outcome.lease.confirm(), true);

    const requested: string[] = [];
    const busy = await run({
        request: async (action) => {
            requested.push(action);
            return status("draining", [HTTP_BLOCKER]);
        }
    });
    assert.ok("refusal" in busy.outcome);
    assert.match(busy.outcome.refusal, /1 http_requests/u);
    assert.equal(requested.at(0), "prepare");
    assert.equal(requested.at(-1), "release");

    const running: IngressMaintenanceBlocker = { kind: "delegated_executions", count: 1, isSettling: true };
    let reads = 0;
    const waited = await run({
        query: async () => {
            reads += 1;
            return reads === 3 ? null : status("open", reads < 5 ? [running] : []);
        }
    });
    assert.ok("lease" in waited.outcome, "running work, and one lost answer while waiting for it, are waited out");
    assert.equal(reads, 5);
    assert.deepEqual(waited.actions, ["prepare", "commit"], "admission stays open for the whole wait");
    const endless = await run({ query: async () => status("open", [running]) });
    assert.ok("refusal" in endless.outcome);
    assert.match(endless.outcome.refusal, /still running: 1 delegated_executions/u);
    assert.deepEqual(endless.actions, []);
    const stuck = await run({
        query: async () => status("open", [running, { kind: "xacpx_coordinator", count: 1, detail: "chatgpt:stuck", isSettling: false }])
    });
    assert.ok("refusal" in stuck.outcome);
    assert.match(stuck.outcome.refusal, /1 xacpx_coordinator \(chatgpt:stuck\); run `autodev xacpx list`/u);
    assert.doesNotMatch(stuck.outcome.refusal, /delegated_executions/u, "work that ends by itself is not what the operator must resolve");
});

test("the client never adopts another challenge's committed lease or stale confirmation", async () => {
    const initial: IngressMaintenanceStatus = {
        protocolVersion: INGRESS_MAINTENANCE_PROTOCOL_VERSION,
        incarnation: { id: randomUUID(), pid: 42 },
        challenge: randomUUID(),
        state: "open",
        expiresInMs: null,
        blockers: []
    };
    const unrelated = { ...initial, challenge: randomUUID(), state: "committed" as const, expiresInMs: 30_000 };
    const prepare = { ...initial, state: "draining" as const, expiresInMs: 30_000 };
    const committed = { ...prepare, state: "committed" as const };
    let nextCommit: IngressMaintenanceStatus = unrelated;
    let releases = 0;
    const control: RouterMaintenanceControl = {
        query: async () => initial,
        request: async (action, request) => {
            assert.equal(request.challenge, initial.challenge);
            if (action === "prepare") return prepare;
            if (action === "commit") return nextCommit;
            releases += 1;
            return { ...initial, challenge: randomUUID() };
        },
        sleep: async () => {}
    };
    assert.ok("refusal" in (await drainRouterIngress(control)));
    assert.equal(releases, 1, "a foreign committed acknowledgement is not a replacement lease");
    nextCommit = committed;
    const outcome = await drainRouterIngress(control);
    assert.ok("lease" in outcome);
    assert.equal(await outcome.lease.confirm(), true);
    nextCommit = unrelated;
    assert.equal(await outcome.lease.confirm(), false);
    nextCommit = { ...committed, expiresInMs: 0 };
    assert.equal(await outcome.lease.confirm(), false);
    await outcome.lease.release();
});

function spawnIngress(directory: string, releases: string, socket: string, entry: string): { child: ChildProcess; stderr: () => string } {
    const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../src/router/ingress-main.ts")], {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
            HOME: directory,
            CODEX_HOME: directory,
            CODEX_MODEL_ROUTER_PORT: "0",
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
            AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: socket,
            AUTODEV_ROUTER_INITIAL_GENERATION_ID: "initial",
            AUTODEV_ROUTER_INITIAL_WORKER_ENTRY: entry,
            AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000",
            AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none"
        }
    });
    let output = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
    });
    return { child, stderr: () => output };
}

test("a real ingress process is replaced only from its own proof, and its successor honors no older lease", { timeout: 40_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adm-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
    const children: ChildProcess[] = [];
    const start = async () => {
        const started = spawnIngress(directory, releases, socket, entry);
        children.push(started.child);
        const isServing = async (): Promise<boolean> => (await queryIngressStatus(socket, TOKEN))?.ready === true;
        assert.ok(await didEventually(isServing, 15_000), started.stderr());
        return { ...started, exited: once(started.child, "exit") };
    };
    t.after(async () => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await removeTestDirectory(directory);
    });
    const control: RouterMaintenanceControl = {
        query: () => queryIngressMaintenance(socket, TOKEN),
        request: (action, request) => requestIngressMaintenance(socket, TOKEN, action, request),
        sleep: async (milliseconds) => {
            await delay(milliseconds);
        }
    };

    const first = await start();
    const outcome = await drainRouterIngress(control);
    assert.ok("lease" in outcome, JSON.stringify(outcome));
    assert.equal(outcome.lease.pid, first.child.pid);
    assert.equal(await outcome.lease.confirm(), true);
    first.child.kill("SIGTERM");
    await first.exited;
    assert.match(first.stderr(), /after verified planned maintenance/u);

    const second = await start();
    assert.equal(await outcome.lease.confirm(), false, "a predecessor's lease cannot authorize stopping its successor");
    assert.equal((await queryIngressMaintenance(socket, TOKEN))?.state, "open");
    second.child.kill("SIGTERM");
    await second.exited;
    assert.match(second.stderr(), /without a maintenance commit/u);
});
