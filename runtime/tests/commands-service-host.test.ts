/**
The Runtime Commands service host's lifecycle, exercised without a real
launchd, a real job or a real service.

The host owns a protected directory, a supervised job and a socket. Each
of those is a boundary the rest of the Runtime depends on, so each is
proven here with the machine's own effects injected: no job is loaded,
no service process is started, and nothing outside this test's temporary
directory is written.
*/
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import {
    issueCommandsServiceGrantToken,
    type RuntimeCommandsService,
    type RuntimeCommandsServiceOptions,
    startRuntimeCommandsService
} from "../src/mcp/commands-service.ts";
import { createCommandsServiceOriginAuthority } from "../src/mcp/commands-service-origin.ts";
import {
    answerCommandsServiceReadiness,
    CommandsServiceClientTransport,
    isCommandsServiceOwnerReady,
    readCommandsServiceOpeningFrame
} from "../src/mcp/commands-service-transport.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import {
    COMMANDS_SERVICE_HOST_LABEL,
    type CommandsServiceHostDependencies,
    commandsServiceHostDirectory,
    commandsServiceHostLaunchAgentPath,
    type CommandsServiceHostLaunchd,
    type CommandsServiceHostPaths,
    commandsServiceHostSecretFile,
    type CommandsServiceHostState,
    commandsServiceHostStateFile,
    doesCommandsServiceSocketAnswer,
    ensureCommandsServiceHost,
    isCommandsServiceHostReady,
    readCommandsServiceHostSecret,
    readCommandsServiceHostStartupState,
    readCommandsServiceHostState,
    runCommandsServiceHost,
    stopCommandsServiceHost
} from "../src/platform/commands-service-host.ts";
import { defaultServiceReplacementDependencies, drainServiceForReplacement, replacementStatusFile } from "../src/platform/service-replacement.ts";
import type { ProbeWaitDependencies } from "../src/shared/bounded-wait.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";
import { createProcessFixtureScope } from "./support/commands-service-process-fixture.ts";

interface HostFixture {
    readonly paths: CommandsServiceHostPaths;
    readonly dependencies: CommandsServiceHostDependencies;
    readonly calls: string[];
    readonly started: RuntimeCommandsServiceOptions[];
    readonly bootstrapStates: (CommandsServiceHostState | undefined)[];
    /**
  Whether a bootstrapped job brings the service up with it.
  */
    serveAfterBootstrap(isServing: boolean): void;
    /**
  Whether the service behind the job is answering its socket.
  */
    setServing(isServing: boolean): void;
    /**
  Publish another installed Runtime generation, the way an install does.
  */
    publishGeneration(name: string): void;
    serviceSnapshot(): ReturnType<RuntimeCommandsService["snapshot"]> | undefined;
    closeService(): Promise<void>;
    cleanup(): void;
}

