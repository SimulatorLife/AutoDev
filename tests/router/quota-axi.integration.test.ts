import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path, { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    type ControlApiProvidersResponse,
    publicQuotaEntry
} from "@simulatorlife/autodev-core";

import { quotaAxiArguments } from "../../runtime/src/router/quota-poll.ts";
import { createRouterIngressTemporaryDirectory } from "../support/test-helpers.ts";

const CONTROL_API_TOKEN = "quota-axi-integration-test-token-0123456789";
const CONTROL_API_ACTOR = "quota-viewer";
const QUOTA_AXI_SNAPSHOT = fileURLToPath(new URL("../fixtures/quota-axi-snapshot.json", import.meta.url));
const RUNTIME_ROOT = fileURLToPath(new URL("../../runtime", import.meta.url));
const QUOTA_AXI_BIN = join(RUNTIME_ROOT, "node_modules", ".bin", "quota-axi");
const ROUTER_ENTRY = join(RUNTIME_ROOT, "src", "router", "server.ts");

interface PersistedQuotaPoll {
    readonly report?: { readonly providers: unknown };
    readonly readAt?: Readonly<Record<string, number>>;
}

/**
The router's persisted quota poll, once its debounced state write lands.
*/
async function persistedQuotaPoll(stateFile: string): Promise<PersistedQuotaPoll | null> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
            const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
                quotaPoll?: PersistedQuotaPoll;
            };
            if (state.quotaPoll?.report) return state.quotaPoll;
        } catch {
            // The first state write is debounced.
        }
        await delay(100);
    }
    return null;
}

/**
Stops the router, escalating to SIGKILL after a grace period. Both signals
settle the same exit promise: a router killed by SIGTERM before it installed
its handler exits with a signal and no exit code, and its one exit event has
already fired by the time a second listener would be added.
*/
async function stopRouter(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const outcome = await Promise.race([exited, delay(5000, "timeout")]);
    if (outcome !== "timeout") return;
    child.kill("SIGKILL");
    await exited;
}

function providersEndpoint(port: number): string {
    return `http://127.0.0.1:${port}${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`;
}

async function readProvidersReport(response: Response): Promise<ControlApiProvidersResponse | null> {
    const payload = (await response.json()) as {
        readonly ok?: boolean;
        readonly data?: ControlApiProvidersResponse;
    };
    return payload.ok === true && payload.data ? payload.data : null;
}

