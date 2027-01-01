import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { resolveDurationMs, resolveServicePort } from "@simulatorlife/autodev-core";
import { LABEL_AUTODEV_CONSOLE } from "@simulatorlife/autodev-runtime/platform/console-ensure";
import type { ServiceDrainOutcome } from "@simulatorlife/autodev-runtime/platform/router-maintenance";
import {
    assessRouterIngress,
    createDefaultServiceRestartDependencies,
    doesIngressReleaseNeedReplacement,
    type KillSignal,
    LABEL_MODEL_ROUTER,
    MANAGED_SERVICE_LABELS,
    type ManagedServiceLabel,
    resolveServiceRestartOptions,
    restartModelRouter,
    restartServices,
    type ServiceRestartDependencies,
    type ServiceRestartOptions
} from "@simulatorlife/autodev-runtime/platform/service-restart";
import { LABEL_OPENCLI_PROXY } from "@simulatorlife/autodev-runtime/shared/opencli-maintenance";
import {
    ROUTER_INGRESS_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS
} from "@simulatorlife/autodev-runtime/shared/router-ingress-client";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "@simulatorlife/autodev-runtime/shared/short-temporary-directory";

import {
    observed,
    observeProcessCommandLine,
    observeProcessStart,
    observeTcpListeners,
    unavailable as unobserved
} from "../../runtime/src/shared/os-observation.ts";
import { runtimeSourceGenerationName, type RuntimeSourceTree } from "../../runtime/src/shared/runtime-source-release.ts";
import { captureStderr } from "../support/test-helpers.ts";

test("service restart options strictly validate Console address and bounded retry settings", () => {
    const defaults = resolveServiceRestartOptions({ HOME: "/home/test" });
    const empty = resolveServiceRestartOptions({
        HOME: "/home/test",
        AUTODEV_CONSOLE_PORT: "",
        AUTODEV_SERVICE_READY_ATTEMPTS: "",
        AUTODEV_SERVICE_READY_DELAY_MS: ""
    });
    for (const result of [defaults, empty]) {
        assert.equal(result.consolePort, 3300);
        assert.equal(result.readyAttempts, 400);
        assert.equal(result.readyDelayMs, 250);
    }

    const configured = resolveServiceRestartOptions({
        HOME: "/home/test",
        AUTODEV_CONSOLE_PORT: "4400",
        AUTODEV_SERVICE_READY_ATTEMPTS: "12",
        AUTODEV_SERVICE_READY_DELAY_MS: "0"
    });
    assert.equal(configured.consolePort, 4400);
    assert.equal(configured.readyAttempts, 12);
    assert.equal(configured.readyDelayMs, 0);

    assert.equal(resolveServiceRestartOptions({ AUTODEV_SERVICE_READY_DELAY_MS: "2147483647" }).readyDelayMs, 2_147_483_647);
    for (const port of ["4400abc", "0x1138", "+4400", "4400.0", " 4400", "4400 ", "0", "65536"]) {
        assert.throws(() => resolveServiceRestartOptions({ AUTODEV_CONSOLE_PORT: port }), RangeError, port);
    }
    for (const attempts of ["12tail", "1.2", "0", "10001"]) {
        assert.throws(() => resolveServiceRestartOptions({ AUTODEV_SERVICE_READY_ATTEMPTS: attempts }), RangeError, attempts);
    }
    for (const delay of ["250ms", "1.5", "-1", "2147483648"]) {
        assert.throws(() => resolveServiceRestartOptions({ AUTODEV_SERVICE_READY_DELAY_MS: delay }), RangeError, delay);
    }
});

const PORTS: Record<ManagedServiceLabel, number> = {
    [LABEL_AUTODEV_CONSOLE]: 3300,
    [LABEL_MODEL_ROUTER]: 4100,
    [LABEL_OPENCLI_PROXY]: 4004
};
const JOB_PIDS: Record<ManagedServiceLabel, number> = {
    [LABEL_AUTODEV_CONSOLE]: 600,
    [LABEL_MODEL_ROUTER]: 100,
    [LABEL_OPENCLI_PROXY]: 700
};

function options(overrides: Partial<ServiceRestartOptions> = {}): ServiceRestartOptions {
    return {
        repositoryRoot: "/repo",
        home: "/home",
        codexHome: "/home/.codex",
        consolePort: resolveServicePort(3300, {
            kind: "client-address",
            name: "test Console port",
            fallback: 3300
        }),
        readyAttempts: 3,
        readyDelayMs: resolveDurationMs(0, { name: "test readiness delay", fallback: 0, maximum: 1000 }),
        ...overrides
    };
}

function drainedBy(pid: number, events: string[] = [], isConfirmed = true): ServiceDrainOutcome {
    return {
        lease: {
            pid,
            confirm: async () => {
                events.push("confirm");
                return isConfirmed;
            },
            release: async () => {
                events.push("release");
            }
        }
    };
}

function labelForPort(port: number): ManagedServiceLabel | undefined {
    return MANAGED_SERVICE_LABELS.find((label) => PORTS[label] === port);
}

interface FakeState {
    loaded: Set<string>;
    /**
  Extra `launchctl print` lines per label, e.g. a crash-loop exit code.
  */
    jobLines: Partial<Record<ManagedServiceLabel, string>>;
    /**
  Listeners that are not the launchd job, keyed by port.
  */
    strays: Map<number, number>;
}

type FakeDependencies = ServiceRestartDependencies & {
    calls: string[];
    runs: { args: readonly string[]; input?: string; env?: NodeJS.ProcessEnv }[];
    probes: string[];
    kills: { pid: number; signal: KillSignal }[];
    state: FakeState;
};

function dependencies(overrides: Partial<ServiceRestartDependencies>, initial: Partial<FakeState> = {}): FakeDependencies {
    const calls: string[] = [];
    const runs: FakeDependencies["runs"] = [];
    const probes: string[] = [];
    const kills: FakeDependencies["kills"] = [];
    const state: FakeState = {
        loaded: new Set(initial.loaded),
        jobLines: initial.jobLines ?? {},
        strays: new Map(initial.strays)
    };
    const jobDump = (label: string): string => {
        const managed = label as ManagedServiceLabel;
        return [
            `gui/501/${label} = {`,
            `\tprogram = /bin/bash /home/.codex/hooks/run-${label}.sh`,
            `\tstderr path = /home/.codex/run/${label}.err.log`,
            `\tpid = ${JOB_PIDS[managed]}`,
            state.jobLines[managed] ?? "\tlast exit code = (never exited)",
            "}"
        ].join("\n");
    };
    return {
        calls,
        runs,
        probes,
        kills,
        state,
        launchd: {
            isLoaded: (label) => state.loaded.has(label),
            print: (label) => jobDump(label),
            bootout: (label) => {
                calls.push(`bootout:${label}`);
                state.loaded.delete(label);
            },
            bootstrap: (plist) => {
                calls.push(`bootstrap:${plist}`);
                const label = MANAGED_SERVICE_LABELS.find((name) => plist.endsWith(`${name}.plist`));
                if (label) state.loaded.add(label);
            },
            enable: (label) => {
                calls.push(`enable:${label}`);
            }
        },
        fileExists: () => true,
        readFile: () => "",
        logTail: (filePath) => ({
            lines: [`tail of ${filePath}`],
            coverage: {
                status: "complete",
                fileBytes: 32,
                startOffset: 0,
                endOffset: 32,
                scannedBytes: 32,
                droppedLines: 0,
                reasons: []
            }
        }),
        commandAvailable: () => true,
        buildConsole: () => {
            calls.push("build-console");
        },
        probe: async (url, jsonBody) => {
            probes.push(jsonBody === undefined ? url : `${url} ${jsonBody}`);
            return true;
        },
        sleep: async () => {},
        ensureUsageStack: async () => {
            calls.push("ensure-usage-stack");
            return true;
        },
        verifyControlApi: async () => ({ kind: "ready" }),
        drainRouterIngress: async () => ({ refusal: "fixture owns unsettled work" }),
        drainOpencliProxy: async () => drainedBy(state.strays.get(4004) ?? JOB_PIDS[LABEL_OPENCLI_PROXY]),
        run: (_command, arguments_, input, environment) => {
            runs.push({
                args: arguments_,
                ...(input !== undefined && { input }),
                ...(environment !== undefined && { env: environment })
            });
            return 0;
        },
        listeningPids: (port) => {
            const stray = state.strays.get(port);
            if (stray !== undefined) return observed([stray]);
            const label = labelForPort(port);
            return observed(label && state.loaded.has(label) ? [JOB_PIDS[label]] : []);
        },
        commandLine: () => observed(null),
        processStart: (pid) => {
            const label = MANAGED_SERVICE_LABELS.find((name) => JOB_PIDS[name] === pid);
            const isAlive = label ? state.loaded.has(label) : state.strays.values().some((stray) => stray === pid);
            return observed(isAlive ? "start" : null);
        },
        workingDirectory: () => observed(null),
        kill: (pid, signal) => {
            kills.push({ pid, signal });
        },
        ...overrides
    };
}