function createPrivateDirectories(directories: readonly string[]): void {
    for (const directory of directories) mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function createTemporaryRoot(): string {
    return mkdtempSync(path.join(tmpdir(), "autodev-commands-host-"));
}

function createHostFixture(fixtureOptions: { readonly runRealService?: boolean } = {}): HostFixture {
    const root = realpathSync(createTemporaryRoot());
    const home = path.join(root, "home");
    const codexHome = path.join(root, ".codex");
    const repositoryRoot = path.join(root, "repository");
    createPrivateDirectories([home, codexHome, repositoryRoot]);
    const socketDirectory = createShortTemporaryDirectory("adch-", Buffer.byteLength("/commands.sock"));
    const calls: string[] = [];
    const started: RuntimeCommandsServiceOptions[] = [];
    const bootstrapStates: (CommandsServiceHostState | undefined)[] = [];
    let isLoaded = false;
    let isServiceServing = false;
    let isServingOnBootstrap = true;
    let liveService: RuntimeCommandsService | undefined;
    let serviceStartup: Promise<RuntimeCommandsService> | undefined;
    let serviceClosing: Promise<void> | undefined;

    const job: CommandsServiceHostLaunchd = {
        isLoaded: () => isLoaded,
        bootout: () => {
            calls.push("bootout");
            isLoaded = false;
            isServiceServing = false;
            if (!liveService) return;
            serviceClosing = liveService.close();
            liveService = undefined;
        },
        disable: () => {
            calls.push("disable");
        },
        enable: () => {
            calls.push("enable");
        },
        bootstrap: () => {
            calls.push("bootstrap");
            const plist = readFileSync(commandsServiceHostLaunchAgentPath({ repositoryRoot, home, codexHome }), "utf8");
            const runner = /<string>([^<]*\/cli\/commands-service\.ts)<\/string>/u.exec(plist)?.[1];
            assert.ok(runner, "the fixture must start the actual runner named by launchd");
            bootstrapStates.push(readCommandsServiceHostStartupState(codexHome, runner));
            isLoaded = true;
            isServiceServing = isServingOnBootstrap && bootstrapStates.at(-1) !== undefined;
            const state = bootstrapStates.at(-1);
            const secret = readCommandsServiceHostSecret(codexHome);
            if (state && secret && fixtureOptions.runRealService) {
                serviceStartup = startRuntimeCommandsService({
                    codexHome,
                    originContext: { home, repositoryRoot, catalogueWorkspace: repositoryRoot },
                    socketPath: state.socketPath,
                    secret,
                    generation: state.generation,
                    resolveScope: () => createProcessFixtureScope(root),
                    isGrantCurrent: (grant) => grant.generation === state.generation
                });
            }
        },
        print: () => (isLoaded ? `\tpid = ${fixtureOptions.runRealService ? process.pid : 4242}\n` : "")
    };

    const dependencies: CommandsServiceHostDependencies = {
        platform: "darwin",
        launchd: () => job,
        launchValues: () => ({
            codexHome,
            home,
            repositoryRoot,
            nodeBin: process.execPath,
            codexBin: "",
            agyBin: "",
            consolePort: "4100"
        }),
        socketDirectory: () => socketDirectory,
        startService: async (serviceOptions) => {
            started.push(serviceOptions);
            const scheduler = new CommandScheduler();
            const service: RuntimeCommandsService = {
                socketPath: serviceOptions.socketPath,
                scheduler,
                snapshot: () => ({
                    activeConnections: 0,
                    retainedSessions: 0,
                    retainedFrontends: 0,
                    activeTasks: 0,
                    scheduler: scheduler.snapshot()
                }),
                close: async () => {
                    await scheduler.close();
                }
            };
            return service;
        },
        probe: async (socketPath) => {
            if (!fixtureOptions.runRealService) return isServiceServing;
            const closing = serviceClosing;
            serviceClosing = undefined;
            if (closing) await closing;
            const startup = serviceStartup;
            serviceStartup = undefined;
            if (startup) liveService = await startup;
            return doesCommandsServiceSocketAnswer(socketPath);
        },
        probeReady: async (state, secret, pid) => {
            if (!fixtureOptions.runRealService) return isServiceServing;
            if (!(await dependencies.probe(state.socketPath))) return false;
            return isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, pid);
        },
        drainCommands: async (pid) => {
            calls.push(`drain ${pid}`);
        },
        wait: async (waitDependencies: ProbeWaitDependencies) => {
            await waitDependencies.sleep(0);
            return waitDependencies.probe();
        },
        sleep: async () => {}
    };

    const publishGeneration = (name: string): void => {
        const directory = path.join(codexHome, name);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        rmSync(path.join(codexHome, "src"), { force: true });
        symlinkSync(directory, path.join(codexHome, "src"));
    };
    publishGeneration(".src-0123456789abcdef");

    return {
        paths: { repositoryRoot, home, codexHome },
        dependencies,
        calls,
        started,
        bootstrapStates,
        serveAfterBootstrap: (isServing: boolean) => {
            isServingOnBootstrap = isServing;
        },
        setServing: (isServing: boolean) => {
            isServiceServing = isServing;
        },
        publishGeneration,
        serviceSnapshot: () => liveService?.snapshot(),
        closeService: async () => {
            const startup = serviceStartup;
            serviceStartup = undefined;
            if (startup) liveService = await startup;
            const running = liveService;
            liveService = undefined;
            if (running) await running.close();
            const closing = serviceClosing;
            serviceClosing = undefined;
            if (closing) await closing;
        },
        cleanup: () => {
            rmSync(root, { recursive: true, force: true });
            rmSync(socketDirectory, { recursive: true, force: true });
        }
    };
}

