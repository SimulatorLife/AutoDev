import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import type { HostPressureReading } from "@simulatorlife/autodev-core";

import { readControlApiRuntimeStatus, readHostPressure } from "../src/control-api/runtime-status.ts";
import { ensureIngressControlSecret, ingressControlSocketPath } from "../src/platform/install-state.ts";
import { HostPressureMonitor } from "../src/shared/host-pressure/host-pressure-monitor.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";

/**
A reading made by the real monitor, so the contract is checked against what
the ingress publishes and not against a second description of it.
*/
async function monitoredReading(): Promise<HostPressureReading> {
    const samples: (() => void)[] = [];
    const monitor = new HostPressureMonitor({
        collect: () =>
            Promise.resolve({
                platform: "linux",
                cpu: null,
                memInfo: "MemAvailable: 200 kB\n",
                vmStat: null,
                cpuPressure: undefined,
                memoryPressure: undefined
            }),
        schedule: (callback) => {
            samples.push(callback);
            return () => {};
        }
    });
    monitor.start();
    samples[0]?.();
    await nextTurn();
    const reading = monitor.read();
    await monitor.stop();
    assert.ok(reading);
    return reading;
}

test(
    "the Runtime status carries the ingress's own host reading, and nothing in place of one",
    { skip: process.platform === "win32" && "the ingress listens on a Unix socket" },
    async () => {
        const codexHome = createShortTemporaryDirectory("ahp-", DAEMON_SOCKET_RESERVED_BYTES);
        const reading = await monitoredReading();
        let published: unknown = reading;
        let authorization: string | undefined;
        const ingress = createServer((request, response) => {
            authorization = request.headers.authorization;
            response.end(JSON.stringify({ ready: true, hostPressure: published }));
        });
        try {
            // Without an installed ingress there is nobody to ask.
            assert.equal(await readHostPressure(codexHome), null);
            const { token } = await ensureIngressControlSecret(codexHome);
            // An installed ingress that does not answer is not a reading either.
            assert.equal(await readHostPressure(codexHome), null);

            await new Promise<void>((resolve) => ingress.listen(ingressControlSocketPath(codexHome), resolve));
            const observed = await readHostPressure(codexHome);
            assert.deepEqual(observed, reading);
            assert.equal(authorization, `Bearer ${token}`);
            assert.deepEqual(readControlApiRuntimeStatus(Date.now(), observed).hostPressure, reading);

            for (const unusable of [null, undefined, { ...reading, snapshot: { platform: "linux" } }]) {
                published = unusable;
                assert.equal(await readHostPressure(codexHome), null);
            }
            assert.equal("hostPressure" in readControlApiRuntimeStatus(Date.now(), null), false);
        } finally {
            ingress.close();
            rmSync(codexHome, { recursive: true, force: true });
        }
    }
);