test("a supervised restart reloads each service with bootstrap alone and runs no ensure hooks", async () => {
    const fake = dependencies({});
    const [status, stderr] = await captureStderr(() => restartServices(options(), fake));
    assert.equal(status, 0);
    for (const label of MANAGED_SERVICE_LABELS) {
        const plist = `bootstrap:/home/Library/LaunchAgents/${label}.plist`;
        assert.ok(fake.calls.indexOf(`enable:${label}`) < fake.calls.indexOf(plist), `${label} is enabled before it is bootstrapped`);
    }
    assert.equal(
        fake.calls.some((call) => call.startsWith("kickstart")),
        false,
        "RunAtLoad already starts the job; kickstart -k would kill it mid-startup"
    );
    assert.deepEqual(fake.runs, [], "launchd already verified every service");
    assert.equal(fake.calls.filter((call) => call === "build-console").length, 1, "a managed restart builds exactly one Console artifact");
    assert.ok(
        fake.calls.indexOf("build-console") < fake.calls.indexOf(`bootstrap:/home/Library/LaunchAgents/${LABEL_MODEL_ROUTER}.plist`),
        "the artifact is prepared only after service ownership is established and before the Runtime reload"
    );
    assert.match(stderr, /supervised by launchd/u);
    assert.equal(stderr.includes("is not running"), false);
});

test("a crash-looping bridge is reported at once with its log, without holding up the install", async () => {
    const fake = dependencies(
        {},
        {
            jobLines: { [LABEL_OPENCLI_PROXY]: "\tlast exit code = 1" }
        }
    );
    const probe = fake.probe;
    const opencliProbes: string[] = [];
    const [status, stderr] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 80 }), {
            ...fake,
            probe: async (url, jsonBody) => {
                if (url.includes(":4004/")) {
                    opencliProbes.push(url);
                    return false;
                }
                return probe(url, jsonBody);
            }
        })
    );
    assert.equal(status, 0, "an optional bridge does not fail the install");
    assert.equal(opencliProbes.length, 1, "a crashed job is caught on the first check, not after the readiness budget");
    assert.match(stderr, /com\.codex\.opencli-proxy is not running: exited with code 1 \(router will route around it\)/u);
    assert.match(stderr, /log: \/home\/\.codex\/run\/com\.codex\.opencli-proxy\.err\.log/u);
    assert.match(stderr, /\| tail of \/home\/\.codex\/run\/com\.codex\.opencli-proxy\.err\.log/u);
});

test("the Console is not bootstrapped before the Model Router is serving", async () => {
    const base = dependencies({});
    const order: string[] = [];
    let readinessProbes = 0;
    let servingIndex = -1;
    const consolePlist = `bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`;
    const [status] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 40 }), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    order.push(`bootstrap:${plist}`);
                    base.launchd.bootstrap(plist);
                }
            },
            probe: async (url, jsonBody) => {
                if (url.includes("/health/readiness")) {
                    readinessProbes += 1;
                    // A cold Router takes tens of seconds to bind its ports.
                    if (readinessProbes > 3) {
                        if (servingIndex < 0) servingIndex = order.length;
                        order.push("router-serving");
                        return true;
                    }
                    order.push("router-not-serving");
                    return false;
                }
                return base.probe(url, jsonBody);
            }
        })
    );
    assert.equal(status, 0);
    assert.ok(readinessProbes > 1, "the Router was waited for");
    const consoleIndex = order.indexOf(consolePlist);
    assert.ok(servingIndex !== -1 && consoleIndex !== -1);
    assert.ok(servingIndex < consoleIndex, "the Console is bootstrapped only after the Router is serving");
});

test("the Usage stack is brought up before the Console is bootstrapped", async () => {
    const base = dependencies({});
    const order: string[] = [];
    const consolePlist = `bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`;
    const [status] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 40 }), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    order.push(`bootstrap:${plist}`);
                    base.launchd.bootstrap(plist);
                }
            },
            ensureUsageStack: async () => {
                order.push("usage-stack-serving");
                return true;
            }
        })
    );
    assert.equal(status, 0);
    const servingIndex = order.indexOf("usage-stack-serving");
    const consoleIndex = order.indexOf(consolePlist);
    assert.ok(servingIndex !== -1, "the Usage stack was reconciled");
    assert.ok(consoleIndex !== -1);
    assert.ok(servingIndex < consoleIndex, "the Console is bootstrapped only after the Usage stack is serving");
});

test("a Usage stack that never serves leaves the Console unbootstrapped", async () => {
    const base = dependencies({});
    const bootstrapped: string[] = [];
    const [status, stderr] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 3 }), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    bootstrapped.push(plist);
                    base.launchd.bootstrap(plist);
                }
            },
            ensureUsageStack: async () => false
        })
    );
    assert.notEqual(status, 0);
    assert.equal(
        bootstrapped.some((plist) => plist.endsWith(`${LABEL_AUTODEV_CONSOLE}.plist`)),
        false,
        "the Console is not bootstrapped against a Usage stack that is not serving"
    );
    assert.match(stderr, /Usage services are not serving/u);
});

test("a Console that stopped because a backend did not answer is not a crash loop", async () => {
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(
            options({ readyAttempts: 3, readyDelayMs: resolveDurationMs(0, { name: "test readiness delay", fallback: 0, maximum: 1000 }) }),
            {
                ...base,
                probe: async (url) => (url.includes("/api/health") ? false : base.probe(url)),
                launchd: {
                    ...base.launchd,
                    print: (label) =>
                        label === LABEL_AUTODEV_CONSOLE
                            ? ["gui/501/com.codex.autodev-console = {", "\tpid = 4242", "\tlast exit code = 75", "}"].join("\n")
                            : base.launchd.print(label)
                }
            }
        )
    );
    assert.notEqual(status, 0);
    assert.doesNotMatch(stderr, /exited with code 75/u, "a job waiting for a backend is not a crash loop");
    assert.match(stderr, /did not become ready within/u);
    assert.match(stderr, /a backend it reads did not answer/u);
});

test("the Console waits until the Model Router Control API is compatible", async () => {
    const base = dependencies({});
    const order: string[] = [];
    let controlApiChecks = 0;
    const [status] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 4 }), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    if (plist.endsWith(`${LABEL_AUTODEV_CONSOLE}.plist`)) order.push("console-bootstrap");
                    base.launchd.bootstrap(plist);
                }
            },
            verifyControlApi: async () => {
                controlApiChecks += 1;
                if (controlApiChecks < 3) {
                    order.push("control-api-unavailable");
                    return { kind: "unavailable", reason: "Providers endpoint returned HTTP 500" };
                }
                order.push("control-api-ready");
                return { kind: "ready" };
            }
        })
    );

    assert.equal(status, 0);
    assert.ok(controlApiChecks >= 3, "temporary Providers failures are retried");
    assert.ok(
        order.indexOf("control-api-ready") < order.indexOf("console-bootstrap"),
        "the Console is bootstrapped only after its API dependency is ready"
    );
});

test("a Model Router Control API that keeps returning 500 leaves the Console unbootstrapped", async () => {
    const base = dependencies({});
    const bootstrapped: string[] = [];
    let controlApiChecks = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(
            options({ readyAttempts: 3, readyDelayMs: resolveDurationMs(5, { name: "test readiness delay", fallback: 5, maximum: 1000 }) }),
            {
                ...base,
                launchd: {
                    ...base.launchd,
                    bootstrap: (plist) => {
                        bootstrapped.push(plist);
                        base.launchd.bootstrap(plist);
                    }
                },
                verifyControlApi: async () => {
                    controlApiChecks += 1;
                    return {
                        kind: "unavailable",
                        reason: "Providers endpoint returned HTTP 500"
                    };
                }
            }
        )
    );

    assert.equal(status, 1);
    assert.equal(controlApiChecks, 3, "the Control API is retried for the configured readiness attempts");
    assert.equal(
        bootstrapped.some((plist) => plist.includes(LABEL_AUTODEV_CONSOLE)),
        false,
        "the Console is not started while Providers is unavailable"
    );
    assert.match(stderr, /Control API did not become compatible within 15ms \(Providers endpoint returned HTTP 500\)/u);
});

