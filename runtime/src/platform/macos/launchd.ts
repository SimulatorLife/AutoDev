import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS } from "../../shared/router-ingress-client.ts";

export interface CommandResult {
    stdout: string;
    stderr: string;
    status: number | null;
}
export type CommandRunner = (command: string, arguments_: string[]) => CommandResult;

const LAUNCHD_ROOT_PATTERN = /^\S.* = \{\s*$/u;
const LAUNCHD_PID_PATTERN = /^\d+$/u;

/**
Read fields of the job itself, never a nested Mach service or endpoint.
Real launchctl uses one tab for the job fields; flat and four-space
representations remain valid. Nested blocks never contribute job fields.
*/
function launchdFieldValues(printOutput: string, name: string): string[] {
    const lines = printOutput.split("\n");
    const first = lines.find((line) => line.trim().length > 0) ?? "";
    const rootDepth = LAUNCHD_ROOT_PATTERN.test(first) ? 1 : 0;
    let depth = 0;
    let isRootClosed = false;
    const values: string[] = [];
    for (const line of lines) {
        const field = line.trimStart();
        if (isRootClosed && field.length > 0) return [];
        const indentation = line.slice(0, line.length - field.length);
        const separator = field.indexOf("=");
        if (depth === rootDepth && ["", "\t", " ".repeat(4)].includes(indentation) && separator > 0 && field.slice(0, separator).trimEnd() === name)
            values.push(field.slice(separator + 1).trim());
        if (field.trimEnd().endsWith(" = {")) depth++;
        else if (field.trimEnd() === "}") {
            depth--;
            if (rootDepth === 1 && depth === 0) isRootClosed = true;
        }
        if (depth < 0) return [];
    }
    return depth === 0 ? values : [];
}

/**
The safe, unambiguous PID launchctl reports for the job itself.
Null means absent or unverified, not necessarily a stopped service.
*/
export function launchdJobPid(printOutput: string): number | null {
    const values = launchdFieldValues(printOutput, "pid");
    const value = values[0];
    if (value === undefined || values.length !== 1 || !LAUNCHD_PID_PATTERN.test(value)) return null;
    const pid = Number(value);
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

function isLaunchdJobProvablyStopped(printOutput: string): boolean {
    const states = launchdFieldValues(printOutput, "state");
    const active = launchdFieldValues(printOutput, "active count");
    return (
        states.length === 1 &&
        states[0] === "not running" &&
        active.length === 1 &&
        active[0] === "0" &&
        launchdFieldValues(printOutput, "pid").length === 0
    );
}

/**
Resolve a loaded service's drain target, or explicitly prove it stopped.
Missing or ambiguous launchd evidence must never turn into an undrained stop.
*/
export function launchdReplacementPid(printOutput: string, label: string): number | null {
    const pid = launchdJobPid(printOutput);
    const states = launchdFieldValues(printOutput, "state");
    if (pid !== null && states.length <= 1 && !states.includes("not running")) return pid;
    if (isLaunchdJobProvablyStopped(printOutput)) return null;
    throw new Error(`The loaded job ${label} has a PID or running state that is unverified; verify settlement before replacement.`);
}

/**
What a loaded job came from when that is not `home`, or null when this home may
unload it. A label is global to the user, but an installation owns only the jobs
of its own home. A process outlives the launch agent it started from, so a
deleted or unreadable origin leaves only a job that is not running unowned.
*/
function foreignJobOrigin(printOutput: string, home: string): string | null {
    const isPossiblyRunning = !isLaunchdJobProvablyStopped(printOutput);
    const paths = launchdFieldValues(printOutput, "path");
    const plist = paths[0];
    if (!plist || paths.length !== 1 || !path.isAbsolute(plist) || !plist.endsWith(".plist"))
        return isPossiblyRunning || paths.length > 0 ? "an unreadable launch agent" : null;
    const resolved = (directory: string): string => (existsSync(directory) ? realpathSync(directory) : directory);
    if (resolved(path.dirname(plist)) === resolved(path.join(home, "Library", "LaunchAgents"))) return null;
    return isPossiblyRunning || existsSync(plist) ? plist : null;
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
    The home whose jobs this client may unload or disable. Without it, no job is refused.
    */
    home?: string;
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
    private readonly home: string | undefined;
    private readonly unloadAttempts: number;
    private readonly unloadDelayMs: number;
    private readonly sleep: (ms: number) => void;

    constructor({
        runner = defaultRunner,
        uid = typeof process.getuid === "function" ? process.getuid() : 0,
        home,
        unloadAttempts = UNLOAD_ATTEMPTS_DEFAULT,
        unloadDelayMs = UNLOAD_DELAY_MS_DEFAULT,
        sleep = sleepSync
    }: LaunchdClientOptions = {}) {
        this.runner = runner;
        this.domain = `gui/${uid}`;
        this.home = home;
        this.unloadAttempts = unloadAttempts;
        this.unloadDelayMs = unloadDelayMs;
        this.sleep = sleep;
    }

    private run(arguments_: string[]): CommandResult {
        const result = this.runner("launchctl", arguments_);
        if (result.status !== 0) throw new LaunchdError(`launchctl ${arguments_.join(" ")} failed: ${result.stderr || result.stdout}`, result);
        return result;
    }

    private assertOwned(label: string, printOutput: string): void {
        const foreign = this.home === undefined ? null : foreignJobOrigin(printOutput, this.home);
        if (foreign) throw new LaunchdError(`${label} belongs to another installation (${foreign}); it was left running`);
    }

    bootstrap(plist: string): void {
        this.run(["bootstrap", this.domain, plist]);
    }
    enable(label: string): void {
        this.run(["enable", `${this.domain}/${label}`]);
    }
    disable(label: string): void {
        if (this.home !== undefined) this.assertOwned(label, this.runner("launchctl", ["print", `${this.domain}/${label}`]).stdout);
        this.run(["disable", `${this.domain}/${label}`]);
    }
    /**
  Unload a job (a no-op when it is not loaded) and block until launchd has
  torn it down. `launchctl bootout` is asynchronous, and bootstrapping the
  same label while it is still loaded fails with `Bootstrap failed: 5:
  Input/output error`, so a job that outlives the wait is an error.
  A replacement passes the PID it drained (null for verified stopped/absent)
  so this final observation cannot silently authorize a different process.
  */
    bootout(label: string, expectedPid?: number | null): void {
        const loaded = this.runner("launchctl", ["print", `${this.domain}/${label}`]);
        if (loaded.status !== 0) {
            if (expectedPid === undefined || (expectedPid === null && loaded.status === 113 && loaded.stderr.includes("Could not find service")))
                return;
            throw new LaunchdError(`${label} owner is unverified before replacement; the job was left untouched`, loaded);
        }
        this.assertOwned(label, loaded.stdout);
        if (expectedPid !== undefined && launchdReplacementPid(loaded.stdout, label) !== expectedPid)
            throw new LaunchdError(`${label} owner changed before replacement; the job was left untouched`, loaded);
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

/**
A service's launch agent as it was before an attempt to replace it.
*/
export interface LaunchAgentSnapshot {
    readonly label: string;
    readonly plistFile: string;
    /**
  Null when the service was not installed.
  */
    readonly plist: { readonly content: string; readonly mode: number } | null;
    readonly wasRunning: boolean;
}

export function captureLaunchAgent(launchd: Pick<LaunchdClient, "isLoaded">, label: string, plistFile: string): LaunchAgentSnapshot {
    return {
        label,
        plistFile,
        plist: existsSync(plistFile) ? { content: readFileSync(plistFile, "utf8"), mode: statSync(plistFile).mode & 0o777 } : null,
        wasRunning: launchd.isLoaded(label)
    };
}

/**
Put a service back as it was captured: started only if it was running, and
removed if it was not installed. `restoreState` puts back what the service
reads, after the replacement stops and before the previous one starts.
*/
export function restoreLaunchAgent(
    launchd: Pick<LaunchdClient, "bootout" | "disable" | "enable" | "bootstrap">,
    { label, plistFile, plist, wasRunning }: LaunchAgentSnapshot,
    restoreState?: () => void
): void {
    launchd.bootout(label);
    if (plist) atomicWriteSync(plistFile, plist.content, { mode: plist.mode });
    else rmSync(plistFile, { force: true });
    restoreState?.();
    if (plist && wasRunning) {
        launchd.enable(label);
        launchd.bootstrap(plistFile);
    } else launchd.disable(label);
}

/**
The reason a stage failed, as short as the operator can act on.
*/
export function failureDetail(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "unknown error");
    const trimmed = message.trim();
    return trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}...` : trimmed || "unknown error";
}

/**
A setup that failed and whose previous service could not be put back either.
Both reasons are needed to recover, so neither replaces the other.
*/
export function unrestoredServiceError(setup: string, setupError: unknown, rollbackError: unknown, retained?: string): AggregateError {
    return new AggregateError(
        [setupError, rollbackError],
        `${setup}: ${failureDetail(setupError)}; the previous service could not be restored: ${failureDetail(rollbackError)}${retained ? `; ${retained}` : ""}`,
        { cause: setupError }
    );
}