test("the host keeps its key and its state in the Runtime's protected directory", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const state = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const directory = commandsServiceHostDirectory(fixture.paths.codexHome);
    const keyFile = commandsServiceHostSecretFile(fixture.paths.codexHome);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    const key = readCommandsServiceHostSecret(fixture.paths.codexHome);
    assert.ok(key);
    assert.match(key, /^[0-9a-f]{64}$/u);
    // The key is the service's own credential: it reaches neither the
    // installed state nor the job that runs the service.
    const stateText = readFileSync(commandsServiceHostStateFile(fixture.paths.codexHome), "utf8");
    const plist = readFileSync(commandsServiceHostLaunchAgentPath(fixture.paths), "utf8");
    assert.ok(!stateText.includes(key));
    assert.ok(!plist.includes(key));
    assert.ok(plist.includes(COMMANDS_SERVICE_HOST_LABEL));
    // The job's environment carries paths, never a credential.
    const environment = plist.slice(plist.indexOf("<key>EnvironmentVariables</key>"));
    assert.ok(!environment.includes(key));
    assert.equal(state.generation, ".src-0123456789abcdef");
    assert.equal(state.socketPath.startsWith(path.sep), true);
});

test("the host serves only after the service answers its socket", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), false);
    const state = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), true);
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), state);
    // A job that is loaded but not serving is not a ready host.
    fixture.setServing(false);
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), false);
    // Reconciling a host whose service stopped brings the job back.
    await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), true);
});

test("launchd starts each installed generation with its exact staged service state", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(fixture.bootstrapStates[0]?.generation, first.generation);

    fixture.publishGeneration(".src-fedcba9876543210");
    const upgraded = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(fixture.bootstrapStates[1]?.generation, upgraded.generation);
    assert.notEqual(upgraded.generation, first.generation);
});

test("an unobservable loaded Commands host is not stopped without a drainable PID", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    const before = [...fixture.calls];
    const job = fixture.dependencies.launchd(fixture.paths.home);
    await assert.rejects(
        ensureCommandsServiceHost(fixture.paths, {
            ...fixture.dependencies,
            launchd: () => ({ ...job, print: () => "\tstate = running\n\tactive count = 1\n" })
        }),
        /loaded job.*PID.*unverified/u
    );
    assert.deepEqual(fixture.calls, before);
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first);
});

test("an explicitly stopped loaded Commands job can be replaced without a fictitious drain", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    fixture.setServing(false);
    const job = fixture.dependencies.launchd(fixture.paths.home);
    const before = fixture.calls.length;
    const upgraded = await ensureCommandsServiceHost(fixture.paths, {
        ...fixture.dependencies,
        launchd: () => ({
            ...job,
            print: () =>
                fixture.calls.slice(before).includes("bootstrap")
                    ? job.print(COMMANDS_SERVICE_HOST_LABEL)
                    : "\tactive count = 0\n\tstate = not running\n"
        })
    });
    assert.notEqual(upgraded.generation, first.generation);
    assert.deepEqual(fixture.calls.slice(before), ["bootout", "enable", "bootstrap"]);
});