test("an incompatible Model Router Control API leaves the Console unbootstrapped and fails immediately", async () => {
    const base = dependencies({});
    const bootstrapped: string[] = [];
    let controlApiChecks = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 40 }), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    bootstrapped.push(plist);
                    base.launchd.bootstrap(plist);
                }
            },
            verifyControlApi: async () => {
                controlApiChecks += 1;
                return { kind: "incompatible", reason: "service credential was rejected" };
            }
        })
    );

    assert.equal(status, 1);
    assert.equal(controlApiChecks, 1, "an incompatible API fails without retrying the readiness budget");
    assert.equal(
        bootstrapped.some((plist) => plist.includes(LABEL_AUTODEV_CONSOLE)),
        false,
        "the Console must not start against an incompatible Control API"
    );
    assert.match(stderr, /Control API is incompatible: service credential was rejected/u);
});

test("a Model Router that never serves leaves the Console unbootstrapped", async () => {
    const base = dependencies({});
    const bootstrapped: string[] = [];
    const [status, stderr] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 3 }), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    bootstrapped.push(plist);
                    base.launchd.bootstrap(plist);
                }
            },
            probe: async (url, jsonBody) => {
                if (url.includes("/health/readiness")) return false;
                return base.probe(url, jsonBody);
            }
        })
    );
    assert.equal(status, 1);
    assert.equal(
        bootstrapped.some((plist) => plist.includes(LABEL_AUTODEV_CONSOLE)),
        false,
        "the Console is never bootstrapped against a Control API that is not there"
    );
    assert.match(stderr, /com\.codex\.model-router is not running: did not become ready/u);
    assert.match(stderr, /com\.codex\.autodev-console was not reloaded because it reads the Model Router's Control API/u);
});

test("an unready service reads its launchd job only every few attempts", async () => {
    const base = dependencies({});
    let jobReads = 0;
    const [status] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 24 }), {
            ...base,
            launchd: {
                ...base.launchd,
                print: (label) => {
                    if (label === LABEL_OPENCLI_PROXY) jobReads += 1;
                    return base.launchd.print(label);
                }
            },
            probe: async (url) => !url.includes(":4004/")
        })
    );
    assert.equal(status, 0);
    // Each read spawns launchctl; during an install a steady stream of spawns
    // stalled the services' own launches. Attempts 0, 8 and 16, plus the last.
    assert.equal(jobReads, 4);
});

test("a router that never becomes ready fails the install", async () => {
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            probe: async (url) => !url.includes(":4100/")
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /com\.codex\.model-router is not running: did not become ready/u);
});

test("a router port answered by a process other than the launchd job fails the install", async () => {
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            listeningPids: (port) => (port === 4100 && base.state.loaded.has(LABEL_MODEL_ROUTER) ? observed([68_804]) : base.listeningPids(port))
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /port 4100 is served by pid 68804, not the launchd job \(pid 100\)/u);
});

test("the Console must become healthy on its managed port before install succeeds", async () => {
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            probe: async (url) => {
                base.probes.push(url);
                return !url.endsWith("/api/health");
            }
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /com\.codex\.autodev-console is not running/u);
    assert.match(stderr, /did not become ready/u);
    assert.ok(base.probes.includes("http://127.0.0.1:3300/api/health"));
});

test("the Console listener must belong to the freshly loaded LaunchAgent", async () => {
    const base = dependencies({}, { loaded: new Set([LABEL_AUTODEV_CONSOLE]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            listeningPids: (port) => (port === 3300 ? observed([68_804]) : base.listeningPids(port))
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /Console port 3300 is not owned by its managed LaunchAgent/u);
    assert.equal(base.calls.includes("build-console"), false);
});

test("an unowned Console listener prevents build publication and service restart", async () => {
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            listeningPids: (port) => (port === 3300 ? observed([68_804]) : base.listeningPids(port))
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /Console port 3300 is held by pid 68804 outside/u);
    assert.match(stderr, /Stop it, or set AUTODEV_CONSOLE_PORT to a free port/u, "a refused port says how to clear it");
    assert.equal(base.calls.includes("build-console"), false);
    assert.equal(
        base.calls.some((call) => call.startsWith("bootout:")),
        false
    );
});

test("a Console dev session this runtime owns is stopped so the managed Console can take the port", async () => {
    const fake = dependencies({}, { strays: new Map([[3300, 52_465]]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: (pid) =>
                observed(
                    pid === 52_465
                        ? "node /repo/console/node_modules/.bin/../../../node_modules/.pnpm/next@15.5.27/node_modules/next/dist/bin/next dev -p 3300 -H 127.0.0.1"
                        : null
                ),
            kill: (pid, signal) => {
                fake.kills.push({ pid, signal });
                fake.calls.push(`kill:${pid}:${signal}`);
                fake.state.strays.delete(3300);
            }
        })
    );
    assert.equal(status, 0);
    assert.match(stderr, /reaping unmanaged com\.codex\.autodev-console on port 3300 \(pid 52465\)/u);
    assert.deepEqual(fake.kills, [{ pid: 52_465, signal: "SIGTERM" }]);
    assert.equal(fake.calls.includes("build-console"), true, "an owned Console holder no longer blocks the build");
    assert.ok(
        fake.calls.indexOf("kill:52465:SIGTERM") < fake.calls.indexOf(`bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`),
        "the dev session is stopped before the managed Console binds the port"
    );
});

test("a Console dev session that displaced a loaded managed Console is reconciled", async () => {
    const fake = dependencies(
        {},
        {
            loaded: new Set([LABEL_AUTODEV_CONSOLE]),
            strays: new Map([[3300, 52_465]])
        }
    );
    const [status] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: (pid) =>
                observed(
                    pid === 52_465
                        ? "node /repo/console/node_modules/.bin/../../../node_modules/.pnpm/next@15.5.27/node_modules/next/dist/bin/next dev -p 3300 -H 127.0.0.1"
                        : null
                ),
            kill: (pid, signal) => {
                fake.kills.push({ pid, signal });
                fake.state.strays.delete(3300);
            }
        })
    );
    assert.equal(status, 0);
    assert.deepEqual(fake.kills, [{ pid: 52_465, signal: "SIGTERM" }]);
    assert.ok(fake.calls.includes(`bootout:${LABEL_AUTODEV_CONSOLE}`), "the displaced managed job is unloaded before the port is taken");
    assert.ok(fake.calls.includes(`bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`));
});

test("a loaded but dead managed Console job with an owned dev session is reconciled", async () => {
    const fake = dependencies(
        {},
        {
            loaded: new Set([LABEL_AUTODEV_CONSOLE]),
            jobLines: { [LABEL_AUTODEV_CONSOLE]: "\tlast exit code = 1" },
            strays: new Map([[3300, 52_465]])
        }
    );
    const [status] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: (pid) =>
                observed(
                    pid === 52_465
                        ? "node /repo/console/node_modules/.bin/../../../node_modules/.pnpm/next@15.5.27/node_modules/next/dist/bin/next dev -p 3300 -H 127.0.0.1"
                        : null
                ),
            kill: (pid, signal) => {
                fake.kills.push({ pid, signal });
                fake.state.strays.delete(3300);
            }
        })
    );
    assert.equal(status, 0);
    assert.deepEqual(fake.kills, [{ pid: 52_465, signal: "SIGTERM" }]);
});

test("a Console holder outside this runtime is refused rather than stopped", async () => {
    const fake = dependencies({}, { strays: new Map([[3300, 52_465]]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: (pid) => observed(pid === 52_465 ? "/usr/local/bin/some-other-server" : null)
        })
    );
    assert.equal(status, 1);
    assert.deepEqual(fake.kills, []);
    assert.match(stderr, /Console port 3300 is held by pid 52465 outside this AutoDev Console/u);
    assert.equal(fake.calls.includes("build-console"), false);
});

test("a Console holder is recognized by its working directory when the process list is unreadable", async () => {
    const fake = dependencies({}, { strays: new Map([[3300, 52_465]]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: () => observed(null),
            workingDirectory: (pid) => observed(pid === 52_465 ? "/repo/console" : null),
            kill: (pid, signal) => {
                fake.kills.push({ pid, signal });
                fake.state.strays.delete(3300);
            }
        })
    );
    assert.equal(status, 0);
    assert.match(stderr, /reaping unmanaged com\.codex\.autodev-console on port 3300 \(pid 52465\)/u);
    assert.deepEqual(fake.kills, [{ pid: 52_465, signal: "SIGTERM" }]);
});

