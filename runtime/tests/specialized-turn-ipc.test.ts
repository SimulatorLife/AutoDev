import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { isRecordedProcessAlive } from "../src/mcp/command-process-tree.ts";
import { ManagedTransportReadiness } from "../src/router/managed-transport-readiness.ts";
import { loadRoutingConfig } from "../src/router/routing.ts";
import { admitManagedTurn, SharedRouterStateClient, SharedRouterStateServer } from "../src/router/shared-state-ipc.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../src/shared/managed-turn-receipt.ts";
import { seedMatureNativeEvidence } from "./support/mature-native-evidence.ts";

interface Allocation {
    readonly id: string;
    readonly receiptPath: string;
}

interface FixtureOptions {
    readonly provider?: string;
    readonly model?: string;
    readonly managedTransportReadiness?: ManagedTransportReadiness;
}

async function createFixture(t: test.TestContext, { provider = "codex", model = "gpt-6-luna", managedTransportReadiness }: FixtureOptions = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-specialized-"));
    const socketPath = path.join(directory, "state.sock");
    const makeServer = () =>
        new SharedRouterStateServer({
            socketPath,
            stateFile: () => path.join(directory, "state.json"),
            ...(managedTransportReadiness && { managedTransportReadiness })
        });
    const makeWorker = () => new SharedRouterStateClient({ socketPath, generationId: "fixture-worker", onSync: () => {} });
    const current = { server: makeServer(), worker: makeWorker() };
    t.after(async () => {
        current.worker.close();
        await current.server.close();
        await rm(directory, { recursive: true, force: true });
    });
    await seedMatureNativeEvidence(path.join(directory, "state.json"));
    await current.server.listen();
    await current.worker.connectAndSync();
    const providers = Object.keys(loadRoutingConfig().config.providers);
    await current.worker.call("patch_routing_policy", {
        routingPolicy: {
            disabledProviders: providers.filter((name) => name !== provider),
            roleAssignments: { [provider]: { subagent: { priority: 1, model } } },
            providerLimits: { [provider]: { perSession: null, acrossSessions: 1 } }
        }
    });
    await current.worker.call("report_persisted_sections", {
        sections: { providerModelDiscovery: { providers: [{ provider, models: [{ id: model }] }] } }
    });
    return {
        directory,
        socketPath,
        runningAgents: () =>
            current.worker.currentSnapshot?.agentOccupancy.running.map((agent) => ({ subject: agent.subject, provider: agent.provider })),
        standalone: () =>
            new SharedRouterStateClient({ socketPath, generationId: "standalone-fixture", clientKind: "standalone-allocation", onSync: () => {} }),
        worker: () => current.worker,
        turn: (subject: string) => ({ id: randomUUID(), role: "worker", subject, sessionId: subject, provider, model }),
        async reserveWorker(subject: string) {
            const id = randomUUID();
            const result = (await current.worker.call("reserve_managed_turn", {
                id,
                role: "worker",
                subject,
                sessionId: subject,
                provider,
                model,
                pid: process.pid
            })) as { reason: string | null; receiptPath?: string };
            if (result.reason === null) {
                assert.ok(result.receiptPath);
                const fd = openManagedTurnReceipt(result.receiptPath, id);
                try {
                    authorizeManagedTurnReceipt(fd);
                    settleManagedTurnReceipt(fd, true);
                } finally {
                    closeSync(fd);
                }
                assert.deepEqual(await current.worker.call("release_managed_turn", { id }), { ok: true });
            }
            return { reason: result.reason };
        },
        async restart() {
            current.worker.close();
            await current.server.close();
            Object.assign(current, { server: makeServer(), worker: makeWorker() });
            await current.server.listen();
            await current.worker.connectAndSync();
        }
    };
}

async function allocate(client: SharedRouterStateClient): Promise<Allocation> {
    return (await client.call("reserve_specialized_turn", {
        role: "smart",
        subject: "specialized-fixture",
        sessionId: "specialized-fixture"
    })) as Allocation;
}

test("specialized IPC recovers an unregistered allocation after connection loss and ingress restart", async (t) => {
    const fixture = await createFixture(t);
    const client = fixture.standalone();
    t.after(() => client.close());
    await client.connectAndSync();
    const first = await allocate(client);
    assert.equal(existsSync(first.receiptPath), true);
    assert.deepEqual(await fixture.reserveWorker("conflict"), { reason: "agent_limit_across_sessions" });
    client.close();
    await fixture.restart();
    assert.equal(existsSync(first.receiptPath), false);
    assert.deepEqual(await fixture.reserveWorker("recovered"), { reason: null });
});

