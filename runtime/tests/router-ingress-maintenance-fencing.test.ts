import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type IngressAdmission, IngressMaintenance, MaintenanceRefusedError } from "../src/router/ingress-maintenance.ts";
import {
    INGRESS_MAINTENANCE_PROTOCOL_VERSION,
    type IngressMaintenanceRequest,
    type IngressMaintenanceStatus,
    queryIngressMaintenance,
    requestIngressMaintenance
} from "../src/shared/router-ingress-client.ts";

function refused(code: string): (error: unknown) => boolean {
    return (error) => error instanceof MaintenanceRefusedError && error.code === code;
}

test("a spent maintenance challenge stays spent across A/B/A and an abandoned prepare", async (t) => {
    let admission: IngressAdmission = "open";
    let closeCount = 0;
    const maintenance = new IngressMaintenance({
        setAdmission: (value) => {
            admission = value;
        },
        blockers: () => [],
        close: async () => {
            closeCount += 1;
            return true;
        },
        settleIdle: () => {},
        reopen: async () => true,
        onReopened: () => {}
    });
    t.after(() => maintenance.stop());
    const request = (): IngressMaintenanceRequest => ({
        incarnation: maintenance.incarnation.id,
        challenge: maintenance.getStatus().challenge,
        nonce: randomUUID()
    });
    const first = request();
    assert.equal(maintenance.prepare(first).state, "draining");
    assert.equal(maintenance.prepare(first).challenge, first.challenge, "lost prepare reply renews only this challenge");
    const competing = { ...first, nonce: randomUUID() };
    assert.throws(() => maintenance.prepare(competing), refused("maintenance_in_progress"));
    await assert.rejects(maintenance.commit(competing), refused("maintenance_in_progress"));
    await assert.rejects(maintenance.release(competing), refused("maintenance_in_progress"));
    assert.equal((await maintenance.commit(first)).state, "committed");
    assert.equal((await maintenance.commit(first)).state, "committed");
    assert.equal(closeCount, 1);
    const firstReleased = await maintenance.release(first);
    assert.equal(firstReleased.state, "open");
    assert.notEqual(firstReleased.challenge, first.challenge);
    assert.deepEqual(await maintenance.release(first), firstReleased, "exact lost release reply is recoverable");

    const second = request();
    maintenance.prepare(second);
    assert.throws(() => maintenance.prepare(first), refused("maintenance_not_prepared"));
    await assert.rejects(maintenance.commit(first), refused("maintenance_not_prepared"));
    await assert.rejects(maintenance.release(first), refused("maintenance_not_prepared"));
    assert.equal(admission, "owned_only");
    await maintenance.commit(second);
    await maintenance.release(second);
    assert.throws(() => maintenance.prepare(first), refused("maintenance_not_prepared"), "A must remain spent after B ends");
    assert.throws(() => maintenance.prepare(second), refused("maintenance_not_prepared"));
    assert.equal(admission, "open");

    const abandoned = request();
    assert.equal((await maintenance.release(abandoned)).state, "open", "release may arrive before its in-flight prepare");
    assert.throws(() => maintenance.prepare(abandoned), refused("maintenance_not_prepared"));
    assert.equal(admission, "open");
});

test("maintenance client refuses old or unrelated acknowledgements over an isolated control socket", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "adm-fence-"));
    const socket = path.join(directory, "control.sock");
    const incumbent: IngressMaintenanceStatus = {
        protocolVersion: INGRESS_MAINTENANCE_PROTOCOL_VERSION,
        incarnation: { id: randomUUID(), pid: process.pid },
        challenge: randomUUID(),
        state: "open",
        expiresInMs: null,
        blockers: []
    };
    const { protocolVersion: _version, challenge: _challenge, ...oldStatus } = incumbent;
    let reply: unknown = oldStatus;
    const server = createServer((_request, response) => response.end(JSON.stringify(reply)));
    server.listen(socket);
    await once(server, "listening");
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
    });
    const request = { incarnation: incumbent.incarnation.id, challenge: incumbent.challenge, nonce: randomUUID() };
    const call = (action: "prepare" | "commit" | "release") => requestIngressMaintenance(socket, "fixture-only", action, request);
    assert.equal(await queryIngressMaintenance(socket, "fixture-only"), null, "legacy protocol has no replay-safe challenge");
    await assert.rejects(call("prepare"), /unverifiable/u);
    reply = incumbent;
    assert.deepEqual(await queryIngressMaintenance(socket, "fixture-only"), incumbent);
    reply = { ...incumbent, state: "committed", expiresInMs: 30_000, challenge: randomUUID() };
    await assert.rejects(call("commit"), /requested challenge/u);
    reply = { ...incumbent, state: "committed", expiresInMs: 30_000, incarnation: { ...incumbent.incarnation, id: randomUUID() } };
    await assert.rejects(call("commit"), /unverifiable/u);
    reply = { ...incumbent, state: "committed", expiresInMs: 0 };
    await assert.rejects(call("commit"), /no longer verified/u);
    reply = { ...incumbent, state: "committed", expiresInMs: 30_000, blockers: [{ kind: "http_requests", count: 1, isSettling: true }] };
    await assert.rejects(call("commit"), /no longer verified/u);
    reply = { ...incumbent, state: "committed", expiresInMs: 30_000 };
    assert.equal((await call("commit")).state, "committed");
    await assert.rejects(call("release"), /unverifiable/u);
    reply = { ...incumbent, challenge: randomUUID() };
    assert.equal((await call("release")).state, "open");
});
