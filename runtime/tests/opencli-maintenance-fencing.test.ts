import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { drainOpencliProxy } from "../src/platform/opencli-maintenance.ts";
import { createOpencliHealthServer } from "../src/providers/opencli.ts";
import { isReleaseSuperseded, OpencliMaintenanceOwner, retireWhenSuperseded } from "../src/providers/opencli-maintenance-owner.ts";
import {
    OPENCLI_MAINTENANCE_LEASE_MS,
    OPENCLI_MAINTENANCE_PROTOCOL_VERSION,
    type OpencliMaintenanceClaim,
    type OpencliMaintenanceStatus,
    queryOpencliMaintenance,
    requestOpencliMaintenance
} from "../src/shared/opencli-maintenance.ts";

function claimFrom(status: OpencliMaintenanceStatus | null): OpencliMaintenanceClaim {
    assert.ok(status);
    return { incarnation: status.incarnation.id, challenge: status.challenge, nonce: randomUUID() };
}

function httpControl(base: string, token: string) {
    return {
        query: () => queryOpencliMaintenance(base, token),
        request: (action: "drain" | "release", claim: OpencliMaintenanceClaim) => requestOpencliMaintenance(base, token, action, claim)
    };
}

async function browserService(t: TestContext) {
    let launches = 0;
    const token = "fixture-only";
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        run: async () => {
            launches += 1;
            throw new Error("browser work must not start");
        }
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        assert.equal(launches, 0);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { ...httpControl(base, token), base, token };
}

test("OpenCLI maintenance rejects delayed A/B/A, expired or released owners, and another incarnation", async (t) => {
    const control = await browserService(t);
    const a = claimFrom(await control.query());
    assert.equal((await control.request("drain", a))?.drainedFor, a.nonce);
    assert.equal((await control.request("drain", a))?.drainedFor, a.nonce, "a current holder may renew after a lost reply");
    const observed = await control.query();
    assert.equal(observed?.state, "drained");
    assert.equal(observed?.drainedFor, null, "status cannot hand another caller the owner's nonce");
    const competing = { ...a, nonce: randomUUID() };
    assert.equal(await control.request("drain", competing), null);
    assert.equal(await control.request("release", competing), null);
    const endedA = await control.request("release", a);
    assert.equal(endedA?.state, "open");
    assert.deepEqual(await control.request("release", a), endedA);
    const b = claimFrom(await control.query());
    assert.equal((await control.request("drain", b))?.drainedFor, b.nonce);
    assert.equal(await control.request("drain", a), null);
    assert.equal(await control.request("release", a), null);
    assert.equal((await control.request("release", b))?.state, "open");
    assert.equal(await control.request("drain", a), null, "A remains spent after B ends");
    assert.equal(await control.request("drain", b), null);
    assert.equal((await control.query())?.state, "open");

    const abandoned = claimFrom(await control.query());
    assert.equal((await control.request("release", abandoned))?.state, "open");
    assert.equal(await control.request("drain", abandoned), null, "release may beat a delayed initial drain");
    const lease = await drainOpencliProxy(control);
    assert.ok("lease" in lease);
    assert.equal(await lease.lease.confirm(), true);
    await lease.lease.release();
    assert.equal(await lease.lease.confirm(), false);
    assert.equal((await control.query())?.state, "open");

    const successor = await browserService(t);
    const successorStatus = await successor.query();
    assert.equal(successorStatus?.incarnation.pid, process.pid, "a reused PID is not a matching service incarnation");
    assert.notEqual(successorStatus?.incarnation.id, a.incarnation);
    assert.equal(await successor.request("drain", a), null);
    assert.equal(await successor.request("release", a), null);
    assert.equal((await successor.query())?.state, "open");
});

test("OpenCLI owner expires by monotonic deadline and never renews a spent or unverified turn", (t) => {
    let now = 0;
    let activeWork = 1;
    const owner = new OpencliMaintenanceOwner(
        () => activeWork,
        () => now
    );
    t.after(() => owner.stop());
    const busy = claimFrom(owner.status());
    assert.equal(owner.drain(busy)?.activeWork, 1);
    assert.equal(owner.isAdmissionClosed(), false);
    activeWork = 0;
    assert.equal(owner.drain(busy), null);
    const a = claimFrom(owner.status());
    assert.equal(owner.drain(a)?.state, "drained");
    now += OPENCLI_MAINTENANCE_LEASE_MS - 1;
    assert.equal(owner.drain(a)?.state, "drained");
    now += OPENCLI_MAINTENANCE_LEASE_MS + 1;
    assert.equal(owner.drain(a), null, "expiry decides even before an overdue timer runs");
    assert.equal(owner.isAdmissionClosed(), false);
    assert.equal(owner.release(a)?.state, "open");
    const b = claimFrom(owner.status());
    activeWork = -1;
    assert.equal(owner.drain(b), null, "invalid owner evidence is not zero");
    assert.equal(owner.isAdmissionClosed(), false);
    activeWork = 0;
    assert.equal(owner.drain(b), null, "unavailable evidence later recovering cannot resurrect a refused claim");
    const c = claimFrom(owner.status());
    assert.equal(owner.drain(c)?.state, "drained");
    activeWork = 1;
    assert.equal(owner.drain(c), null, "a late observed owner cannot renew a replacement proof");
    assert.equal(owner.release(c)?.state, "open");
    owner.stop();
    assert.equal(owner.status(), null);
    assert.equal(owner.isAdmissionClosed(), true);
});