test("a specialized allocation holds its slot at once and becomes active only after owned start evidence", async (t) => {
    const fixture = await createFixture(t);
    const client = fixture.standalone();
    t.after(() => client.close());
    await client.connectAndSync();
    const { id } = await allocate(client);
    assert.deepEqual(await fixture.reserveWorker("conflict"), { reason: "agent_limit_across_sessions" });
    assert.deepEqual(fixture.runningAgents(), []);
    assert.deepEqual(await client.call("authorize_specialized_turn", { id, pid: process.pid }), { ok: true });
    assert.deepEqual(await fixture.reserveWorker("still-held"), { reason: "agent_limit_across_sessions" });
    assert.deepEqual(fixture.runningAgents(), [], "supervisor registration only authorizes a future launch");
    assert.deepEqual(await client.call("report_managed_turn_lifecycle", { id, state: "started" }), { ok: true });
    assert.deepEqual(await fixture.reserveWorker("still-held-after-start"), { reason: "agent_limit_across_sessions" });
    assert.deepEqual(fixture.runningAgents(), [{ subject: "specialized-fixture", provider: "codex" }]);
});

test(
    "[host] specialized IPC retains capacity across launcher death and ingress restart until native descendants settle",
    { timeout: 60_000 },
    async (t) => {
        const fixture = await createFixture(t);
        const pidsFile = path.join(fixture.directory, "pids.json");
        const rootScript = [
            'const {spawn}=require("node:child_process");',
            'const {writeFileSync}=require("node:fs");',
            'const descendant=spawn("/bin/sleep",["120"],{detached:true,stdio:"ignore"});',
            "descendant.unref();",
            "writeFileSync(process.argv[1],JSON.stringify([process.pid,descendant.pid]));",
            "setInterval(()=>{},1000);"
        ].join("\n");
        const launchScript = [
            `import {SharedRouterStateClient} from ${JSON.stringify(new URL("../src/router/shared-state-ipc.ts", import.meta.url).href)};`,
            `import {runCodex} from ${JSON.stringify(new URL("../src/cli/provider-agent.ts", import.meta.url).href)};`,
            `const client=new SharedRouterStateClient({socketPath:${JSON.stringify(fixture.socketPath)},generationId:"launcher",clientKind:"standalone-allocation",onSync:()=>{}});`,
            "await client.connectAndSync();",
            'const a=await client.call("reserve_specialized_turn",{role:"smart",subject:"launcher",sessionId:"launcher"});',
            "process.send(a);",
            `await runCodex(process.execPath,["-e",${JSON.stringify(rootScript)},${JSON.stringify(pidsFile)}],process.env,false,client.disconnectSignal,{receiptPath:a.receiptPath,provider:a.provider,async authorizeSupervisor(pid){const r=await client.call("authorize_specialized_turn",{id:a.id,pid});if(!r.ok)throw new Error("authorization refused");},reportStarted(){client.notify("report_managed_turn_lifecycle",{id:a.id,state:"started"});}});`,
            'await client.call("release_managed_turn",{id:a.id});client.close();process.disconnect();'
        ].join("\n");
        const launcher = spawn(process.execPath, ["--input-type=module", "--eval", launchScript], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
        const exited = once(launcher, "exit");
        let pids: number[] = [];
        try {
            const [allocation] = await Promise.race([once(launcher, "message"), exited]);
            assert.equal(typeof allocation, "object", "launcher must receive a reservation");
            const receipt = (allocation as Allocation).receiptPath;
            assert.ok(await didWaitForProbe({ sleep: delay, probe: async () => existsSync(pidsFile) }, 10_000), "native execution did not start");
            pids = JSON.parse(await readFile(pidsFile, "utf8")) as number[];
            assert.equal(pids.length, 2);
            assert.ok(pids.every((pid) => isRecordedProcessAlive(pid)));
            assert.ok(
                await didWaitForProbe(
                    { sleep: delay, probe: async () => fixture.runningAgents()?.some((agent) => agent.subject === "launcher") === true },
                    10_000
                ),
                "actual specialized child start reaches ingress"
            );
            // Crash as soon as the child exists, without waiting for a
            // periodic supervisor snapshot to discover the detached process.
            assert.deepEqual(await fixture.reserveWorker("conflict"), { reason: "agent_limit_across_sessions" });
            launcher.kill("SIGKILL");
            await exited;
            await fixture.restart();
            // The first post-restart admission may already see verified settlement.
            // It must never succeed while either recorded fixture process remains.
            const recovered = await didWaitForProbe(
                {
                    sleep: delay,
                    probe: async () => {
                        const result = (await fixture.reserveWorker("after-crash")) as { reason: string | null };
                        if (result.reason !== null) return false;
                        assert.ok(
                            pids.every((pid) => !isRecordedProcessAlive(pid)),
                            "capacity released while a fixture process still existed"
                        );
                        assert.equal(existsSync(receipt), false, "settled reservation was not removed");
                        return true;
                    }
                },
                20_000
            );
            assert.equal(recovered, true);
        } finally {
            if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill("SIGKILL");
            await exited;
            for (const pid of pids) {
                if (isRecordedProcessAlive(pid)) {
                    try {
                        process.kill(pid, "SIGKILL");
                    } catch {
                        // The fixture exited concurrently.
                    }
                }
            }
        }
    }
);

test(
    "ingress periodically reclaims a retained managed OpenCLI turn from the authenticated durable browser authority",
    { timeout: 30_000 },
    async (t) => {
        const directory = await mkdtemp(path.join(tmpdir(), "ad-opencli-recovery-"));
        const socketPath = path.join(directory, "state.sock");
        const stateFile = () => path.join(directory, "state.json");
        const id = randomUUID();
        const provider = "opencli-chatgpt";
        const model = "opencli-chatgpt-balanced";
        const token = "fixture-opencli-authority";
        const date = new Date().toISOString();
        let isSettled = false;
        let requests = 0;
        const authority = createServer((request, response) => {
            if (request.method !== "GET" || request.url !== "/internal/role-turns/" + id || request.headers.authorization !== "Bearer " + token) {
                response.writeHead(401).end();
                return;
            }
            requests += 1;
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    ok: true,
                    durable: true,
                    execution: {
                        executionId: id,
                        role: "worker",
                        provider,
                        model,
                        conversationId: null,
                        state: isSettled ? "cancelled" : "running",
                        settled: isSettled,
                        settlementReason: isSettled ? "cancelled" : null,
                        result: null,
                        error: null,
                        createdAt: date,
                        updatedAt: date,
                        settledAt: isSettled ? date : null
                    }
                })
            );
        });
        await new Promise<void>((resolve) => authority.listen(0, "127.0.0.1", resolve));
        const previous = {
            CODEX_ROUTER_OPENCLI_API_KEY: process.env.CODEX_ROUTER_OPENCLI_API_KEY,
            CODEX_OPENCLI_PROXY_HOST: process.env.CODEX_OPENCLI_PROXY_HOST,
            CODEX_OPENCLI_PROXY_PORT: process.env.CODEX_OPENCLI_PROXY_PORT
        };
        process.env.CODEX_ROUTER_OPENCLI_API_KEY = token;
        process.env.CODEX_OPENCLI_PROXY_HOST = "127.0.0.1";
        process.env.CODEX_OPENCLI_PROXY_PORT = String((authority.address() as AddressInfo).port);
        const current = {
            server: new SharedRouterStateServer({ socketPath, stateFile }),
            worker: new SharedRouterStateClient({ socketPath, generationId: "browser-worker", onSync: () => {} })
        };
        t.after(async () => {
            current.worker.close();
            await current.server.close();
            authority.closeAllConnections();
            await new Promise<void>((resolve) => authority.close(() => resolve()));
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            await rm(directory, { recursive: true, force: true });
        });
        await seedMatureNativeEvidence(stateFile());
        await current.server.listen();
        await current.worker.connectAndSync();
        await current.worker.call("patch_routing_policy", {
            routingPolicy: {
                providerLimits: { [provider]: { perSession: null, acrossSessions: 1 } }
            }
        });
        await current.worker.call("report_persisted_sections", {
            sections: { providerModelDiscovery: { providers: [{ provider, models: [{ id: model }] }] } }
        });
        const reserve = (turnId: string, subject: string) =>
            current.worker.call("reserve_managed_turn", {
                id: turnId,
                role: "worker",
                subject,
                sessionId: subject,
                provider,
                model,
                pid: process.pid,
                transport: "opencli"
            }) as Promise<{ reason: string | null; receiptPath?: string }>;
        const first = await reserve(id, "original-browser-turn");
        assert.equal(first.reason, null);
        assert.ok(first.receiptPath);
        const fd = openManagedTurnReceipt(first.receiptPath, id);
        try {
            authorizeManagedTurnReceipt(fd);
            settleManagedTurnReceipt(fd, false);
        } finally {
            closeSync(fd);
        }
        current.worker.close();
        await current.server.close();
        Object.assign(current, {
            server: new SharedRouterStateServer({ socketPath, stateFile }),
            worker: new SharedRouterStateClient({ socketPath, generationId: "replacement-worker", onSync: () => {} })
        });
        await current.server.listen();
        await current.worker.connectAndSync();
        assert.equal((await reserve(randomUUID(), "next-browser-turn")).reason, "agent_limit_across_sessions");
        assert.ok(await didWaitForProbe({ sleep: delay, probe: async () => requests > 0 }, 8000));
        assert.equal((await reserve(randomUUID(), "next-browser-turn")).reason, "agent_limit_across_sessions");
        isSettled = true;
        assert.ok(await didWaitForProbe({ sleep: delay, probe: async () => !existsSync(first.receiptPath!) }, 8000));
        assert.ok(requests >= 2);
        const nextId = randomUUID();
        const next = await reserve(nextId, "next-browser-turn");
        assert.equal(next.reason, null);
        assert.ok(next.receiptPath);
        const nextFd = openManagedTurnReceipt(next.receiptPath, nextId);
        try {
            authorizeManagedTurnReceipt(nextFd);
            settleManagedTurnReceipt(nextFd, true);
        } finally {
            closeSync(nextFd);
        }
        assert.deepEqual(await current.worker.call("release_managed_turn", { id: nextId }), { ok: true });
    }
);