test("[serial] the router publishes the quota-axi CLI output with the audit tier removed on the providers API", async () => {
    const temporaryDirectory = createRouterIngressTemporaryDirectory("qa-");
    const temporaryHome = realpathSync(temporaryDirectory);
    // The expected reading is the one the Runtime asks for: the same command
    // line, from the Runtime's own owner of it, and the same public tier the
    // Runtime publishes. A test that spelled the flags out itself would be a
    // second answer to "what does the Runtime read?", and the two would drift
    // the moment the read changed.
    const arguments_ = quotaAxiArguments({ providers: null, deferred: new Set() });
    const commandOutput = execFileSync(QUOTA_AXI_BIN, arguments_, {
        cwd: RUNTIME_ROOT,
        encoding: "utf8",
        env: {
            ...process.env,
            CODEX_HOME: temporaryHome,
            QUOTA_AXI_SNAPSHOT,
            PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter)
        }
    });
    const expectedQuotaAxi = JSON.parse(commandOutput) as NonNullable<ControlApiProvidersResponse["quotaAxi"]>;
    const portReservation = createServer();
    portReservation.listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const address = portReservation.address();
    assert.ok(address && typeof address === "object");
    await new Promise<void>((resolve, reject) => {
        portReservation.close((error) => (error ? reject(error) : resolve()));
    });

    const child = spawn(process.execPath, [ROUTER_ENTRY], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0",
            CODEX_HOME: temporaryHome,
            CODEX_ROUTER_STATE_FILE: join(temporaryHome, "router-state.json"),
            AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
            AUTODEV_CONTROL_API_LISTEN_PORT: String(address.port),
            AUTODEV_CONTROL_API_TOKEN: CONTROL_API_TOKEN,
            AUTODEV_CONTROL_VIEWERS: CONTROL_API_ACTOR,
            AUTODEV_CONTROL_OPERATORS: "",
            QUOTA_AXI_SNAPSHOT
        },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let processOutput = "";
    child.stdout.on("data", (chunk: Buffer) => {
        processOutput += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
        processOutput += chunk.toString();
    });

    try {
        const endpoint = providersEndpoint(address.port);
        let report: ControlApiProvidersResponse | null = null;
        let lastResponse = "no response";
        for (let attempt = 0; attempt < 150; attempt += 1) {
            if (child.exitCode !== null) {
                throw new Error(`Router exited with ${child.exitCode}: ${processOutput}`);
            }
            try {
                const response = await fetch(endpoint, {
                    headers: {
                        authorization: `Bearer ${CONTROL_API_TOKEN}`,
                        "x-autodev-actor": CONTROL_API_ACTOR
                    }
                });
                if (response.ok) {
                    const body = await readProvidersReport(response);
                    if (body && body.quotaAxi !== null) {
                        report = body;
                        break;
                    }
                    lastResponse = body ? "200 with null quotaAxi" : "200 without operation data";
                } else {
                    lastResponse = `${response.status}: ${await response.text()}`;
                }
            } catch {
                // The router's HTTP listeners are started separately during boot.
            }
            await delay(100);
        }

        assert.ok(report, `quota-axi report was not published (${lastResponse}): ${processOutput}`);
        assert.equal(report.schema, "autodev-control-providers-v5");
        assert.equal(report.quotaAxi?.schemaVersion, 5);
        assert.ok(Number.isFinite(Date.parse(report.quotaAxi!.generatedAt)));
        assert.deepEqual(
            report.quotaAxi?.providers,
            expectedQuotaAxi.providers.map((entry) => publicQuotaEntry(entry))
        );
        assert.ok(report.quotaAxi!.providers.some(({ provider }) => provider === "agy"));
        const quotaProviderIds: readonly string[] = report.quotaAxi!.providers.map(({ provider }) => provider);
        assert.equal(quotaProviderIds.includes("antigravity-gemini"), false, "quota-axi provider identities are not rewritten to AutoDev route ids");

        const agy = report.quotaAxi!.providers.find(({ provider }) => provider === "agy");
        assert.ok(agy);
        assert.deepEqual(
            agy.windows.map(({ id, kind, percentRemaining, resetsAt }) => ({
                id,
                kind,
                percentRemaining,
                resetsAt
            })),
            [
                {
                    id: "gemini_weekly",
                    kind: "weekly",
                    percentRemaining: 37.25,
                    resetsAt: "2040-11-13T18:00:00.000Z"
                },
                {
                    id: "unmeasured",
                    kind: "unknown",
                    percentRemaining: undefined,
                    resetsAt: undefined
                }
            ]
        );
        assert.deepEqual(agy.state, {
            status: "fresh",
            stale: false,
            refreshedAt: "2026-11-13T17:00:00.000Z",
            reused: true
        });
        assert.equal(agy.quotaSemantics?.status, "partial");
        assert.equal(agy.quotaSemantics?.effectiveAvailability[0]?.status, "known");
        assert.deepEqual(agy.quotaSemantics?.unresolvedWindowIds, ["unmeasured"]);

        const claude = report.quotaAxi!.providers.find(({ provider }) => provider === "claude");
        assert.ok(claude, "Claude quota windows reach the providers API");
        assert.deepEqual(
            claude.windows.map(({ id, kind, percentRemaining, resetsAt }) => ({
                id,
                kind,
                percentRemaining,
                resetsAt
            })),
            [
                {
                    id: "five_hour",
                    kind: "session",
                    percentRemaining: 72,
                    resetsAt: "2040-11-13T18:00:00.000Z"
                },
                {
                    id: "seven_day",
                    kind: "weekly",
                    percentRemaining: 41,
                    resetsAt: "2040-11-13T18:00:00.000Z"
                }
            ]
        );
        assert.ok(
            report.providers.every((provider) => !("quota" in provider) && !("quota" in (provider.health ?? {}))),
            "quota reports remain separate from routing health"
        );

        // The poll's record outlives the process, so a restarted router keeps
        // each vendor's retry moment and read interval instead of asking them all
        // again the moment it comes up.
        const persisted = await persistedQuotaPoll(join(temporaryHome, "router-state.json"));
        assert.ok(persisted, `quota poll was not persisted: ${processOutput}`);
        assert.deepEqual(persisted.report?.providers, report.quotaAxi!.providers);
        assert.ok(Number.isFinite(persisted.readAt?.claude));
    } finally {
        await stopRouter(child);
        rmSync(temporaryHome, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100
        });
    }
});

