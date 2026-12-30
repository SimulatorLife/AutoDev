import assert from "node:assert/strict";
import test from "node:test";

import { LABEL_AUTODEV_CONSOLE } from "../src/platform/console-ensure.ts";
import { __testing as router, type RouterEnsureDependencies, type RouterEnsureOptions } from "../src/platform/router-ensure.ts";
import { __serviceRestartTesting as restart, type ServiceRestartDependencies, type ServiceRestartOptions } from "../src/platform/service-restart.ts";
import { type Observation, observed, unavailable } from "../src/shared/os-observation.ts";

const denied = () => unavailable("access-denied", "denied");

interface Process {
    start?: string | null;
    command?: string | null;
    exists?: boolean;
}

/**
The Router's dependencies over a table of processes; a missing entry is an
absent process and `"denied"` an unobservable one.
*/
function routerDependencies(table: Map<number, Process | "denied">, listeners: Observation<readonly number[]> = observed([])) {
    const signals: string[] = [];
    const unlinks: string[] = [];
    let probes = 0;
    const entry = (pid: number) => table.get(pid);
    const dependencies = {
        observeProcessExists: (pid: number) => (entry(pid) === "denied" ? denied() : observed(entry(pid) !== undefined)),
        observeProcessStart: (pid: number) => {
            const value = entry(pid);
            return value === "denied" ? denied() : observed(value === undefined ? null : (value.start ?? null));
        },
        observeCommandLine: (pid: number) => {
            const value = entry(pid);
            return value === "denied" ? denied() : observed(value === undefined ? null : (value.command ?? null));
        },
        observeListeners: () => listeners,
        signalPid: (pid: number, signal: string) => {
            signals.push(`${signal}:${pid}`);
            return true;
        },
        sleep: async () => undefined,
        mkdir: async () => undefined,
        chmod: async () => undefined,
        stat: async () => ({ size: 1 }),
        readFile: async () => "4242\n",
        unlink: async (file: string) => {
            unlinks.push(file);
        },
        probe: async () => {
            probes += 1;
            return probes > 1;
        }
    };
    return { dependencies: dependencies as unknown as RouterEnsureDependencies, signals, unlinks };
}

const ROUTER_OPTIONS = {
    routerPort: 4100,
    paths: { runDir: "/run", launcher: "/launcher", fallbackPidFile: "/pid" }
} as unknown as RouterEnsureOptions;
const FALLBACK_COMMAND = "/bin/bash /home/.codex/hooks/run-autodev-model-router.sh";

test("fallback ownership needs the command line and start identity; an unobservable process is never owned", () => {
    const table = new Map<number, Process | "denied">([
        [1, { start: "s1", command: FALLBACK_COMMAND }],
        [2, { start: "s2", command: "/usr/bin/other" }],
        [3, "denied"]
    ]);
    const { dependencies } = routerDependencies(table);
    assert.deepEqual(router.proveFallbackOwner(dependencies, 1), { kind: "owned", start: "s1" });
    assert.deepEqual(router.proveFallbackOwner(dependencies, 2), { kind: "foreign" });
    assert.deepEqual(router.proveFallbackOwner(dependencies, 3), { kind: "unknown" });
    assert.deepEqual(router.proveFallbackOwner(dependencies, 4), { kind: "foreign" });
});

test("a changed start identity during fallback observation is neither replaced nor signalled", async () => {
    const table = new Map<number, Process | "denied">([[4242, { start: "original", command: FALLBACK_COMMAND }]]);
    const { dependencies, signals, unlinks } = routerDependencies(table);
    let calls = 0;
    const observeProcessStart = () => observed(calls++ === 0 ? "original" : "other-start");
    const result = await router.ensureViaFallback({ ...dependencies, observeProcessStart }, ROUTER_OPTIONS);
    assert.equal(result, 4);
    assert.deepEqual(signals, []);
    assert.deepEqual(unlinks, []);
});

test("an owned fallback Router with a failed probe is preserved", async () => {
    const table = new Map<number, Process | "denied">([[4242, { start: "original", command: FALLBACK_COMMAND }]]);
    const { dependencies, signals, unlinks } = routerDependencies(table);
    assert.equal(await router.ensureViaFallback(dependencies, ROUTER_OPTIONS), 4);
    assert.deepEqual(signals, []);
    assert.deepEqual(unlinks, []);
});

test("an unobservable fallback process is neither signalled nor replaced", async () => {
    const { dependencies, signals, unlinks } = routerDependencies(new Map([[4242, "denied"]]));
    assert.equal(await router.ensureViaFallback(dependencies, ROUTER_OPTIONS), 4);
    assert.deepEqual(signals, []);
    assert.deepEqual(unlinks, []);
});

test("only observed absence removes an exited fallback's PID evidence", async () => {
    const { dependencies, signals, unlinks } = routerDependencies(new Map());
    // An unrelated port responder detected after removing the stale PID must not be replaced.
    assert.equal(await router.ensureViaFallback({ ...dependencies, probe: async () => true }, ROUTER_OPTIONS), 3);
    assert.deepEqual(unlinks, ["/pid"]);
    assert.deepEqual(signals, []);
});

