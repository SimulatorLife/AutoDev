import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS } from "../../shared/router-ingress-client.ts";

export interface CommandResult {
    stdout: string;
    stderr: string;
    status: number | null;
}
export type CommandRunner = (command: string, arguments_: string[]) => CommandResult;

const LAUNCHD_PID_LINE_PATTERN = /^\s*pid\s*=\s*(\d+)\s*$/u;

/**
The PID `launchctl print` reports for a running job, or null when the job
is loaded but not running.
*/
export function launchdJobPid(printOutput: string): number | null {
    for (const line of printOutput.split("\n")) {
        const match = LAUNCHD_PID_LINE_PATTERN.exec(line);
        if (match?.[1] !== undefined) return Number(match[1]);
    }
    return null;
}

export class LaunchdError extends Error {
    readonly result: CommandResult | undefined;
    constructor(message: string, result?: CommandResult) {
        super(message);
        this.result = result;
    }
}

const defaultRunner: CommandRunner = (command, arguments_) => {
    const result = runCommandSync(command, arguments_, {
        stdio: ["ignore", "pipe", "pipe"]
    });
    return {
        stdout: result.stdout,
        stderr: result.stderr,
        status: result.status ?? 1
    };
};

export interface LaunchdClientOptions {
    runner?: CommandRunner;
    uid?: number;
    /**
  Bounded wait for `bootout` to finish unloading before the caller re-bootstraps.
  */
    unloadAttempts?: number;
    unloadDelayMs?: number;
    sleep?: (ms: number) => void;
}

// Cover the longest managed ExitTimeOut plus a short unload margin.
const UNLOAD_DELAY_MS_DEFAULT = 100;
const UNLOAD_ATTEMPTS_DEFAULT = Math.ceil(((ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS + 5) * 1000) / UNLOAD_DELAY_MS_DEFAULT);

/**
`launchctl bootout` returns before launchd finishes tearing the job down.
*/
function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class LaunchdClient {
    private readonly runner: CommandRunner;
    private readonly domain: string;
    private readonly unloadAttempts: number;
    private readonly unloadDelayMs: number;
    private readonly sleep: (ms: number) => void;

    constructor({
        runner = defaultRunner,
        uid = typeof process.getuid === "function" ? process.getuid() : 0,
        unloadAttempts = UNLOAD_ATTEMPTS_DEFAULT,
        unloadDelayMs = UNLOAD_DELAY_MS_DEFAULT,
        sleep = sleepSync
    }: LaunchdClientOptions = {}) {
        this.runner = runner;
        this.domain = `gui/${uid}`;
        this.unloadAttempts = unloadAttempts;
        this.unloadDelayMs = unloadDelayMs;
        this.sleep = sleep;
    }

    private run(arguments_: string[]): CommandResult {
        const result = this.runner("launchctl", arguments_);
        if (result.status !== 0) throw new LaunchdError(`launchctl ${arguments_.join(" ")} failed: ${result.stderr || result.stdout}`, result);
        return result;
    }

    bootstrap(plist: string): void {
        this.run(["bootstrap", this.domain, plist]);
    }
    enable(label: string): void {
        this.run(["enable", `${this.domain}/${label}`]);
    }
    disable(label: string): void {
        this.run(["disable", `${this.domain}/${label}`]);
    }
    /**
  Unload a job (a no-op when it is not loaded) and block until launchd has
  torn it down. `launchctl bootout` is asynchronous, and bootstrapping the
  same label while it is still loaded fails with `Bootstrap failed: 5:
  Input/output error`, so a job that outlives the wait is an error.
  */
    bootout(label: string): void {
        if (!this.isLoaded(label)) return;
        this.run(["bootout", `${this.domain}/${label}`]);
        if (!this.waitUntilUnloaded(label))
            throw new LaunchdError(`${this.domain}/${label} was still loaded ${this.unloadAttempts * this.unloadDelayMs}ms after bootout`);
    }

    /**
  True once the label is gone; false when it is still loaded after the bounded wait.
  */
    waitUntilUnloaded(label: string): boolean {
        for (let attempt = 0; attempt < this.unloadAttempts; attempt += 1) {
            if (!this.isLoaded(label)) return true;
            this.sleep(this.unloadDelayMs);
        }
        return !this.isLoaded(label);
    }
    start(label: string): void {
        this.run(["kickstart", `${this.domain}/${label}`]);
    }
    kickstart(label: string): void {
        this.run(["kickstart", "-k", `${this.domain}/${label}`]);
    }
    print(label: string): string {
        return this.run(["print", `${this.domain}/${label}`]).stdout;
    }
    isLoaded(label: string): boolean {
        return this.runner("launchctl", ["print", `${this.domain}/${label}`]).status === 0;
    }
}