test("[serial] the router includes the resolved agy CLI directory on quota-axi PATH", async () => {
    const temporaryHomeDirectory = createRouterIngressTemporaryDirectory("qagy-");
    const temporaryHome = realpathSync(temporaryHomeDirectory);
    const fakeBinDirectory = join(temporaryHome, ".local", "bin");
    const temporaryDirectory = join(temporaryHome, "tmp");
    mkdirSync(fakeBinDirectory, { recursive: true });
    mkdirSync(temporaryDirectory, { recursive: true });
    const fakeAgyPath = join(fakeBinDirectory, "agy");
    const fakeAgyPayload = {
        command: {
            name: "/quota",
            data: {
                groups: [
                    {
                        displayName: "Gemini",
                        buckets: [
                            {
                                bucketId: "gemini_5h",
                                window: "5h",
                                remainingFraction: 0.65,
                                resetTime: "2040-01-01T00:00:00.000Z"
                            },
                            {
                                bucketId: "gemini_weekly",
                                window: "weekly",
                                remainingFraction: 0.85,
                                resetTime: "2040-01-01T00:00:00.000Z"
                            }
                        ]
                    }
                ]
            }
        }
    };
    writeFileSync(fakeAgyPath, "#!/bin/sh\necho '" + JSON.stringify(fakeAgyPayload) + "'\n");
    chmodSync(fakeAgyPath, 0o755);

    const portReservation = createServer();
    portReservation.listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const address = portReservation.address();
    assert.ok(address && typeof address === "object");
    await new Promise<void>((resolve, reject) => {
        portReservation.close((error) => (error ? reject(error) : resolve()));
    });

    const restrictedPath = [path.dirname(process.execPath), "/bin", "/usr/bin"].join(path.delimiter);

    const isolatedEnvironment: NodeJS.ProcessEnv = {
        PATH: restrictedPath,
        HOME: temporaryHome,
        TMPDIR: temporaryDirectory,
        CODEX_HOME: temporaryHome,
        XDG_CACHE_HOME: join(temporaryHome, ".cache"),
        XDG_CONFIG_HOME: join(temporaryHome, ".config"),
        XDG_DATA_HOME: join(temporaryHome, ".local", "share"),
        CLAUDE_CONFIG_DIR: join(temporaryHome, ".claude"),
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0",
        CODEX_ROUTER_STATE_FILE: join(temporaryHome, "router-state.json"),
        AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
        AUTODEV_CONTROL_API_LISTEN_PORT: String(address.port),
        AUTODEV_CONTROL_API_TOKEN: CONTROL_API_TOKEN,
        AUTODEV_CONTROL_VIEWERS: CONTROL_API_ACTOR,
        AUTODEV_CONTROL_OPERATORS: ""
    };

    const child = spawn(process.execPath, [ROUTER_ENTRY], {
        cwd: process.cwd(),
        env: isolatedEnvironment,
        stdio: ["ignore", "pipe", "pipe"]
    });
    let processOutput = "";
    child.stdout.on("data", (chunk: Buffer) => {
        processOutput += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
        processOutput += chunk.toString();
    });

    try {
        const endpoint = providersEndpoint(address.port);
        let report: ControlApiProvidersResponse | null = null;
        let lastResponse = "no response";
        for (let attempt = 0; attempt < 150; attempt += 1) {
            if (child.exitCode !== null) {
                throw new Error(`Router exited with ${child.exitCode}: ${processOutput}`);
            }
            try {
                const response = await fetch(endpoint, {
                    headers: {
                        authorization: `Bearer ${CONTROL_API_TOKEN}`,
                        "x-autodev-actor": CONTROL_API_ACTOR
                    }
                });
                if (response.ok) {
                    const body = await readProvidersReport(response);
                    if (body && body.quotaAxi !== null) {
                        report = body;
                        break;
                    }
                    lastResponse = body ? "200 with null quotaAxi" : "200 without operation data";
                } else {
                    lastResponse = `${response.status}: ${await response.text()}`;
                }
            } catch {
                // The router's HTTP listeners are started separately during boot.
            }
            await delay(100);
        }

        assert.ok(report, `quota-axi report was not published (${lastResponse}): ${processOutput}`);
        const agy = report.quotaAxi?.providers.find(({ provider }) => provider === "agy");
        assert.ok(agy, "Antigravity provider quota report is present");
        assert.equal(agy.state.status, "fresh");
        assert.deepEqual(
            agy.windows.map(({ id, kind, percentRemaining, resetsAt }) => ({
                id,
                kind,
                percentRemaining,
                resetsAt
            })),
            [
                {
                    id: "gemini_5h",
                    kind: "session",
                    percentRemaining: 65,
                    resetsAt: "2040-01-01T00:00:00.000Z"
                },
                {
                    id: "gemini_weekly",
                    kind: "weekly",
                    percentRemaining: 85,
                    resetsAt: "2040-01-01T00:00:00.000Z"
                }
            ]
        );
    } finally {
        await stopRouter(child);
        rmSync(temporaryHome, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100
        });
    }
});

