import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installCommandOptionsSchema, runInstallCommand } from "@simulatorlife/autodev-runtime/platform/install-command";

import { assertRouterCanBeHandedOver, type RouterHandoverEvidence } from "../../runtime/src/platform/router-handover-preflight.ts";
import {
    INGRESS_MAINTENANCE_PATH,
    INGRESS_MAINTENANCE_PROTOCOL_VERSION,
    ingressControlSocketPath,
    ingressControlTokenFile,
    type IngressMaintenanceBlocker,
    type IngressMaintenanceStatus,
    type IngressStatusResponse
} from "../../runtime/src/shared/router-ingress-client.ts";
import { captureStderr, createRouterIngressTemporaryDirectory } from "../support/test-helpers.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const STUCK: IngressMaintenanceBlocker = { kind: "xacpx_coordinator", count: 1, detail: "chatgpt:stuck", isSettling: false };
const RUNNING: IngressMaintenanceBlocker = { kind: "delegated_executions", count: 2, isSettling: true };

const STATUS: IngressStatusResponse = {
    ready: true,
    activeGenerationId: "active",
    activeReleaseName: null,
    ingressReleaseName: null,
    rollbackGenerationId: null,
    generations: []
};

function maintenance(blockers: readonly IngressMaintenanceBlocker[]): IngressMaintenanceStatus {
    return {
        protocolVersion: INGRESS_MAINTENANCE_PROTOCOL_VERSION,
        incarnation: { id: randomUUID(), pid: 42 },
        challenge: randomUUID(),
        state: "open",
        expiresInMs: null,
        blockers
    };
}

test("only a release that replaces the Router is refused for work the Router would lose, or announced as waiting", async () => {
    const check = async (blockers: readonly IngressMaintenanceBlocker[] | "silent" | null, isIngressChanging: boolean) => {
        let comparisons = 0;
        const evidence: RouterHandoverEvidence = {
            query: async () => (blockers ? { status: STATUS, maintenance: blockers === "silent" ? null : maintenance(blockers) } : null),
            doesIngressChange: async () => {
                comparisons += 1;
                return isIngressChanging;
            }
        };
        const [outcome, stderr] = await captureStderr(async () => {
            const [result] = await Promise.allSettled([assertRouterCanBeHandedOver("/checkout", "/codex", evidence)]);
            return result;
        });
        return { comparisons, error: outcome.status === "rejected" ? (outcome.reason as Error) : null, stderr };
    };
    for (const quiet of [null, [], [{ kind: "http_requests", count: 1, isSettling: true }]] as const) {
        assert.deepEqual(await check(quiet, true), { comparisons: 0, error: null, stderr: "" });
    }
    assert.deepEqual(await check([STUCK, RUNNING], false), { comparisons: 1, error: null, stderr: "" }, "a worker-only release needs no hand-over");
    const refused = await check([STUCK, RUNNING], true);
    assert.match(refused.error?.message ?? "", /chatgpt:stuck.*autodev xacpx inspect.*Nothing was installed or changed/su);
    const silent = await check("silent", true);
    assert.match(silent.error?.message ?? "", /does not report the work it owns.*Nothing was installed or changed/su);
    assert.deepEqual(await check("silent", false), { comparisons: 1, error: null, stderr: "" });
    const waiting = await check([RUNNING], true);
    assert.equal(waiting.error, null);
    assert.match(waiting.stderr, /2 delegated_executions.*waits up to 10 minutes/su);
});

test("an install whose Router cannot be handed over changes nothing", async (t) => {
    const home = createRouterIngressTemporaryDirectory("ihp-", ".codex");
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const codexHome = path.join(home, ".codex");
    const socket = ingressControlSocketPath(codexHome);
    mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    writeFileSync(ingressControlTokenFile(codexHome), "isolated-ingress-management-secret-0123456789", { mode: 0o600 });
    const requests: string[] = [];
    const ingress = createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(request.url === INGRESS_MAINTENANCE_PATH ? maintenance([STUCK]) : STATUS));
    });
    await new Promise<void>((resolve) => {
        ingress.listen(socket, resolve);
    });
    t.after(() => ingress.close());
    const contents = () => new Set(readdirSync(home, { recursive: true, encoding: "utf8" }));
    const before = contents();
    // A second barrier: should the check ever let this through, the missing
    // credential stops the installer before it changes this machine.
    const previousDisable = process.env.AUTODEV_DISABLE_KEYCHAIN;
    process.env.AUTODEV_DISABLE_KEYCHAIN = "0";
    t.after(() => {
        if (previousDisable === undefined) delete process.env.AUTODEV_DISABLE_KEYCHAIN;
        else process.env.AUTODEV_DISABLE_KEYCHAIN = previousDisable;
    });
    await assert.rejects(
        runInstallCommand(installCommandOptionsSchema.parse({}), {
            repositoryRoot,
            home,
            codexHome,
            keychainDeps: {
                platform: "darwin",
                runSecurity: () => {
                    throw new Error("not found");
                }
            }
        }),
        /cannot be handed over: .*chatgpt:stuck/u
    );
    assert.deepEqual(contents(), before);
    assert.ok(
        requests.every((request) => request.startsWith("GET ")),
        "asking closes nothing"
    );
});