test("a holder from another runtime's console directory is refused rather than stopped", async () => {
    const fake = dependencies({}, { strays: new Map([[3300, 52_465]]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: () => observed(null),
            workingDirectory: (pid) => observed(pid === 52_465 ? "/other/checkout/console" : null)
        })
    );
    assert.equal(status, 1);
    assert.deepEqual(fake.kills, []);
    assert.match(stderr, /Console port 3300 is held by pid 52465 outside this AutoDev Console/u);
});

test("a missing Console LaunchAgent or launcher prevents build publication", async () => {
    for (const missingPath of ["/home/Library/LaunchAgents/com.codex.autodev-console.plist", "/home/.codex/hooks/run-autodev-console.sh"]) {
        const base = dependencies({
            fileExists: (filePath) => filePath !== missingPath
        });
        const [status, stderr] = await captureStderr(() => restartServices(options(), base));
        assert.equal(status, 1);
        assert.match(stderr, /must be materialized before publishing/u);
        assert.equal(base.calls.includes("build-console"), false);
        assert.equal(
            base.calls.some((call) => call.startsWith("bootout:")),
            false
        );
    }
});

test("a failed staged Console build leaves every running service untouched", async () => {
    let buildAttempts = 0;
    const base = dependencies({
        buildConsole: () => {
            buildAttempts += 1;
            throw new Error("synthetic build failure");
        }
    });
    const [status, stderr] = await captureStderr(() => restartServices(options(), base));
    assert.equal(status, 1);
    assert.match(stderr, /Console production build failed/u);
    assert.equal(buildAttempts, 1);
    assert.equal(
        base.calls.some((call) => call.startsWith("bootout:")),
        false
    );
});

test("a detached OpenCLI service from this CODEX_HOME is stopped and gone before its label is bootstrapped", async () => {
    const fake = dependencies({}, { strays: new Map([[4004, 68_804]]) });
    let releasedAfter = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            commandLine: (pid) => observed(pid === 68_804 ? "node /home/.codex/src/providers/opencli.ts" : null),
            kill: (pid, signal) => {
                fake.kills.push({ pid, signal });
                fake.calls.push(`kill:${pid}:${signal}`);
            },
            sleep: async () => {
                releasedAfter += 1;
                if (releasedAfter === 3) fake.state.strays.delete(4004);
            }
        })
    );
    assert.equal(status, 0);
    assert.match(stderr, /com\.codex\.opencli-proxy retired after a verified drain/u);
    assert.deepEqual(fake.kills, [{ pid: 68_804, signal: "SIGTERM" }]);
    assert.ok(
        fake.calls.indexOf("kill:68804:SIGTERM") < fake.calls.indexOf(`bootstrap:/home/Library/LaunchAgents/${LABEL_OPENCLI_PROXY}.plist`),
        "the stray process is stopped before the new job can hit EADDRINUSE"
    );
});

test("the Router is preserved and the OpenCLI proxy retains owned executable cleanup", async () => {
    const executables: readonly [ManagedServiceLabel, string][] = [
        [LABEL_MODEL_ROUTER, "/home/.codex/src/router/server.ts"],
        [LABEL_OPENCLI_PROXY, "/home/.codex/src/providers/opencli.ts"]
    ];

    for (const [label, executable] of executables) {
        const port = PORTS[label];
        const pid = 68_804;
        const fake = dependencies({}, { strays: new Map([[port, pid]]) });
        const [status] = await captureStderr(() =>
            restartServices(options(), {
                ...fake,
                commandLine: (candidate) => observed(candidate === pid ? `node ${executable}` : null),
                kill: (candidate, signal) => {
                    fake.kills.push({ pid: candidate, signal });
                    if (candidate === pid) fake.state.strays.delete(port);
                }
            })
        );

        if (label === LABEL_MODEL_ROUTER) {
            assert.equal(status, 1, label);
            assert.deepEqual(fake.kills, [], label);
            assert.ok(fake.calls.every((call) => !call.startsWith("bootout:") && !call.startsWith("bootstrap:")));
        } else {
            assert.equal(status, 0, label);
            assert.deepEqual(fake.kills, [{ pid, signal: "SIGTERM" }], label);
        }
    }
});

/**
A detached OpenCLI service that holds its drain, with hooks that change the
host between the observations a planned stop makes.
*/
function detachedOpencli(
    change: {
        onConfirm?: (fake: FakeDependencies, count: number) => void;
        onKill?: (fake: FakeDependencies) => void;
        isConfirmed?: (count: number) => boolean;
        overrides?: Partial<ServiceRestartDependencies>;
    } = {}
) {
    const pid = 68_804;
    const events: string[] = [];
    const fake = dependencies(
        { commandLine: (candidate) => observed(candidate === pid ? "node /home/.codex/src/providers/opencli.ts" : null), ...change.overrides },
        { strays: new Map([[4004, pid]]) }
    );
    let confirmations = 0;
    const restart = (): Promise<[number, string]> =>
        captureStderr(() =>
            restartServices(options(), {
                ...fake,
                kill: (candidate, signal) => {
                    fake.kills.push({ pid: candidate, signal });
                    change.onKill?.(fake);
                },
                drainOpencliProxy: async () => ({
                    lease: {
                        pid,
                        confirm: async () => {
                            confirmations += 1;
                            change.onConfirm?.(fake, confirmations);
                            return change.isConfirmed?.(confirmations) ?? true;
                        },
                        release: async () => {
                            events.push("release");
                        }
                    }
                })
            })
        );
    const didBootstrap = (): boolean => fake.calls.some((call) => call.startsWith("bootstrap:") && call.includes(LABEL_OPENCLI_PROXY));
    return { pid, events, fake, restart, didBootstrap };
}

test("a drained detached service that ignores SIGTERM is never killed and nothing starts beside it", async () => {
    const { pid, fake, restart, didBootstrap } = detachedOpencli();
    const [, stderr] = await restart();
    assert.deepEqual(fake.kills, [{ pid, signal: "SIGTERM" }]);
    assert.equal(didBootstrap(), false);
    assert.match(stderr, /has not exited/u);
});

test("a detached service is stopped only while the exact process that holds the drain owns the port", async () => {
    let isReused = false;
    const cases: readonly [string, Parameters<typeof detachedOpencli>[0]][] = [
        ["the drain lapsed", { isConfirmed: () => false }],
        ["the drain lapsed while the empty job was unloaded", { isConfirmed: (count) => count === 1 }],
        ["another process took the port", { onConfirm: (fake) => fake.state.strays.set(4004, 42) }],
        ["another process took the port after the first proof", { onConfirm: (fake, count) => count === 2 && fake.state.strays.set(4004, 42) }],
        ["launchd started the job meanwhile", { onConfirm: (fake) => fake.state.loaded.add(LABEL_OPENCLI_PROXY) }],
        [
            "the PID was reused during confirmation",
            {
                onConfirm: () => {
                    isReused = true;
                },
                overrides: { processStart: () => observed(isReused ? "later" : "start") }
            }
        ],
        ["the process identity is unobserved", { overrides: { processStart: () => unobserved("timeout", "fixture") } }],
        ["the holder is not this runtime's", { overrides: { commandLine: () => observed("node /other/opencli.ts") } }]
    ];
    for (const [name, change] of cases) {
        const { events, fake, restart, didBootstrap } = detachedOpencli(change);
        const [status, stderr] = await restart();
        assert.equal(status, 0, name);
        assert.deepEqual(fake.kills, [], name);
        assert.deepEqual(events, ["release"], name);
        assert.equal(didBootstrap(), false, name);
        assert.match(stderr, /not verifiably the only process on its port; preserving it/u, name);
    }
});