test("[serial] a quota read that fails publishes no report and leaves the router serving", async () => {
    // quota-axi refuses a snapshot it cannot read with a validation status of
    // its own -- a status that is neither the clean exit nor the "every vendor
    // failed" exit that still carries an authoritative report. The router must
    // treat it as a failed read: no report, no crash, and a line that says why
    // the Console is showing no quota.
    const temporaryDirectory = createRouterIngressTemporaryDirectory("qaf-");
    const temporaryHome = realpathSync(temporaryDirectory);
    const unreadableSnapshot = join(temporaryHome, "no-such-snapshot.json");
    const portReservation = createServer();
    portReservation.listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const address = portReservation.address();
    assert.ok(address && typeof address === "object");
    await new Promise<void>((resolve, reject) => {
        portReservation.close((error) => (error ? reject(error) : resolve()));
    });

    const child = spawn(process.execPath, [ROUTER_ENTRY], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0",
            CODEX_HOME: temporaryHome,
            CODEX_ROUTER_STATE_FILE: join(temporaryHome, "router-state.json"),
            AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
            AUTODEV_CONTROL_API_LISTEN_PORT: String(address.port),
            AUTODEV_CONTROL_API_TOKEN: CONTROL_API_TOKEN,
            AUTODEV_CONTROL_VIEWERS: CONTROL_API_ACTOR,
            AUTODEV_CONTROL_OPERATORS: "",
            QUOTA_AXI_SNAPSHOT: unreadableSnapshot
        },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let processOutput = "";
    child.stdout.on("data", (chunk: Buffer) => {
        processOutput += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
        processOutput += chunk.toString();
    });

    try {
        const endpoint = providersEndpoint(address.port);
        let isFailureObserved = false;
        let lastResponse = "no response";
        for (let attempt = 0; attempt < 150; attempt += 1) {
            assert.equal(child.exitCode, null, `Router exited with ${child.exitCode}: ${processOutput}`);
            try {
                const response = await fetch(endpoint, {
                    headers: {
                        authorization: `Bearer ${CONTROL_API_TOKEN}`,
                        "x-autodev-actor": CONTROL_API_ACTOR
                    }
                });
                assert.equal(response.status, 200);
                const body = await readProvidersReport(response);
                assert.ok(body);
                // A read that produced no report must not be papered over with one.
                assert.equal(body.quotaAxi, null);
                lastResponse = "200 with null quotaAxi";
            } catch (error) {
                // The router's HTTP listeners are started separately during boot.
                if (error instanceof Error && error.name === "AssertionError") throw error;
            }
            if (processOutput.includes("quota-axi read failed")) {
                isFailureObserved = true;
                break;
            }
            await delay(100);
        }

        assert.ok(isFailureObserved, `the failed quota read was not reported (${lastResponse}): ${processOutput}`);
        assert.match(processOutput, /quota-axi read failed/u);
        // The router keeps serving after a failed read.
        const response = await fetch(endpoint, {
            headers: {
                authorization: `Bearer ${CONTROL_API_TOKEN}`,
                "x-autodev-actor": CONTROL_API_ACTOR
            }
        });
        assert.equal(response.status, 200);
        const body = await readProvidersReport(response);
        assert.ok(body);
        assert.equal(body.quotaAxi, null);
        assert.equal(child.exitCode, null);
    } finally {
        await stopRouter(child);
        rmSync(temporaryHome, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100
        });
    }
});