test("a concurrent reconcile or stop cannot interrupt a Commands host replacement", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    const { promise: draining, resolve: enteredDrain } = Promise.withResolvers<void>();
    const { promise: release, resolve: releaseDrain } = Promise.withResolvers<void>();
    const replacement = ensureCommandsServiceHost(fixture.paths, {
        ...fixture.dependencies,
        drainCommands: async () => {
            enteredDrain();
            await release;
        }
    });
    await draining;
    try {
        const before = [...fixture.calls];
        await assert.rejects(ensureCommandsServiceHost(fixture.paths, fixture.dependencies), /install is locked/u);
        await assert.rejects(stopCommandsServiceHost(fixture.paths, fixture.dependencies), /install is locked/u);
        assert.deepEqual(fixture.calls, before, "neither contender reached launchd");
        assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first);
    } finally {
        releaseDrain();
        await replacement;
    }
    assert.equal(readCommandsServiceHostState(fixture.paths.codexHome)?.generation, ".src-fedcba9876543210");
});

test("only publishes the new Commands host generation after its readiness probe", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    const observed: Array<CommandsServiceHostState | undefined> = [];
    const upgraded = await ensureCommandsServiceHost(fixture.paths, {
        ...fixture.dependencies,
        wait: async (waitDependencies) => {
            observed.push(readCommandsServiceHostState(fixture.paths.codexHome));
            assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), false);
            assert.deepEqual(readCommandsServiceHostStartupState(fixture.paths.codexHome, first.runner), first);
            assert.equal(readCommandsServiceHostStartupState(fixture.paths.codexHome, "/unrelated/runner"), undefined);
            return waitDependencies.probe();
        }
    });
    assert.deepEqual(observed, [first], "other service clients must not see the candidate as committed while it is being qualified");
    assert.notEqual(upgraded.generation, first.generation);
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), upgraded);
    const stagedFile = path.join(commandsServiceHostDirectory(fixture.paths.codexHome), "staged.json");
    assert.equal(existsSync(stagedFile), false);
});

test("a republished Runtime generation cannot commit the candidate's stale readiness proof", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    await assert.rejects(
        ensureCommandsServiceHost(fixture.paths, {
            ...fixture.dependencies,
            wait: async (waitDependencies, timeout) => {
                const ready = await fixture.dependencies.wait(waitDependencies, timeout);
                fixture.publishGeneration(".src-aaaaaaaaaaaaaaaa");
                return ready;
            }
        }),
        /generation changed while the Commands service was starting/u
    );
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first);
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), false);
});

test("an abandoned staged host is not committed or restarted implicitly; explicit stop clears it", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    const candidate = {
        ...first,
        generation: ".src-fedcba9876543210",
        runner: path.join(fixture.paths.codexHome, ".src-fedcba9876543210", "cli", "commands-service.ts")
    };
    const stagedFile = path.join(commandsServiceHostDirectory(fixture.paths.codexHome), "staged.json");
    writeFileSync(stagedFile, JSON.stringify(candidate), { mode: 0o600 });
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first);
    assert.deepEqual(readCommandsServiceHostStartupState(fixture.paths.codexHome, candidate.runner), candidate);
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), false);
    const calls = [...fixture.calls];
    await assert.rejects(ensureCommandsServiceHost(fixture.paths, fixture.dependencies), /unresolved staged installation/u);
    assert.deepEqual(fixture.calls, calls, "an interrupted replacement requires an explicit stop before retrying");
    await stopCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(existsSync(stagedFile), false);
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first);
    const upgraded = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(upgraded.generation, candidate.generation);
});

test("readiness follows a real socket, not a leftover socket file", async (t) => {
    const socketDirectory = createShortTemporaryDirectory("adch-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    assert.equal(await doesCommandsServiceSocketAnswer(socketPath), false);
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    t.after(
        () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
            })
    );
    assert.equal(await doesCommandsServiceSocketAnswer(socketPath), true);
});

