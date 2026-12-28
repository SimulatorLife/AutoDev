import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import type { CommandResult } from "../src/mcp/commands-catalogue.ts";
import {
    defaultGatewayReplacementDrainDependencies,
    drainGatewayForReplacement,
    type GatewayReplacementDrainDependencies,
    serveGatewayReplacementDrain
} from "../src/platform/mcp-gateway-replacement.ts";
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
        const drain = serveGatewayReplacementDrain({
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
                "Command not started: the MCP gateway is being replaced by an installation. Nothing ran; resubmit it once the gateway restarts."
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
    options: { readonly clock?: number[]; readonly alive?: boolean } = {}
) {
    const signalled: number[] = [];
    const logged: string[] = [];
    let sleeps = 0;
    const write = (status: ReplacementStatus | null): void => privateWrite(file, status ? JSON.stringify(status) : "");
    write(statuses[0] ?? null);
    const dependencies: GatewayReplacementDrainDependencies = {
        signal: (pid) => {
            signalled.push(pid);
            return options.alive ?? true;
        },
        sleep: async () => {
            sleeps += 1;
            write(statuses[Math.min(sleeps, statuses.length - 1)] ?? null);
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
        assert.equal(await drainGatewayForReplacement(77, file, dependencies), "drained");
        assert.deepEqual(signalled, [77, 77, 77]);
        assert.deepEqual(logged, [
            "Waiting for 2 running MCP gateway commands to finish before replacing the gateway",
            "Waiting for 1 running MCP gateway command to finish before replacing the gateway"
        ]);
    })
);

test(
    "the installer never signals a gateway that does not advertise the drain",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        for (const advertised of [null, status("serving", 0, null, 78)]) {
            const { dependencies, signalled } = scripted([advertised], file);
            assert.equal(await drainGatewayForReplacement(77, file, dependencies), "unsupported");
            assert.deepEqual(signalled, []);
        }
    })
);

test(
    "a command that outlives its own deadline leaves the gateway running",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const { dependencies } = scripted([status("serving"), status("draining", 1, 1000)], file, { clock: [0, 500, 1000, 1000 + 30_001] });
        await assert.rejects(drainGatewayForReplacement(77, file, dependencies), /did not settle by their deadlines; the gateway was left running/u);
    })
);

test(
    "a gateway that never quiesces or exits is not stopped",
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const stuck = scripted([status("serving"), status("draining")], file, {
            clock: [0, 0, 30_001]
        });
        await assert.rejects(drainGatewayForReplacement(77, file, stuck.dependencies), /did not finish draining its commands/u);
        const gone = scripted([status("serving")], file, { alive: false });
        assert.equal(await drainGatewayForReplacement(77, file, gone.dependencies), "exited");
    })
);

test(
    "a real gateway process drains on the installer's signal",
    { timeout: 20_000 },
    withDirectory(async (directory) => {
        const file = path.join(directory, "replacement.json");
        const module = path.resolve(import.meta.dirname, "../src/platform/mcp-gateway-replacement.ts");
        const scheduler = path.resolve(import.meta.dirname, "../src/mcp/command-scheduler.ts");
        // One running command that settles 1.5s after the drain begins.
        const child = spawn(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `
        const { CommandScheduler } = await import(${JSON.stringify(scheduler)});
        const { serveGatewayReplacementDrain } = await import(${JSON.stringify(module)});
        const scheduler = new CommandScheduler();
        let settle;
        const running = scheduler.submit({
          workspace: "/workspace/a", commandId: "test",
          signal: new AbortController().signal, timeoutMs: 60000,
          authorize() {}, acquire: () => ({ noteCommand() {}, release() {} }),
          run: () => new Promise((resolve) => { settle = resolve; })
        });
        const drain = serveGatewayReplacementDrain({ file: ${JSON.stringify(file)}, scheduler });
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
            const outcome = await drainGatewayForReplacement(
                child.pid!,
                file,
                defaultGatewayReplacementDrainDependencies((line) => {
                    logged.push(line);
                })
            );
            assert.equal(outcome, "drained");
            // The command finished with its real result; nothing was cancelled.
            assert.equal(stdout, "succeeded\n");
            assert.deepEqual(logged, ["Waiting for 1 running MCP gateway command to finish before replacing the gateway"]);
        } finally {
            const exited = new Promise((resolve) => child.once("exit", resolve));
            child.kill("SIGTERM");
            await exited;
        }
        assert.equal(readReplacementStatus(file), null);
    })
);