test(
    "a real detached service is stopped through its own exit, and a real process that replaced it is not touched",
    { timeout: 60_000 },
    async (t) => {
        using home = mkdtempDisposableSync(path.join(tmpdir(), "autodev-planned-stop-"));
        const codexHome = path.join(home.path, ".codex");
        const script = path.join(codexHome, "src/providers/opencli.ts");
        mkdirSync(path.dirname(script), { recursive: true });
        writeFileSync(
            script,
            `import { createServer } from "node:net";
const server = createServer().listen(Number(process.argv[2] ?? 0), "127.0.0.1", () => process.send?.(server.address().port));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`
        );
        const start = async (port = 0): Promise<{ child: ChildProcess; port: number }> => {
            const child = fork(script, [String(port)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
            t.after(() => child.kill("SIGKILL"));
            const [listening] = (await once(child, "message")) as [number];
            return { child, port: listening };
        };
        const service = await start();
        let owner = service;
        const signalled: number[] = [];
        const restart = (pid: number, onConfirm: () => Promise<void> = async () => {}) => {
            const fake = dependencies({
                commandLine: observeProcessCommandLine,
                processStart: observeProcessStart,
                listeningPids: (port) => (port === PORTS[LABEL_OPENCLI_PROXY] ? observeTcpListeners(owner.port) : observed([])),
                sleep: (ms) => wait(ms),
                kill: (candidate, signal) => {
                    signalled.push(candidate);
                    process.kill(candidate, signal);
                },
                drainOpencliProxy: async () => ({
                    lease: {
                        pid,
                        confirm: async () => {
                            await onConfirm();
                            return true;
                        },
                        release: async () => {}
                    }
                })
            });
            return captureStderr(() => restartServices(options({ codexHome }), fake));
        };

        // The drained service exits by itself and another takes its port while the drain is being confirmed.
        let isReplaced = false;
        const [, raced] = await restart(service.child.pid!, async () => {
            if (isReplaced) return;
            isReplaced = true;
            const exited = once(service.child, "exit");
            service.child.kill("SIGTERM");
            await exited;
            owner = await start(service.port);
        });
        assert.match(raced, /not verifiably the only process on its port; preserving it/u);
        assert.deepEqual(signalled, []);
        assert.deepEqual(observeTcpListeners(owner.port), observed([owner.child.pid!]), "the replacement keeps serving");

        const exited = once(owner.child, "exit");
        const [, stopped] = await restart(owner.child.pid!);
        assert.match(stopped, /opencli-proxy retired after a verified drain/u);
        assert.deepEqual(signalled, [owner.child.pid]);
        assert.deepEqual(await exited, [0, null], "an orderly exit, not a kill");
    }
);

test("a job that starts or cannot be read behind a free port is not unloaded as if it were empty", async () => {
    for (const [name, print] of [
        ["started but not listening yet", () => "\tpid = 700"],
        ["loaded but unreadable", () => ""]
    ] as const) {
        const fake = dependencies(
            {
                listeningPids: () => observed([]),
                drainOpencliProxy: async () => ({ refusal: "the running service offers no verifiable maintenance drain" })
            },
            { loaded: new Set([LABEL_OPENCLI_PROXY]) }
        );
        const [, stderr] = await captureStderr(() =>
            restartServices(options(), {
                ...fake,
                launchd: { ...fake.launchd, print: (label) => (label === LABEL_OPENCLI_PROXY ? print() : fake.launchd.print(label)) }
            })
        );
        assert.equal(fake.calls.includes(`bootout:${LABEL_OPENCLI_PROXY}`), false, name);
        assert.match(stderr, /opencli-proxy/u, name);
    }
});

test("an OpenCLI service that is busy, foreign or unverifiable keeps serving through an install", async () => {
    const plist = `bootstrap:/home/Library/LaunchAgents/${LABEL_OPENCLI_PROXY}.plist`;
    const cases: readonly [string, Partial<FakeState>, Partial<ServiceRestartDependencies>][] = [
        [
            "a turn is running",
            { loaded: new Set([LABEL_OPENCLI_PROXY]) },
            { drainOpencliProxy: async () => ({ refusal: "1 browser operation(s) are running" }) }
        ],
        ["another process holds the drain", { loaded: new Set([LABEL_OPENCLI_PROXY]) }, { drainOpencliProxy: async () => drainedBy(42) }],
        ["the drain lapsed", { loaded: new Set([LABEL_OPENCLI_PROXY]) }, { drainOpencliProxy: async () => drainedBy(700, [], false) }],
        [
            "a foreign process holds the port",
            { strays: new Map([[4004, 42]]) },
            { drainOpencliProxy: async () => ({ refusal: "the running service offers no verifiable maintenance drain" }) }
        ]
    ];
    for (const [name, state, overrides] of cases) {
        const fake = dependencies(overrides, state);

        const [status, stderr] = await captureStderr(() => restartServices(options(), fake));
        assert.equal(status, 0, name);
        assert.deepEqual(fake.kills, [], name);
        assert.equal(fake.calls.includes(`bootout:${LABEL_OPENCLI_PROXY}`), false, name);
        assert.equal(fake.calls.includes(plist), false, name);
        assert.deepEqual(fake.runs, [], name);
        assert.match(stderr, /preserving/u, name);
    }
});

test("an install that leaves a browser service on old code says which, and fails when it cannot learn why", async () => {
    const notServing = async (url: string): Promise<boolean> => !url.includes(":4004/");
    const restart = (drain: ServiceDrainOutcome) =>
        captureStderr(() =>
            restartServices(
                options(),
                dependencies(
                    { drainOpencliProxy: async () => drain, probe: notServing },
                    // The exit belongs to the process before the one now running.
                    { loaded: new Set([LABEL_OPENCLI_PROXY]), jobLines: { [LABEL_OPENCLI_PROXY]: "\tlast exit code = 0" } }
                )
            )
        );

    const [busyStatus, busy] = await restart({ refusal: "1 browser operation(s) are running" });
    assert.equal(busyStatus, 0, "a busy service replaces itself once idle");
    assert.match(busy, /opencli-proxy still runs the code it started with; it restarts on the installed release once it is idle/u);
    assert.doesNotMatch(busy, /exited immediately/u);

    const [unansweredStatus, unanswered] = await restart({ refusal: "no answer", isUnanswered: true });
    assert.equal(unansweredStatus, 1);
    assert.match(unanswered, /this installation is not complete\. Restart it, .*launchctl kickstart -k gui\/\$\(id -u\)\/com\.codex\.opencli-proxy/u);
    assert.doesNotMatch(unanswered, /exited immediately/u);
});

test("a Router-only refresh touches no other service and reports a Router it could not replace", async () => {
    const cold = dependencies({ tryActivateRouterGeneration: async () => "activated" });
    const [coldStatus] = await captureStderr(() => restartModelRouter(options(), cold));
    assert.equal(coldStatus, 0);
    assert.deepEqual(cold.calls, [`enable:${LABEL_MODEL_ROUTER}`, `bootstrap:/home/Library/LaunchAgents/${LABEL_MODEL_ROUTER}.plist`]);

    const busy = dependencies({ tryActivateRouterGeneration: async () => "restart-required" }, { loaded: new Set([LABEL_MODEL_ROUTER]) });
    const [busyStatus, stderr] = await captureStderr(() => restartModelRouter(options(), busy));
    assert.equal(busyStatus, 1);
    assert.deepEqual(busy.calls, []);
    assert.match(stderr, /fixture owns unsettled work/u);

    const foreign = dependencies({ readFile: () => "<key>CODEX_HOME</key><string>/other/.codex</string>" });
    assert.equal((await captureStderr(() => restartModelRouter(options(), foreign)))[0], 1);
    assert.deepEqual(foreign.calls, []);
});

test("a label launchd refuses to load is reported and falls back to the ensure hooks", async () => {
    const fake = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            launchd: {
                ...fake.launchd,
                bootstrap: (plist) => {
                    if (plist.endsWith(`${LABEL_OPENCLI_PROXY}.plist`)) throw new Error("Bootstrap failed: 5: Input/output error");
                    fake.launchd.bootstrap(plist);
                }
            }
        })
    );
    assert.equal(status, 0);
    assert.match(stderr, /could not load com\.codex\.opencli-proxy: Bootstrap failed: 5: Input\/output error/u);
    assert.match(stderr, /launchd could not load com\.codex\.opencli-proxy/u);
    assert.equal(stderr.includes("launchctl unavailable"), false);
    assert.deepEqual(
        fake.runs.map((run) => run.args.at(-1)),
        ["/repo/scripts/ensure-autodev-opencli-proxy.sh"]
    );
});

test("a failed Console bootstrap never starts either already reloaded bridge through direct ensure", async () => {
    const fake = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            launchd: {
                ...fake.launchd,
                bootstrap: (plist) => {
                    if (plist.endsWith(`${LABEL_AUTODEV_CONSOLE}.plist`)) throw new Error("Console bootstrap failed");
                    fake.launchd.bootstrap(plist);
                }
            }
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /could not load .*Console bootstrap failed/u);
    assert.deepEqual(fake.runs, []);
    assert.ok(fake.state.loaded.has(LABEL_MODEL_ROUTER));
    assert.ok(fake.state.loaded.has(LABEL_OPENCLI_PROXY));
});