test("the launchd job owns the Router port only as its sole listener", () => {
    const owned = (listeners: Observation<readonly number[]>, pid: number | null = 50) =>
        router.isSoleRouterListener(routerDependencies(new Map(), listeners).dependencies, ROUTER_OPTIONS, pid);
    assert.equal(owned(observed([50])), true);
    assert.equal(owned(observed([50, 51])), false, "a foreign second listener");
    assert.equal(owned(observed([51])), false);
    assert.equal(owned(observed([])), false);
    assert.equal(owned(denied()), false);
    assert.equal(owned(observed([50]), null), false);
});

const RESTART_OPTIONS = { repositoryRoot: "/repo", codexHome: "/home/.codex", consolePort: 3000, home: "/home" } as unknown as ServiceRestartOptions;
const CONSOLE_LABEL = LABEL_AUTODEV_CONSOLE;

function restartDependencies(fields: Partial<ServiceRestartDependencies>): ServiceRestartDependencies {
    return {
        sleep: async () => undefined,
        kill: () => undefined,
        launchd: { isLoaded: () => false },
        processStart: () => observed("start"),
        ...fields
    } as unknown as ServiceRestartDependencies;
}

test("service ownership falls back to the working directory only when the command line is not observed", () => {
    const owned = (command: Observation<string | null>, cwd: Observation<string | null>) =>
        restart.isOwnedServiceProcess(
            RESTART_OPTIONS,
            CONSOLE_LABEL,
            77,
            restartDependencies({ commandLine: () => command, workingDirectory: () => cwd })
        );
    assert.equal(owned(observed("node /repo/console/node_modules/next/dist/bin/next start"), denied()), true);
    assert.equal(owned(denied(), observed("/repo/console")), true);
    assert.equal(owned(observed("node /elsewhere/server.js"), observed("/elsewhere")), false);
    assert.equal(owned(denied(), denied()), false);
    assert.equal(owned(observed(null), observed(null)), false);
});

test("a reused service PID is not signalled after ownership changes", async () => {
    let startReads = 0;
    const signals: string[] = [];
    const dependencies = restartDependencies({
        listeningPids: () => observed([77]),
        commandLine: () => observed("node /repo/console/node_modules/next/dist/bin/next start"),
        workingDirectory: () => observed("/repo/console"),
        processStart: () => observed(startReads++ < 2 ? "original" : "replacement"),
        kill: (_pid, signal) => {
            signals.push(signal);
        }
    });
    assert.equal(await restart.didReapUnmanaged(RESTART_OPTIONS, CONSOLE_LABEL, dependencies), false);
    assert.deepEqual(signals, []);
});

test("a reused service PID is not escalated to SIGKILL", async () => {
    let isReplaced = false;
    const signals: string[] = [];
    const dependencies = restartDependencies({
        listeningPids: () => observed([77]),
        commandLine: () => observed("node /repo/console/node_modules/next/dist/bin/next start"),
        workingDirectory: () => observed("/repo/console"),
        processStart: () => observed(isReplaced ? "replacement" : "original"),
        sleep: async () => {
            isReplaced = true;
        },
        kill: (_pid, signal) => {
            signals.push(signal);
        }
    });
    assert.equal(await restart.didReapUnmanaged(RESTART_OPTIONS, CONSOLE_LABEL, dependencies), false);
    assert.deepEqual(signals, ["SIGTERM"]);
});

test("service reaping verifies that every listener left the port", async () => {
    let listeners: readonly number[] = [77];
    const dependencies = restartDependencies({
        listeningPids: () => observed(listeners),
        commandLine: () => observed("node /repo/console/node_modules/next/dist/bin/next start"),
        workingDirectory: () => observed("/repo/console"),
        kill: () => {
            listeners = [88];
        }
    });
    assert.equal(await restart.didReapUnmanaged(RESTART_OPTIONS, CONSOLE_LABEL, dependencies), false);
});

test("a port is released only when its listeners were observed without the process", async () => {
    const release = (listeners: () => Observation<readonly number[]>) =>
        restart.didWaitForPortRelease(restartDependencies({ listeningPids: listeners }), 3000, 77, 2);
    assert.equal(await release(() => observed([])), true);
    assert.equal(await release(() => observed([88])), true);
    assert.equal(await release(() => observed([88, 77])), false);
    assert.equal(await release(denied), false, "an unobserved port is not a free port");
});

test("an unobserved Console port is never safe to publish or reap", async () => {
    const dependencies = restartDependencies({ listeningPids: denied });
    assert.equal(restart.isConsolePortSafeToPublish(RESTART_OPTIONS, dependencies), false);
    assert.equal(await restart.didReapUnmanaged(RESTART_OPTIONS, CONSOLE_LABEL, dependencies), false);
    const foreign = restartDependencies({
        listeningPids: () => observed([501, 502]),
        commandLine: (pid) => observed(pid === 501 ? "node /repo/console/node_modules/next/dist/bin/next" : "python -m http.server"),
        workingDirectory: () => observed("/tmp")
    });
    assert.equal(restart.isConsolePortSafeToPublish(RESTART_OPTIONS, foreign), false, "every listener is checked, not the first");
});