test("shared-state RPC dispatch rejects unknown or prototype action names and restricts standalone clients", async (t) => {
    const fixture = await createFixture(t);
    const worker = new SharedRouterStateClient({
        socketPath: fixture.socketPath,
        generationId: "worker-caller",
        onSync: () => {}
    });
    const standalone = fixture.standalone();
    try {
        await Promise.all([worker.connectAndSync(), standalone.connectAndSync()]);
        for (const action of ["nonexistent_action", "toString", "constructor"]) {
            await assert.rejects(worker.call(action as never, {}), /Unknown shared-state RPC action\./u);
        }
        for (const mutation of ["set_concurrency_limit", "patch_routing_policy"] as const) {
            await assert.rejects(standalone.call(mutation, {}), /Standalone allocation client cannot mutate Router state\./u);
        }
    } finally {
        worker.close();
        standalone.close();
    }
});

test("a worker whose reservation reply is lost gives the slot back", async (t) => {
    const fixture = await createFixture(t);
    const worker = fixture.worker();
    const turn = fixture.turn("lost-reply");
    let isReserved = false;
    const lossy: Pick<SharedRouterStateClient, "call" | "notify"> = {
        async call(action, payload) {
            const reply = (await worker.call(action, payload)) as { reason: string | null };
            isReserved = reply.reason === null;
            throw new Error("reply lost");
        },
        notify: (action, payload) => worker.notify(action, payload)
    };
    await assert.rejects(admitManagedTurn(lossy, turn, "acp"), /reply lost/u);
    assert.equal(isReserved, true, "the ingress had recorded the reservation");
    assert.deepEqual(await fixture.reserveWorker("next"), { reason: null });
});