test("a job that will not unload is reported instead of being bootstrapped over", async () => {
    const fake = dependencies({}, { loaded: new Set([LABEL_OPENCLI_PROXY]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            launchd: {
                ...fake.launchd,
                bootout: (label) => {
                    if (label === LABEL_OPENCLI_PROXY) throw new Error(`gui/501/${label} was still loaded 50000ms after bootout`);
                    fake.launchd.bootout(label);
                }
            }
        })
    );
    assert.equal(status, 0);
    assert.match(stderr, /could not unload com\.codex\.opencli-proxy after its drain: .*still loaded/u);
    assert.equal(fake.calls.includes(`bootstrap:/home/Library/LaunchAgents/${LABEL_OPENCLI_PROXY}.plist`), false);
    assert.deepEqual(fake.runs, []);
});

test("a loaded service owned by another runtime leaves every service untouched", async () => {
    const fake = dependencies({}, { loaded: new Set([LABEL_OPENCLI_PROXY]) });
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            launchd: {
                ...fake.launchd,
                print: (label) => (label === LABEL_OPENCLI_PROXY ? "program = /foreign/runtime/opencli-proxy" : fake.launchd.print(label))
            }
        })
    );
    assert.equal(status, 0);
    assert.deepEqual(fake.calls, [], "no label is reloaded before the ownership check");
    assert.deepEqual(fake.runs, []);
    assert.match(stderr, /loaded com\.codex\.opencli-proxy belongs to another runtime/u);
});

test("a bridge loaded from an earlier install path under the same CODEX_HOME is adopted and restarted", async () => {
    const fake = dependencies({}, { loaded: new Set([LABEL_OPENCLI_PROXY]) });
    assert.equal(
        await restartServices(options(), {
            ...fake,
            launchd: {
                ...fake.launchd,
                print: (label) =>
                    label === LABEL_OPENCLI_PROXY
                        ? "program = /bin/bash\narguments = { /home/.codex/hooks/codex/run-codex-opencli-proxy.sh }\nCODEX_HOME => /home/.codex\n\tpid = 700"
                        : fake.launchd.print(label)
            }
        }),
        0
    );
    assert.ok(fake.calls.includes(`bootout:${LABEL_OPENCLI_PROXY}`));
    assert.ok(fake.calls.includes(`enable:${LABEL_OPENCLI_PROXY}`));
    assert.ok(fake.calls.includes(`bootstrap:/home/Library/LaunchAgents/${LABEL_OPENCLI_PROXY}.plist`));
    assert.ok(
        fake.calls.indexOf(`bootstrap:/home/Library/LaunchAgents/${LABEL_MODEL_ROUTER}.plist`) <
            fake.calls.indexOf(`bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`),
        "the Console starts only after Runtime so its backend compatibility gate sees the new contract"
    );
});

test("a runtime rooted at another CODEX_HOME is left untouched", async () => {
    const fake = dependencies({
        readFile: () => "<key>CODEX_HOME</key><string>/other/.codex</string>"
    });
    assert.equal(await restartServices(options(), fake), 0);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(fake.runs, []);
});

test("a missing launchctl refuses to report a Console restart as successful", async () => {
    const fake = dependencies({ commandAvailable: () => false });
    const [status, stderr] = await captureStderr(() => restartServices(options(), fake));
    assert.equal(status, 1);
    assert.match(stderr, /launchctl unavailable \(sandbox\?\)/u);
    assert.match(stderr, /Console service cannot be safely restarted/u);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(
        fake.runs.map((run) => run.args.at(-1)),
        ["/repo/scripts/ensure-autodev-model-router.sh", "/repo/scripts/ensure-autodev-opencli-proxy.sh"]
    );
    assert.equal(
        fake.runs.some((run) => run.args.at(-1)?.includes("otel-collector")),
        false
    );
});

test("rebuilds missing Console BUILD_ID before bootstrapping the Console LaunchAgent", async () => {
    let hasBuildId = true;
    let buildCount = 0;
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    if (plist.endsWith(`${LABEL_MODEL_ROUTER}.plist`)) {
                        hasBuildId = false;
                    }
                    base.launchd.bootstrap(plist);
                }
            },
            fileExists: (filePath) => (filePath === "/repo/console/.next/BUILD_ID" ? hasBuildId : true),
            buildConsole: () => {
                buildCount += 1;
                base.calls.push(`build-console:${buildCount}`);
                hasBuildId = true;
            }
        })
    );
    assert.equal(status, 0);
    assert.equal(buildCount, 2);
    assert.match(stderr, /Console build artifact missing/u);
    assert.ok(
        base.calls.indexOf("build-console:2") < base.calls.indexOf(`bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`),
        "Console is bootstrapped only after BUILD_ID is restored"
    );
});

test("refuses to bootstrap the Console when BUILD_ID remains missing after rebuild", async () => {
    let hasBuildId = true;
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...base,
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    if (plist.endsWith(`${LABEL_MODEL_ROUTER}.plist`)) {
                        hasBuildId = false;
                    }
                    base.launchd.bootstrap(plist);
                }
            },
            fileExists: (filePath) => (filePath === "/repo/console/.next/BUILD_ID" ? hasBuildId : true)
        })
    );
    assert.equal(status, 1);
    assert.match(stderr, /without producing \/repo\/console\/\.next\/BUILD_ID/u);
    assert.equal(
        base.calls.includes(`bootstrap:/home/Library/LaunchAgents/${LABEL_AUTODEV_CONSOLE}.plist`),
        false,
        "must not bootstrap LaunchAgent into a missing-BUILD_ID crash loop"
    );
});

test("failure log tailing is scoped to output written after reload instead of reprinting stale history", async () => {
    const errorPath = `/home/.codex/run/${LABEL_AUTODEV_CONSOLE}.err.log`;
    let consoleErrorContent = "run-autodev-console: console/.next/BUILD_ID is missing\nstale earlier error line\n";
    const observedOffsets: Array<number | undefined> = [];
    const base = dependencies({});
    const [status, stderr] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 2 }), {
            ...base,
            readFile: (filePath) =>
                filePath.endsWith(`${LABEL_AUTODEV_CONSOLE}.plist`)
                    ? `<plist><dict><key>StandardErrorPath</key><string>${errorPath}</string></dict></plist>`
                    : "",
            fileSize: (filePath) => (filePath === errorPath ? Buffer.byteLength(consoleErrorContent, "utf8") : 0),
            logTail: (filePath, lines, afterByte) => {
                observedOffsets.push(afterByte);
                const raw = filePath === errorPath ? consoleErrorContent.slice(afterByte ?? 0) : "";
                const tailLines = raw
                    .split(/\r?\n/u)
                    .filter((line) => line.trim().length > 0)
                    .slice(-lines);
                const bytes = Buffer.byteLength(raw, "utf8");
                return {
                    lines: tailLines,
                    coverage: {
                        status: "complete",
                        fileBytes: Buffer.byteLength(consoleErrorContent, "utf8"),
                        startOffset: afterByte ?? 0,
                        endOffset: (afterByte ?? 0) + bytes,
                        scannedBytes: bytes,
                        droppedLines: 0,
                        reasons: []
                    }
                };
            },
            launchd: {
                ...base.launchd,
                bootstrap: (plist) => {
                    base.launchd.bootstrap(plist);
                    if (plist.endsWith(`${LABEL_AUTODEV_CONSOLE}.plist`)) {
                        consoleErrorContent += "[console] fresh failure during this reload\n";
                    }
                },
                print: (label) => (label === LABEL_AUTODEV_CONSOLE ? `\tlast exit code = 1\n\tstderr path = ${errorPath}` : base.launchd.print(label))
            }
        })
    );
    assert.equal(status, 1);
    assert.ok(observedOffsets.some((offset) => (offset ?? 0) > 0));
    assert.match(stderr, /\[console\] fresh failure during this reload/u);
    assert.doesNotMatch(stderr, /BUILD_ID is missing/u);
    assert.doesNotMatch(stderr, /stale earlier error line/u);
});

test("a KeepAlive service that exits immediately with code 0 fails fast instead of exhausting the readiness budget", async () => {
    const fake = dependencies(
        {},
        {
            jobLines: { [LABEL_MODEL_ROUTER]: "\tlast exit code = 0" }
        }
    );
    let routerProbes = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options({ readyAttempts: 80 }), {
            ...fake,
            probe: async (url, jsonBody) => {
                if (url.includes("/health/readiness")) {
                    routerProbes += 1;
                    return false;
                }
                return fake.probe(url, jsonBody);
            }
        })
    );
    assert.equal(status, 1);
    assert.equal(routerProbes, 1, "a service exiting immediately with code 0 must be reported on the first check");
    assert.match(stderr, /com\.codex\.model-router is not running: exited immediately with code 0 instead of staying up/u);
});

