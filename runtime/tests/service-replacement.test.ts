import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import type { CommandResult } from "../src/mcp/commands-catalogue.ts";
import {
    defaultServiceReplacementDependencies,
    drainServiceForReplacement,
    serveReplacementDrain,
    type ServiceReplacementDependencies
} from "../src/platform/service-replacement.ts";
import { privateRead, privateWrite } from "../src/shared/private-service-files.ts";

interface ReplacementStatus {
    readonly version: 1;
    readonly pid: number;
    readonly state: "serving" | "draining" | "drained";
    readonly activeExecutions: number;
    readonly settlesBy: number | null;
}

function readReplacementStatus(file: string): ReplacementStatus | null {
    const raw = privateRead(file);
    return raw ? (JSON.parse(raw) as ReplacementStatus) : null;
}

function result(): CommandResult {
    return {
        commandId: "test",
        status: "succeeded",
        exitCode: 0,
        durationMs: 1,
        stdout: "",
        stderr: "",
        outputTruncated: false
    };
}

function submit(scheduler: CommandScheduler, workspace: string, run: () => Promise<CommandResult>) {
    return scheduler.submit({
        workspace,
        commandId: "test",
        signal: new AbortController().signal,
        timeoutMs: 60_000,
        authorize() {},
        acquire: () => ({ noteCommand() {}, release() {} }),
        run
    });
}

function withDirectory(run: (directory: string) => Promise<void>) {
    return async () => {
        const directory = mkdtempSync(path.join(tmpdir(), "gateway-replacement-"));
        try {
            await run(directory);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    };
}

/**
A stand-in for the gateway process's signal surface.
*/
function fakeProcess(pid: number) {
    const listeners = new Set<() => void>();
    return {
        pid,
        on(_signal: string, listener: () => void) {
            listeners.add(listener);
        },
        off(_signal: string, listener: () => void) {
            listeners.delete(listener);
        },
        signal() {
            for (const listener of listeners) listener();
        },
        get listeners() {
            return listeners.size;
        }
    };
}

test(
    "the gateway holds command launches only while the installer renews its lease",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const scheduler = new CommandScheduler();
        const host = fakeProcess(4242);
        const drain = serveReplacementDrain({
            file,
            scheduler,
            leaseMs: 50,
            process: host as unknown as NodeJS.Process
        });
        try {
            // Advertised at start-up, before any drain.
            assert.deepEqual(readReplacementStatus(file), {
                version: 1,
                pid: 4242,
                state: "serving",
                activeExecutions: 0,
                settlesBy: null
            });
            const finish = Promise.withResolvers<CommandResult>();
            const launched = Promise.withResolvers<void>();
            const running = submit(scheduler, "/workspace/a", () => {
                launched.resolve();
                return finish.promise;
            });
            await launched.promise;
            host.signal();
            const draining = readReplacementStatus(file);
            assert.equal(draining?.state, "draining");
            assert.equal(draining?.activeExecutions, 1);
            assert.ok(draining?.settlesBy && draining.settlesBy > Date.now());
            assert.equal(
                (await submit(scheduler, "/workspace/b", async () => result())).result.stderr,
                "Command not started: the service that runs commands is being replaced by an installation. Nothing ran; resubmit it once the installation finishes."
            );
            finish.resolve(result());
            assert.equal((await running).result.status, "succeeded");
            host.signal();
            assert.equal(readReplacementStatus(file)?.state, "drained");
            // An installer that stops renewing leaves the gateway serving again.
            await new Promise((resolve) => setTimeout(resolve, 120));
            assert.equal(readReplacementStatus(file)?.state, "serving");
            assert.equal((await submit(scheduler, "/workspace/b", async () => result())).result.status, "succeeded");
        } finally {
            drain.close();
        }
        assert.equal(readReplacementStatus(file), null);
        assert.equal(host.listeners, 0);
    })
);

function scripted(
    statuses: readonly (ReplacementStatus | null)[],
    file: string,
    options: { readonly clock?: number[]; readonly alive?: boolean; readonly running?: readonly (number | null)[] } = {}
) {
    const signalled: number[] = [];
    const logged: string[] = [];
    let sleeps = 0;
    const write = (status: ReplacementStatus | null): void => privateWrite(file, status ? JSON.stringify(status) : "");
    write(statuses[0] ?? null);
    const dependencies: ServiceReplacementDependencies = {
        signal: (pid) => {
            signalled.push(pid);
            return options.alive ?? true;
        },
        sleep: async () => {
            sleeps += 1;
            write(statuses[Math.min(sleeps, statuses.length - 1)] ?? null);
        },
        runningCommands: async () => {
            assert.ok(options.running, "a service that advertises its drain is not observed from outside");
            return options.running[Math.min(sleeps, options.running.length - 1)] ?? null;
        },
        now: () => options.clock?.[Math.min(sleeps, options.clock.length - 1)] ?? 0,
        log: (line) => {
            logged.push(line);
        }
    };
    return { dependencies, signalled, logged };
}

const status = (state: ReplacementStatus["state"], activeExecutions = 0, settlesBy: number | null = null, pid = 77): ReplacementStatus => ({
    version: 1,
    pid,
    state,
    activeExecutions,
    settlesBy
});

test(
    "the installer waits for running commands, then reports the gateway drained",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const { dependencies, signalled, logged } = scripted(
            [status("serving"), status("draining", 2, 1000), status("draining", 1, 1000), status("drained")],
            file
        );
        await drainServiceForReplacement(77, { service: "MCP gateway", file }, dependencies);
        assert.deepEqual(signalled, [77, 77, 77]);
        assert.deepEqual(logged, [
            "Waiting for 2 running commands to finish before replacing the MCP gateway",
            "Waiting for 1 running command to finish before replacing the MCP gateway"
        ]);
    })
);