test("a listening socket without the Commands owner cannot prove the host ready", async (t) => {
    const fixture = createHostFixture();
    const state = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const server = createServer((socket) => socket.destroy());
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fixture.cleanup();
    });
    await new Promise<void>((resolve) => server.listen(state.socketPath, resolve));
    assert.equal(await doesCommandsServiceSocketAnswer(state.socketPath), true, "the socket is genuinely occupied");
    assert.equal(
        await isCommandsServiceHostReady(fixture.paths, {
            ...fixture.dependencies,
            probeReady: (expected, secret, pid) => isCommandsServiceOwnerReady(expected.socketPath, secret, expected.generation, pid)
        }),
        false,
        "connectivity alone must not authorize generation publication"
    );
});

test("the owner challenge binds the process, generation, secret and fresh nonce without retaining a session", async (t) => {
    const fixture = createHostFixture({ runRealService: true });
    t.after(async () => {
        await fixture.closeService();
        fixture.cleanup();
    });
    const state = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const secret = readCommandsServiceHostSecret(state.codexHome);
    assert.ok(secret);
    assert.equal(await isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, process.pid), true);
    assert.equal(await isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, process.pid + 1), false);
    assert.equal(await isCommandsServiceOwnerReady(state.socketPath, secret, ".src-fedcba9876543210", process.pid), false);
    const wrongSecret = (secret[0] === "a" ? "b" : "a") + secret.slice(1);
    assert.equal(await isCommandsServiceOwnerReady(state.socketPath, wrongSecret, state.generation, process.pid), false);
    assert.equal(fixture.serviceSnapshot()?.retainedSessions, 0);
    assert.equal(fixture.serviceSnapshot()?.retainedFrontends, 0);
    assert.equal(fixture.serviceSnapshot()?.activeTasks, 0);
    await fixture.closeService();
    // A genuine signed response for a different challenge is still not an
    // attestation of the listener's current readiness.
    let shouldReplayNonce = true;
    const replay = createServer((socket) => {
        void (async () => {
            const opening = await readCommandsServiceOpeningFrame(socket);
            if (opening.type !== "autodev.commands.probe") throw new Error("Expected a readiness challenge.");
            await answerCommandsServiceReadiness(
                socket,
                secret,
                shouldReplayNonce ? "0".repeat(64) : opening.nonce,
                state.generation,
                shouldReplayNonce ? state.socketPath : state.socketPath + ".other"
            );
        })().catch(() => socket.destroy());
    });
    await new Promise<void>((resolve) => replay.listen(state.socketPath, resolve));
    try {
        assert.equal(await isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, process.pid), false);
        shouldReplayNonce = false;
        assert.equal(await isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, process.pid), false);
    } finally {
        await new Promise<void>((resolve) => replay.close(() => resolve()));
    }
});

test("a silent occupied socket is not ready and a replaced PID invalidates a successful owner proof", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const state = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const secret = readCommandsServiceHostSecret(state.codexHome);
    assert.ok(secret);
    const silent = createServer((socket) => socket.resume());
    await new Promise<void>((resolve) => silent.listen(state.socketPath, resolve));
    try {
        assert.equal(await doesCommandsServiceSocketAnswer(state.socketPath), true);
        assert.equal(await isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, 4242, 20), false);
    } finally {
        await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
    let hasNewPid = false;
    const job = fixture.dependencies.launchd(fixture.paths.home);
    assert.equal(
        await isCommandsServiceHostReady(fixture.paths, {
            ...fixture.dependencies,
            launchd: () => ({ ...job, print: () => `\tpid = ${hasNewPid ? 4243 : 4242}\n` }),
            probeReady: async () => {
                hasNewPid = true;
                return true;
            }
        }),
        false
    );
});