test("a bootstrapped Router reconciles the publication once its control socket answers", async () => {
    const fake = dependencies({});
    let attempts = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            tryActivateRouterGeneration: async () => {
                assert.ok(fake.state.loaded.has(LABEL_MODEL_ROUTER));
                attempts += 1;
                return attempts === 1 ? "unavailable" : "activated";
            }
        })
    );
    assert.equal(status, 0, stderr);
    assert.equal(attempts, 2);
    assert.equal(fake.calls.filter((call) => call.startsWith("bootstrap:") && call.includes(LABEL_MODEL_ROUTER)).length, 1);
});

test("zero-downtime Router generation activation skips launchd restart when ingress succeeds", async () => {
    // Activation applies only to a Router job that is already loaded.
    const fake = dependencies({}, { loaded: new Set([LABEL_MODEL_ROUTER]) });
    let activatedCount = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            tryActivateRouterGeneration: async () => {
                activatedCount += 1;
                return "activated";
            }
        })
    );
    assert.equal(status, 0, stderr);
    assert.equal(activatedCount, 1);
    assert.ok(!fake.calls.includes(`bootout:${LABEL_MODEL_ROUTER}`), "running ingress must never be restarted when generation cutover succeeds");
    assert.ok(
        fake.calls.every((call) => !call.includes(`bootstrap:`) || !call.includes(LABEL_MODEL_ROUTER)),
        "running ingress must not be re-bootstrapped on zero-downtime activation"
    );
});

test("ingress contract checks distinguish stale ingress, either socket failure and worker-only updates", async () => {
    const socket = "/private/fixture/xacpx.sock";
    const sharedSocket = "/private/fixture/shared-state.sock";
    const status = {
        ready: true,
        activeGenerationId: "previous-worker",
        activeReleaseName: ".src-previous",
        rollbackGenerationId: null,
        generations: [],
        ingressContractVersion: ROUTER_INGRESS_CONTRACT_VERSION,
        xacpxSocketPath: socket,
        sharedStateSocketPath: sharedSocket,
        sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
        sharedStateCapabilities: [...SHARED_ROUTER_STATE_RPC_ACTIONS]
    };
    const probes: string[] = [];
    const listening = async (endpoint: string) => {
        probes.push(endpoint);
        return true;
    };
    const assess = (value: Parameters<typeof assessRouterIngress>[0]) => assessRouterIngress(value, socket, sharedSocket, listening);
    assert.equal(await assess(status), "compatible");
    assert.equal(await assess({ ...status, activeReleaseName: ".src-new-worker" }), "compatible");
    assert.equal(await assess({ ...status, ingressContractVersion: 0 }), "older-contract");
    assert.equal(await assess({ ...status, ingressContractVersion: ROUTER_INGRESS_CONTRACT_VERSION - 1 }), "older-contract");
    assert.equal(await assess({ ...status, sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION - 1 }), "older-contract");
    assert.equal(
        await assess({
            ...status,
            sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.filter((action) => action !== "report_native_codex_event")
        }),
        "older-contract"
    );
    const { ingressContractVersion: _version, ...oldStatus } = status;
    assert.equal(await assess(oldStatus), "older-contract");
    const { sharedStateContractVersion: _sharedVersion, ...unversionedState } = status;
    assert.equal(await assess(unversionedState), "older-contract");
    const { sharedStateCapabilities: _caps, ...missingCapabilities } = status;
    assert.equal(await assess(missingCapabilities), "older-contract");
    assert.equal(
        await assess({
            ...status,
            sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.filter((action) => action !== "reserve_managed_turn")
        }),
        "older-contract"
    );
    assert.equal(
        await assess({
            ...status,
            ingressContractVersion: ROUTER_INGRESS_CONTRACT_VERSION + 1
        }),
        "newer-contract"
    );
    assert.equal(
        await assess({
            ...status,
            sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION + 1
        }),
        "newer-contract"
    );
    assert.equal(await assess({ ...status, xacpxSocketPath: null }), "socket-mismatch");
    assert.equal(await assess({ ...status, xacpxSocketPath: "/tmp/wrong.sock" }), "socket-mismatch");
    assert.equal(await assess({ ...status, sharedStateSocketPath: null }), "socket-mismatch");
    assert.equal(await assess({ ...status, sharedStateSocketPath: "/tmp/wrong-state.sock" }), "socket-mismatch");
    assert.deepEqual(probes, [socket, sharedSocket, socket, sharedSocket]);
    for (const unavailable of [socket, sharedSocket]) {
        assert.equal(await assessRouterIngress(status, socket, sharedSocket, async (endpoint) => endpoint !== unavailable), "socket-unavailable");
    }
});

test("an unmanaged content-addressed Router is never reaped during cold bootstrap", async () => {
    const options_ = options();
    const staleIngressPid = 42_424;
    let isReaped = false;
    const base = dependencies(
        {},
        {
            strays: new Map([[PORTS[LABEL_MODEL_ROUTER], staleIngressPid]])
        }
    );
    let activations = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options_, {
            ...base,
            commandLine: (pid) =>
                observed(pid === staleIngressPid ? `/usr/local/bin/node ${options_.codexHome}/.src-e1b91713c062767b/router/ingress-main.ts` : null),
            kill: (pid, signal) => {
                base.kill(pid, signal);
                if (pid !== staleIngressPid || signal !== "SIGTERM") {
                    return;
                }

                isReaped = true;
                base.state.strays.delete(PORTS[LABEL_MODEL_ROUTER]);
            },
            tryActivateRouterGeneration: async () => {
                activations += 1;
                return "activated";
            }
        })
    );
    assert.equal(status, 1, stderr);
    assert.equal(isReaped, false);
    assert.equal(activations, 0);
    assert.match(stderr, /Router listener is present or cannot be verified absent/u);
});

test("an existing managed Router is preserved when its admission and drain cannot be proved", async () => {
    for (const activationOutcome of ["restart-required", "unavailable", "missing"] as const) {
        const fake = dependencies({}, { loaded: new Set([LABEL_MODEL_ROUTER]) });
        const [status, stderr] = await captureStderr(() =>
            restartServices(options(), {
                ...fake,
                ...(activationOutcome !== "missing" && { tryActivateRouterGeneration: async () => activationOutcome })
            })
        );
        assert.equal(status, 1, activationOutcome);
        assert.equal(fake.state.loaded.has(LABEL_MODEL_ROUTER), true);
        assert.ok(fake.calls.every((call) => !call.startsWith("bootout:") && !call.startsWith("bootstrap:")));
        assert.deepEqual(fake.kills, []);
        assert.deepEqual(fake.runs, [], "an unverified live ingress must not fall back to direct ensure");
        assert.match(stderr, /preserving the running (?:service|Router ingress)/u);
        assert.equal(
            /needs a new Router ingress, so this installation is not in service yet/u.test(stderr),
            activationOutcome === "restart-required"
        );
        assert.doesNotMatch(stderr, /launchctl|bootout/u, "a refusal never recommends stopping a Router that may own work");
    }
});

/**
A Router whose ingress commits its drain; its process exits when unloaded.
*/
function drainedRouter(overrides: { leasePid?: number; isConfirmed?: boolean; processStart?: ServiceRestartDependencies["processStart"] } = {}) {
    const events: string[] = [];
    const fake = dependencies({}, { loaded: new Set([LABEL_MODEL_ROUTER]) });
    const pid = JOB_PIDS[LABEL_MODEL_ROUTER];
    const restart = (): Promise<[number, string]> =>
        captureStderr(() =>
            restartServices(options(), {
                ...fake,
                launchd: {
                    ...fake.launchd,
                    bootout: (label) => {
                        if (label === LABEL_MODEL_ROUTER) events.push("bootout");
                        fake.launchd.bootout(label);
                    }
                },
                processStart: overrides.processStart ?? (() => observed(events.includes("bootout") ? null : "start")),
                tryActivateRouterGeneration: async () => (events.includes("bootout") ? "activated" : "restart-required"),
                drainRouterIngress: async () => drainedBy(overrides.leasePid ?? pid, events, overrides.isConfirmed)
            })
        );
    return { events, fake, restart };
}

test("a Router needing a new ingress is replaced once its own drain is committed and reconfirmed", async () => {
    const { events, fake, restart } = drainedRouter();
    const [status, stderr] = await restart();
    assert.equal(status, 0, stderr);
    assert.deepEqual(events, ["confirm", "bootout"], "the proof is asked for again right before the only stop");
    assert.equal(fake.calls.filter((call) => call.startsWith("bootstrap:") && call.includes(LABEL_MODEL_ROUTER)).length, 1);
    assert.deepEqual(fake.kills, []);
    assert.match(stderr, /retired after a verified drain/u);
});