test(
    "a service that offers no drain is never signalled, and is released only once none of its commands runs",
    withDirectory(async (directory) => {
        const target = { service: "Runtime Commands service", file: path.join(directory, "replacement.json") };
        for (const advertised of [null, status("serving", 0, null, 78)]) {
            const { dependencies, signalled, logged } = scripted([advertised], target.file, { running: [2, 2, 1, 0] });
            await drainServiceForReplacement(77, target, dependencies);
            assert.deepEqual(signalled, []);
            assert.deepEqual(logged, [
                "Waiting for 2 running commands to finish before replacing the Runtime Commands service",
                "Waiting for 1 running command to finish before replacing the Runtime Commands service"
            ]);
        }
        const busy = scripted([null], target.file, { running: [1], clock: [0, 599_999, 600_000] });
        await assert.rejects(drainServiceForReplacement(77, target, busy.dependencies), /still runs 1 command; it was left running/u);
        const unobservable = scripted([null], target.file, { running: [null] });
        await assert.rejects(drainServiceForReplacement(77, target, unobservable.dependencies), /could not be observed; it was left running/u);
    })
);

test(
    "the commands of a real process are its supervisor descendants",
    { timeout: 20_000 },
    withDirectory(async (directory) => {
        const supervisor = path.join(directory, "command-supervisor.ts");
        writeFileSync(supervisor, "process.send?.('up'); process.on('message', () => process.exit(0)); setInterval(() => {}, 1000);");
        const service = spawn(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `
        import { fork, spawn } from "node:child_process";
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        const command = fork(${JSON.stringify(supervisor)}, { detached: true, execArgv: [] });
        command.once("message", () => process.send("running"));
        command.once("exit", () => process.send("ended"));
        process.on("message", () => command.send("stop"));
        process.once("SIGTERM", () => process.exit(0));
        `
            ],
            { stdio: ["ignore", "inherit", "inherit", "ipc"], detached: true }
        );
        const { runningCommands } = defaultServiceReplacementDependencies(() => {});
        try {
            await once(service, "message");
            assert.equal(await runningCommands(service.pid!), 1);
            service.send("stop");
            await once(service, "message");
            assert.equal(await runningCommands(service.pid!), 0, "another child of the service is not a command");
        } finally {
            const exited = once(service, "exit");
            process.kill(-service.pid!, "SIGTERM");
            await exited;
        }
    })
);

test(
    "a command that outlives its own deadline leaves the gateway running",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const { dependencies } = scripted([status("serving"), status("draining", 1, 1000)], file, { clock: [0, 500, 1000, 1000 + 30_001] });
        await assert.rejects(
            drainServiceForReplacement(77, { service: "MCP gateway", file }, dependencies),
            /did not settle by their deadlines; it was left running/u
        );
    })
);

test(
    "a gateway that never quiesces or exits is not stopped",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const stuck = scripted([status("serving"), status("draining")], file, {
            clock: [0, 0, 30_001]
        });
        await assert.rejects(
            drainServiceForReplacement(77, { service: "MCP gateway", file }, stuck.dependencies),
            /did not finish draining its commands/u
        );
        const gone = scripted([status("serving")], file, { alive: false });
        await drainServiceForReplacement(77, { service: "MCP gateway", file }, gone.dependencies);
        assert.deepEqual(gone.signalled, [77], "a process that already ended has nothing to wait for");
    })
);

test(
    "a real gateway process drains on the installer's signal",
    { timeout: 20_000 },
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const module = path.resolve(import.meta.dirname, "../src/platform/service-replacement.ts");
        const scheduler = path.resolve(import.meta.dirname, "../src/mcp/command-scheduler.ts");
        // One running command that settles 1.5s after the drain begins.
        const child = spawn(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `
        const { CommandScheduler } = await import(${JSON.stringify(scheduler)});
        const { serveReplacementDrain } = await import(${JSON.stringify(module)});
        const scheduler = new CommandScheduler();
        let settle;
        const running = scheduler.submit({
          workspace: "/workspace/a", commandId: "test",
          signal: new AbortController().signal, timeoutMs: 60000,
          authorize() {}, acquire: () => ({ noteCommand() {}, release() {} }),
          run: () => new Promise((resolve) => { settle = resolve; })
        });
        const drain = serveReplacementDrain({ file: ${JSON.stringify(file)}, scheduler });
        process.once("SIGUSR2", () => setTimeout(() => settle({
          commandId: "test", status: "succeeded", exitCode: 0, durationMs: 1,
          stdout: "", stderr: "", outputTruncated: false
        }), 1500));
        const outcome = await running;
        console.log(outcome.result.status);
        process.once("SIGTERM", () => { drain.close(); process.exit(0); });
        setInterval(() => {}, 1000);
        `
            ],
            { stdio: ["ignore", "pipe", "inherit"] }
        );
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
        });
        try {
            const deadline = Date.now() + 10_000;
            while (readReplacementStatus(file)?.pid !== child.pid) {
                assert.ok(Date.now() < deadline, "the gateway never advertised");
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const logged: string[] = [];
            await drainServiceForReplacement(
                child.pid!,
                { service: "MCP gateway", file },
                defaultServiceReplacementDependencies((line) => {
                    logged.push(line);
                })
            );
            // The command finished with its real result; nothing was cancelled.
            assert.equal(stdout, "succeeded\n");
            assert.deepEqual(logged, ["Waiting for 1 running command to finish before replacing the MCP gateway"]);
        } finally {
            const exited = new Promise((resolve) => child.once("exit", resolve));
            child.kill("SIGTERM");
            await exited;
        }
        assert.equal(readReplacementStatus(file), null);
    })
);