test("a reservation withdrawn while its transport is still checked is never recorded", async (t) => {
    const probe = Promise.withResolvers<Response>();
    const probed = Promise.withResolvers<void>();
    const fixture = await createFixture(t, {
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-balanced",
        managedTransportReadiness: new ManagedTransportReadiness(() => {
            probed.resolve();
            return probe.promise;
        })
    });
    const worker = fixture.worker();
    const turn = { ...fixture.turn("slow"), pid: process.pid, transport: "opencli" };
    const admission = assert.rejects(worker.call("reserve_managed_turn", turn), /withdrawn by its worker/u);
    await probed.promise;
    assert.deepEqual(await worker.call("withdraw_managed_turn", { id: turn.id }), { ok: true });
    probe.resolve(Response.json({ provider: "opencli", status: "ok" }));
    await admission;
    assert.deepEqual(await worker.call("withdraw_managed_turn", { id: turn.id }), { ok: false }, "nothing was recorded");
});

test("a turn that may have run cannot be withdrawn", async (t) => {
    const fixture = await createFixture(t);
    const worker = fixture.worker();
    const bound = fixture.turn("bound");
    const admission = await admitManagedTurn(worker, bound, "acp");
    assert.ok(admission.reason === null);
    await worker.call("bind_managed_executor", { id: bound.id });
    assert.deepEqual(await worker.call("withdraw_managed_turn", { id: bound.id }), { ok: false }, "an executor is bound");
    assert.deepEqual(await fixture.reserveWorker("waiting"), { reason: "agent_limit_across_sessions" });
    settleManagedTurnReceipt(admission.receipt, true);
    closeSync(admission.receipt);
    assert.deepEqual(await worker.call("release_managed_turn", { id: bound.id }), { ok: true });

    const uncertain = fixture.turn("uncertain");
    const second = await admitManagedTurn(worker, uncertain);
    assert.ok(second.reason === null);
    settleManagedTurnReceipt(second.receipt, false);
    closeSync(second.receipt);
    assert.deepEqual(await worker.call("withdraw_managed_turn", { id: uncertain.id }), { ok: false }, "its outcome is recorded as uncertain");
});