/**
A PID whose process changes between two consecutive observations.
*/
function startOfReusedPid(): ServiceRestartDependencies["processStart"] {
    let reads = 0;
    return () => {
        reads += 1;
        return observed(reads % 2 === 1 ? "start" : "later");
    };
}

test("a drain that is not provably held by launchd's exact Router process stops nothing", async () => {
    for (const [name, overrides] of [
        ["another process answered", { leasePid: 101 }],
        ["the proof lapsed", { isConfirmed: false }],
        ["the process identity is unobserved", { processStart: () => unobserved("timeout", "fixture") }],
        ["the PID was reused during confirmation", { processStart: startOfReusedPid() }]
    ] as const) {
        const { events, fake, restart } = drainedRouter(overrides);
        const [status, stderr] = await restart();
        assert.equal(status, 1, name);
        assert.equal(events.includes("bootout"), false, name);
        assert.equal(events.at(-1), "release", name);
        assert.ok(fake.calls.every((call) => !call.startsWith("bootstrap:")));
        assert.deepEqual(fake.runs, [], name);
        assert.match(stderr, /preserving the running service/u);
    }
});

test("no successor starts beside a drained ingress that has not exited", async () => {
    const { events, fake, restart } = drainedRouter({ processStart: () => observed("start") });
    const [status, stderr] = await restart();
    assert.equal(status, 1);
    assert.deepEqual(events, ["confirm", "bootout"]);
    assert.ok(fake.calls.every((call) => !call.startsWith("bootstrap:")));
    assert.deepEqual(fake.kills, []);
    assert.match(stderr, /has not exited/u);
});

test("an unobservable unloaded Router and a bootstrap race never fall back to a destructive replacement", async () => {
    const unobservable = dependencies({
        listeningPids: (port) => (port === PORTS[LABEL_MODEL_ROUTER] ? unobserved("timeout", "fixture") : observed([]))
    });
    const [unobservableStatus] = await captureStderr(() => restartServices(options(), unobservable));
    assert.equal(unobservableStatus, 1);
    assert.deepEqual(unobservable.kills, []);
    assert.deepEqual(unobservable.runs, []);
    assert.ok(unobservable.calls.every((call) => !call.startsWith("bootout:") && !call.startsWith("bootstrap:")));

    const racing = dependencies({});
    const [racingStatus] = await captureStderr(() =>
        restartServices(options(), {
            ...racing,
            launchd: {
                ...racing.launchd,
                bootstrap: () => {
                    throw new Error("another Router started first");
                }
            }
        })
    );
    assert.equal(racingStatus, 1);
    assert.deepEqual(racing.kills, []);
    assert.deepEqual(racing.runs, []);
    assert.ok(racing.calls.every((call) => !call.startsWith("bootout:")));
});

test("an incompatible replacement fails without another restart", async () => {
    const fake = dependencies({});
    let activations = 0;
    const [status, stderr] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            tryActivateRouterGeneration: async () => {
                activations++;
                return "restart-required";
            }
        })
    );
    assert.equal(status, 1);
    assert.equal(activations, 1);
    assert.equal(fake.calls.filter((call) => call === `bootout:${LABEL_MODEL_ROUTER}`).length, 0);
    assert.equal(fake.calls.filter((call) => call.startsWith("bootstrap:") && call.includes(LABEL_MODEL_ROUTER)).length, 1);
    assert.match(stderr, /refusing another restart/u);
});

test("failed zero-downtime Router generation activation preserves running job instead of falling back to ensure", async () => {
    // Activation applies only to a Router job that is already loaded.
    const fake = dependencies({}, { loaded: new Set([LABEL_MODEL_ROUTER]) });
    const [status] = await captureStderr(() =>
        restartServices(options(), {
            ...fake,
            tryActivateRouterGeneration: async () => "failed"
        })
    );
    assert.equal(status, 1);
    assert.ok(!fake.calls.includes(`bootout:${LABEL_MODEL_ROUTER}`));
    assert.equal(fake.runs.length, 0);
});

test("installer compares serving ingress release rather than its active worker", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adic-", DAEMON_SOCKET_RESERVED_BYTES));
    const closure = path.join(root, ".deps-0000000000000000", "node_modules");
    mkdirSync(closure, { recursive: true });
    const publish = (policy: string, worker: string) => {
        const tree: RuntimeSourceTree = {
            nodeModules: closure,
            files: new Map([
                [
                    "package.json",
                    JSON.stringify({
                        name: "@simulatorlife/autodev-runtime",
                        type: "module",
                        exports: {}
                    })
                ],
                ["router/ingress-main.ts", 'import "./shared-state-ipc.ts";'],
                ["router/shared-state-ipc.ts", policy],
                ["router/server.ts", worker]
            ])
        };
        const name = runtimeSourceGenerationName(tree);
        const directory = path.join(root, name);
        for (const [relative, content] of tree.files) {
            const file = path.join(directory, relative);
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, content);
        }
        symlinkSync(closure, path.join(directory, "node_modules"));
        return {
            tree,
            release: {
                name,
                directory,
                entry: path.join(directory, "router/server.ts")
            }
        };
    };
    try {
        const old = publish("export const policy = 1;", "export const worker = 1;");
        const workerOnly = publish("export const policy = 1;", "export const worker = 2;");
        const changed = publish("export const policy = 2;", "export const worker = 2;");
        const status = {
            ingressReleaseName: old.release.name,
            activeReleaseName: changed.release.name,
            activeGenerationId: "worker.resume-fixture",
            rollbackGenerationId: null,
            ready: true,
            generations: []
        } satisfies Parameters<typeof doesIngressReleaseNeedReplacement>[0];
        assert.equal(await doesIngressReleaseNeedReplacement(status, workerOnly.release, workerOnly.tree), false);
        assert.equal(await doesIngressReleaseNeedReplacement(status, changed.release, changed.tree), true);
        assert.equal(
            await doesIngressReleaseNeedReplacement({ ...status, ingressReleaseName: changed.release.name }, changed.release, changed.tree),
            false
        );
        assert.equal(await doesIngressReleaseNeedReplacement({ ...status, ingressReleaseName: null }, changed.release, changed.tree), true);
        await assert.rejects(
            doesIngressReleaseNeedReplacement({ ...status, ingressReleaseName: "../invalid" }, changed.release, changed.tree),
            /Invalid serving ingress release identity/u
        );
        writeFileSync(path.join(old.release.directory, "router/shared-state-ipc.ts"), "tampered");
        await assert.rejects(doesIngressReleaseNeedReplacement(status, changed.release, changed.tree), /content does not match/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("createDefaultServiceRestartDependencies logTail enforces byte/line caps, UTF-8 boundaries, and afterByte across rotation", () => {
    const replacementCharacter = "\u{FFFD}";
    const root = mkdtempSync(path.join(tmpdir(), "autodev-service-restart-tail-"));
    try {
        const stderrLog = path.join(root, "service.err.log");
        const initial = `${"🔥".repeat(5000)}\nfirst-old\nsecond-old\n`;
        writeFileSync(stderrLog, initial, "utf8");
        const initialBytes = Buffer.byteLength(initial, "utf8");

        const defaults = createDefaultServiceRestartDependencies(options(), async () => ({ kind: "ready" }));
        const noNew = defaults.logTail(stderrLog, 8, initialBytes);
        assert.deepEqual(noNew.lines, []);
        assert.equal(noNew.coverage.status, "complete");

        const appended = Array.from({ length: 12 }, (_, index) => `restart-error-${index + 1}`).join("\n");
        writeFileSync(stderrLog, `${initial}${appended}\n`, "utf8");
        const recent = defaults.logTail(stderrLog, 8, initialBytes);
        assert.equal(recent.lines.length, 8);
        assert.equal(recent.lines[0], "restart-error-5");
        assert.equal(recent.lines.at(-1), "restart-error-12");
        assert.equal(recent.coverage.status, "partial");
        assert.deepEqual(recent.coverage.reasons, ["line_budget"]);
        for (const line of recent.lines) assert.equal(line.includes(replacementCharacter), false);

        writeFileSync(stderrLog, "fresh-after-rotation\n", "utf8");
        const rotated = defaults.logTail(stderrLog, 8, initialBytes);
        assert.deepEqual(rotated.lines, ["fresh-after-rotation"]);
        assert.equal(rotated.coverage.status, "partial");
        assert.deepEqual(rotated.coverage.reasons, ["after_byte_reset"]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