test("generation replacement restarts the real Runtime Commands service with current grants", async (t) => {
    const fixture = createHostFixture({ runRealService: true });
    t.after(async () => {
        await fixture.closeService();
        fixture.cleanup();
    });

    ensureLocalAdmission(fixture.paths.codexHome);
    const scope = createProcessFixtureScope(path.dirname(fixture.paths.repositoryRoot));
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(await doesCommandsServiceSocketAnswer(first.socketPath), true);

    const originContext = {
        home: first.home,
        codexHome: first.codexHome,
        repositoryRoot: first.repositoryRoot,
        catalogueWorkspace: first.repositoryRoot
    };
    const originAuthority = createCommandsServiceOriginAuthority(originContext);
    const firstToken = issueCommandsServiceGrantToken(
        readCommandsServiceHostSecret(first.codexHome) ?? "",
        {
            role: scope.role,
            workspace: scope.workspace,
            workspaceId: scope.workspaceId,
            commandProfile: scope.commandProfile,
            catalogueRevision: scope.digest,
            origin: { kind: "operator", actor: "commands-host-generation-test" },
            generation: first.generation,
            expiresAt: Date.now() + 60_000
        },
        originAuthority
    );
    const firstClient = new Client({ name: "commands-host-generation-test", version: "1.0.0" });
    await firstClient.connect(new CommandsServiceClientTransport({ socketPath: first.socketPath, token: firstToken }));
    assert.ok((await firstClient.listTools()).tools.some((tool) => tool.name === "test"));
    await firstClient.close();

    fixture.publishGeneration(".src-fedcba9876543210");
    const upgraded = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.notEqual(upgraded.generation, first.generation);
    assert.equal(fixture.bootstrapStates.at(-1)?.generation, upgraded.generation);
    assert.equal(await doesCommandsServiceSocketAnswer(upgraded.socketPath), true);

    const staleClient = new Client({ name: "commands-host-stale-generation-test", version: "1.0.0" });
    const staleTransport = new CommandsServiceClientTransport({ socketPath: upgraded.socketPath, token: firstToken });
    await assert.rejects(staleClient.connect(staleTransport));
    await staleTransport.close();

    const upgradedToken = issueCommandsServiceGrantToken(
        readCommandsServiceHostSecret(upgraded.codexHome) ?? "",
        {
            role: scope.role,
            workspace: scope.workspace,
            workspaceId: scope.workspaceId,
            commandProfile: scope.commandProfile,
            catalogueRevision: scope.digest,
            origin: { kind: "operator", actor: "commands-host-generation-test" },
            generation: upgraded.generation,
            expiresAt: Date.now() + 60_000
        },
        originAuthority
    );
    const upgradedClient = new Client({ name: "commands-host-generation-test", version: "1.0.0" });
    await upgradedClient.connect(new CommandsServiceClientTransport({ socketPath: upgraded.socketPath, token: upgradedToken }));
    assert.ok((await upgradedClient.listTools()).tools.some((tool) => tool.name === "test"));
    await upgradedClient.close();
});

test("a replaced service finishes its commands before it is stopped, or is not stopped", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.deepEqual(fixture.calls, ["bootout", "enable", "bootstrap"], "nothing runs before the first start");
    const plist = readFileSync(commandsServiceHostLaunchAgentPath(fixture.paths), "utf8");
    fixture.publishGeneration(".src-fedcba9876543210");
    fixture.calls.length = 0;
    await assert.rejects(
        ensureCommandsServiceHost(fixture.paths, {
            ...fixture.dependencies,
            drainCommands: async () => {
                throw new Error("fixture commands did not settle");
            }
        }),
        /\(command drain\): fixture commands did not settle; the previous service configuration was retained/u
    );
    assert.deepEqual(fixture.calls, [], "the serving job is untouched");
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first);
    assert.equal(readFileSync(commandsServiceHostLaunchAgentPath(fixture.paths), "utf8"), plist);
    await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.deepEqual(fixture.calls, ["drain 4242", "bootout", "enable", "bootstrap"]);
});

