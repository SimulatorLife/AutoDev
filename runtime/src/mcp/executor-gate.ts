/**
The executor launch gate: the first process of every command and executor.

It waits on a private descriptor for one launch record and then becomes that
program. One gate starts per command, so what this module imports is a cost
every command pays; it imports Node and the entry-point check, nothing else.
*/
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isEntryPoint } from "../shared/entry-point.ts";

const EXECUTOR_GATE_MAX_BYTES = 1024 * 1024;

export interface ObservedExecutorLaunch {
    readonly program: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
}

/**
The only process allowed before root observation is this trusted Node entry
point. Its environment contains no provider or workspace-controlled loader
options. The original executable, argv and env are sent over its private
descriptor only after the independent supervisor establishes ownership.
*/
export function observedExecutorGate() {
    return {
        program: process.execPath,
        args: [fileURLToPath(import.meta.url)],
        env: {}
    };
}

function setBlockingOutput(stream: NodeJS.WriteStream, fd: number): void {
    type BlockingWriteStream = NodeJS.WriteStream & {
        readonly _handle?: { setBlocking(isBlocking: boolean): void };
    };
    const handle = (stream as BlockingWriteStream)._handle;
    if (typeof handle?.setBlocking === "function") {
        handle.setBlocking(true);
        return;
    }
    // Redirected files and /dev/null use synchronous file streams, without
    // a libuv pipe handle. Only unsupported output descriptors fail closed.
    const stat = fstatSync(fd);
    if (!stat.isFile() && !stat.isCharacterDevice()) throw new TypeError("Executor output pipe is unavailable.");
}

/**
Let the services outrank the work they start. A test suite uses every core it
finds; at equal priority it starves the Router and gateway that supervise it.
An idle machine still gives the work everything, and the program and all its
children inherit the setting.
*/
function yieldToServices(): void {
    os.setPriority(Math.max(os.getPriority(), os.constants.priority.PRIORITY_BELOW_NORMAL));
}

/**
The trusted gate has no shell, no alternate execution policy, and no child
processes. EOF without one complete launch record cannot execute anything.
POSIX execve preserves the observed root PID and process group.
*/
async function runExecutorGate(): Promise<void> {
    const channel = new Socket({ fd: 3, readable: true, writable: false });
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
        for await (const chunk of channel) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > EXECUTOR_GATE_MAX_BYTES) throw new Error("Oversized launch record.");
            chunks.push(buffer);
        }
        if (bytes === 0) return;
        const launch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ObservedExecutorLaunch;
        if (
            !path.isAbsolute(launch.program) ||
            !Array.isArray(launch.args) ||
            launch.args.some((value) => typeof value !== "string") ||
            !launch.env ||
            typeof launch.env !== "object" ||
            Array.isArray(launch.env) ||
            Object.values(launch.env).some((value) => typeof value !== "string") ||
            typeof process.execve !== "function"
        )
            throw new Error("Invalid executor launch record.");
        channel.destroy();
        // A fast writer can fill a nonblocking inherited pipe before the
        // supervisor drains its first chunk. Keep backpressure in the child;
        // the supervisor remains responsible for the bounded output limit.
        setBlockingOutput(process.stdout, 1);
        setBlockingOutput(process.stderr, 2);
        yieldToServices();
        process.execve(launch.program, [launch.program, ...launch.args], launch.env);
    } finally {
        channel.destroy();
    }
}

export function encodeExecutorLaunch(launch: ObservedExecutorLaunch): string {
    if (typeof process.execve !== "function" || !path.isAbsolute(launch.program))
        throw new Error("Observed executor launch requires an absolute POSIX executable.");
    const payload = JSON.stringify(launch);
    if (Buffer.byteLength(payload, "utf8") > EXECUTOR_GATE_MAX_BYTES) throw new Error("Executor launch record exceeds the private gate limit.");
    return payload;
}

const runExecutorGateEntry = async (): Promise<void> => {
    // Fixed diagnostics only: the original launch may contain credentials.
    try {
        await runExecutorGate();
    } catch {
        process.exitCode = 126;
    }
};

if (isEntryPoint(import.meta.url)) {
    await runExecutorGateEntry();
}