test("OpenCLI clients refuse legacy, stale, and wrong-owner proof without stopping a service", async (t) => {
    const token = "fixture-only";
    const incarnation = { id: randomUUID(), pid: process.pid };
    const challenge = randomUUID();
    const open: OpencliMaintenanceStatus = {
        protocolVersion: OPENCLI_MAINTENANCE_PROTOCOL_VERSION,
        incarnation,
        challenge,
        state: "open",
        drainedFor: null,
        expiresInMs: null,
        activeWork: 0
    };
    let calls = 0;
    let reply: unknown = { pid: incarnation.pid, drainedFor: null, activeWork: 0 };
    const server = createServer((request, response) => {
        if (request.method === "POST") calls += 1;
        response.end(JSON.stringify(reply));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const control = httpControl(base, token);
    assert.equal(await control.query(), null);
    assert.ok("refusal" in (await drainOpencliProxy(control)));
    assert.equal(calls, 0, "old protocol was never asked to close admission");
    reply = open;
    const claim = claimFrom(await control.query());
    const valid = { ...open, state: "drained" as const, drainedFor: claim.nonce, expiresInMs: OPENCLI_MAINTENANCE_LEASE_MS };
    for (const invalid of [
        { ...valid, challenge: randomUUID() },
        { ...valid, incarnation: { ...incarnation, id: randomUUID() } },
        { ...valid, drainedFor: randomUUID() },
        { ...valid, expiresInMs: 0 },
        { ...valid, activeWork: 1 }
    ]) {
        reply = invalid;
        assert.equal(await control.request("drain", claim), null);
    }
    reply = valid;
    assert.equal((await control.request("drain", claim))?.drainedFor, claim.nonce);
    assert.equal(await control.request("release", claim), null, "a still-drained reply does not certify reopening");
    reply = { ...open, challenge: randomUUID() };
    assert.equal((await control.request("release", claim))?.state, "open");
});

test("a service whose release was replaced ends once idle, and never while it works or is drained", async () => {
    let activeWork = 1;
    let isSuperseded = false;
    let exits = 0;
    const owner = new OpencliMaintenanceOwner(() => activeWork);
    const exited = Promise.withResolvers<void>();
    const timer = retireWhenSuperseded(
        {
            isSuperseded: () => isSuperseded,
            didStopIdle: () => owner.didStopIdle(),
            exit: () => {
                exits += 1;
                exited.resolve();
            }
        },
        1
    );
    timer.ref();
    const ticks = () => new Promise((resolve) => setTimeout(resolve, 25));

    activeWork = 0;
    await ticks();
    assert.deepEqual([exits, owner.isAdmissionClosed()], [0, false], "the installed release is the running one");
    activeWork = 1;
    isSuperseded = true;
    await ticks();
    assert.deepEqual([exits, owner.isAdmissionClosed()], [0, false], "running work is left to finish");
    const claim = claimFrom(owner.status());
    activeWork = 0;
    assert.equal(owner.drain(claim)?.state, "drained");
    await ticks();
    assert.equal(exits, 0, "an installer that holds the drain decides");
    owner.release(claim);
    await exited.promise;
    assert.equal(owner.isAdmissionClosed(), true, "no turn is admitted on the way out");
    await ticks();
    assert.equal(exits, 1);
});

test("a release is superseded only when its entry resolves to another file", (t) => {
    const home = mkdtempSync(path.join(tmpdir(), "opencli-release-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    for (const release of ["a", "b"]) {
        mkdirSync(path.join(home, release));
        writeFileSync(path.join(home, release, "opencli.ts"), "");
    }
    const link = path.join(home, "src");
    const entry = path.join(link, "opencli.ts");
    const running = path.join(home, "a", "opencli.ts");
    symlinkSync("a", link);
    assert.equal(isReleaseSuperseded(entry, running), false);
    unlinkSync(link);
    assert.equal(isReleaseSuperseded(entry, running), false, "a missing entry is not another release");
    symlinkSync("b", link);
    assert.equal(isReleaseSuperseded(entry, running), true);
});

test("a slow service is asked again before an install calls it unanswerable", async () => {
    const owner = new OpencliMaintenanceOwner(() => 1);
    let queries = 0;
    const control = (answersAt: number) => ({
        query: async () => (++queries >= answersAt ? owner.status() : null),
        request: async (_action: "drain" | "release", claim: OpencliMaintenanceClaim) => owner.drain(claim)
    });
    assert.deepEqual(await drainOpencliProxy(control(3)), { refusal: "1 browser operation(s) are running" });
    queries = 0;
    const silent = await drainOpencliProxy(control(Infinity));
    assert.equal("refusal" in silent && silent.isUnanswered, true);
    assert.equal(queries, 3);
});