test("a serving host answers the installer's drain and withdraws it when it stops", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.setServing(false);
    let scheduler: CommandScheduler | undefined;
    const running = runCommandsServiceHost(
        fixture.paths,
        {},
        {
            ...fixture.dependencies,
            startService: async (options) => {
                const service = await fixture.dependencies.startService(options);
                ({ scheduler } = service);
                return service;
            }
        },
        readCommandsServiceHostState(fixture.paths.codexHome)!.runner
    );
    // The host runs in this process, whose test runner writes a report on the drain's signal.
    const { reportOnSignal } = process.report;
    process.report.reportOnSignal = false;
    t.after(() => {
        process.report.reportOnSignal = reportOnSignal;
    });
    const file = replacementStatusFile(commandsServiceHostDirectory(fixture.paths.codexHome));
    for (let attempt = 0; attempt < 100 && !existsSync(file); attempt += 1) await delay(10);
    const waited: string[] = [];
    await drainServiceForReplacement(
        process.pid,
        { service: "Runtime Commands service", file },
        defaultServiceReplacementDependencies((line) => {
            waited.push(line);
        })
    );
    assert.equal(scheduler?.quiescence().quiescent, true);
    assert.deepEqual(waited, []);
    process.emit("SIGTERM");
    assert.equal(await running, 0);
    assert.equal(existsSync(file), false);
});

test("reconciling an unchanged host changes nothing", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const calls = [...fixture.calls];
    const second = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.deepEqual(second, first);
    assert.deepEqual(fixture.calls, calls);
});

test("a failed candidate leaves the previous service configuration in place", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const previousPlist = readFileSync(commandsServiceHostLaunchAgentPath(fixture.paths), "utf8");
    fixture.publishGeneration(".src-fedcba9876543210");
    fixture.serveAfterBootstrap(false);
    await assert.rejects(ensureCommandsServiceHost(fixture.paths, fixture.dependencies), /service readiness/);
    assert.equal(readFileSync(commandsServiceHostLaunchAgentPath(fixture.paths), "utf8"), previousPlist);
    const restored = readCommandsServiceHostState(fixture.paths.codexHome);
    assert.deepEqual(restored, first);
    const stagedFile = path.join(commandsServiceHostDirectory(fixture.paths.codexHome), "staged.json");
    assert.equal(existsSync(stagedFile), false);
    // The previous job was started again rather than left unloaded.
    assert.equal(fixture.calls.at(-1), "bootstrap");
});

test("a failed candidate whose previous service cannot start again reports both failures", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const first = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    fixture.publishGeneration(".src-fedcba9876543210");
    const job = fixture.dependencies.launchd(fixture.paths.home);
    const errors = ["candidate refused", "previous refused"];
    await assert.rejects(
        ensureCommandsServiceHost(fixture.paths, {
            ...fixture.dependencies,
            launchd: () => ({
                ...job,
                bootstrap: () => {
                    throw new Error(errors.shift());
                }
            })
        }),
        /setup failed \(launchd start\): candidate refused; the previous service could not be restored: previous refused/u
    );
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), first, "its state is back for the next attempt");
});

test("the owner stops the service it owns and keeps its protected state", async (t) => {
    const fixture = createHostFixture();
    t.after(() => fixture.cleanup());
    const state: CommandsServiceHostState = await ensureCommandsServiceHost(fixture.paths, fixture.dependencies);
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(state.socketPath, resolve));
    t.after(
        () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
            })
    );
    const outcome = await stopCommandsServiceHost(fixture.paths, fixture.dependencies);
    assert.equal(outcome.wasRunning, true);
    assert.ok(fixture.calls.includes("disable"));
    assert.equal(existsSync(state.socketPath), false);
    assert.equal(await isCommandsServiceHostReady(fixture.paths, fixture.dependencies), false);
    // The key and the state outlive the stop, so a later reconcile brings
    // the same service back rather than issuing a new key.
    assert.ok(readCommandsServiceHostSecret(fixture.paths.codexHome));
    assert.deepEqual(readCommandsServiceHostState(fixture.paths.codexHome), state);
});
