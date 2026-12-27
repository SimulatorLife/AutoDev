import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isProcessAlive, runCheckedCommand, runCheckedCommandSync, runCommand, runCommandSync, startCommand } from "../src/subprocess.ts";

test("a command that succeeds reports its status and output", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('ready')"], { stdio: "pipe" });
    assert.equal(result.status, 0);
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, "ready");
});

test("a command that exits with a status is a status, not an error", async () => {
    // The command ran and answered; its own output explains the failure, so the
    // caller is told the exit code rather than handed an exception.
    const result = await runCommand(process.execPath, ["-e", "process.exit(3)"], {
        stdio: "ignore"
    });
    assert.equal(result.status, 3);
    assert.equal(result.error, undefined);
});

test("a command that cannot be started is an error without a status", async () => {
    const result = await runCommand("autodev-not-a-real-binary", [], {
        stdio: "ignore"
    });
    assert.equal(result.status, null);
    assert.ok(result.error instanceof Error);
});

test("a command that outlives its timeout is killed and reported", async () => {
    const result = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore", timeoutMs: 250 });
    assert.equal(result.status, null);
    assert.equal(result.failure, "timeout");
    assert.equal(result.error?.message, "command timed out");
});

test("the environment replaces the caller's own rather than extending it", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write(process.env.AUTODEV_PROBE ?? 'absent')"], {
        stdio: "pipe",
        env: { AUTODEV_PROBE: "set" }
    });
    assert.equal(result.stdout, "set");
});

test("a command terminated by a signal reports the signal without a status", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], { stdio: "ignore" });
    assert.equal(result.status, null);
    assert.equal(result.failure, "signal");
    assert.equal(result.signal, "SIGTERM");
});

test("a signal stops the command", async () => {
    const controller = new AbortController();
    const running = runCommand(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore", signal: controller.signal });
    // The command has to be running before the signal can stop it.
    setTimeout(() => controller.abort(), 200);
    const result = await running;
    assert.equal(result.status, null);
    assert.ok(result.error instanceof Error);
    // A cancelled command is reported as cancelled, not as a command that
    // happened to end: the cancellation is the reason there is no status.
    assert.equal(result.failure, "cancelled");
    assert.equal(result.error?.message, "command was cancelled");
});

test("a running command can be signalled and awaited through the shared runner", async () => {
    const subprocess = startCommand(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
    let signalSent: boolean | undefined;
    setTimeout(() => {
        signalSent = subprocess.kill("SIGTERM");
    }, 200);

    const result = await subprocess.wait();
    assert.equal(signalSent, true);
    assert.equal(result.status, null);
    assert.equal(result.failure, "signal");
    assert.equal(result.signal, "SIGTERM");
});

test("a command that was cancelled before it started never runs", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('should not run')"], { stdio: "pipe", signal: controller.signal });
    assert.equal(result.status, null);
    assert.ok(result.error instanceof Error);
    assert.equal(result.stdout, "");
});

test("a command reads the text the runner gives it", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe", input: "hello" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "hello");
});

test("the runner preserves a command's final newline when asked", async () => {
    const script = String.raw`process.stdout.write('ready\n')`;
    const options = { stdio: "pipe" as const, stripFinalNewline: false };

    const asynchronous = await runCommand(process.execPath, ["-e", script], options);
    assert.equal(asynchronous.stdout, "ready\n");

    const blocking = runCommandSync(process.execPath, ["-e", script], options);
    assert.equal(blocking.stdout, "ready\n");
});

test("the blocking form reports the same outcomes", () => {
    const ok = runCommandSync(process.execPath, ["-e", "process.stdout.write('ready')"], { stdio: "pipe" });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, "ready");

    const failed = runCommandSync(process.execPath, ["-e", "process.exit(4)"], {
        stdio: "ignore"
    });
    assert.equal(failed.status, 4);
    assert.equal(failed.error, undefined);

    const missing = runCommandSync("autodev-not-a-real-binary", [], {
        stdio: "ignore"
    });
    assert.equal(missing.status, null);
    assert.ok(missing.error instanceof Error);
});

test("the blocking runner can send stderr to an owned native descriptor without capturing or limiting it", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-subprocess-fd-"));
    const file = path.join(directory, "stderr");
    let descriptor = openSync(file, "wx", 0o600);
    const descriptors = [descriptor];
    try {
        // Execa's public type enumerates 1–9; prove its native runtime handles
        // the higher descriptor allocated by real installers.
        while (descriptor <= 9) {
            descriptor = openSync(file, "a");
            descriptors.push(descriptor);
        }
        const result = runCommandSync(
            process.execPath,
            ["-e", "process.stdout.write('ready'); process.stderr.write('diagnostic'); process.exitCode = 7;"],
            { stdio: ["ignore", "pipe", descriptor] }
        );
        assert.equal(result.status, 7);
        assert.equal(result.stdout, "ready");
        assert.equal(result.stderr, "");
        assert.equal(readFileSync(file, "utf8"), "diagnostic");
    } finally {
        for (const value of descriptors) closeSync(value);
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the blocking form writes its input and closes the stream", () => {
    const result = runCommandSync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe", input: "hello" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "hello");
});

test("a command that has to succeed returns its output", () => {
    // The default keeps Execa's existing behavior: remove one final newline.
    assert.equal(runCheckedCommandSync(process.execPath, ["-e", String.raw`process.stdout.write('ready\n')`]), "ready");
});

test("a command can preserve its final newline", async () => {
    const result = await runCommand(process.execPath, ["-e", String.raw`process.stdout.write('ready\n')`], {
        stdio: "pipe",
        stripFinalNewline: false
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "ready\n");
});

test("a failing command's own report reaches the caller instead of being discarded", () => {
    // `tunnel-client doctor` writes its check report to stdout and a git
    // failure writes its reason to stderr; either has to survive the throw,
    // or the operator is left with a stage name and no reason.
    const script = [
        String.raw`process.stdout.write('CHECK mcp_target FAIL main channel is required\n');`,
        String.raw`process.stderr.write('fatal: not a git repository\n');`,
        "process.exit(2);"
    ].join(" ");
    assert.throws(
        () => runCheckedCommandSync(process.execPath, ["-e", script]),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /^Command failed \(exit 2\): /u);
            assert.match(error.message, /fatal: not a git repository/u);
            assert.match(error.message, /main channel is required/u);
            return true;
        }
    );
});

test("a command that has to succeed but never starts says why", () => {
    assert.throws(
        () => runCheckedCommandSync("autodev-not-a-real-binary", []),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /^Command failed \(spawn(?:Sync)? autodev-not-a-real-binary ENOENT\)/u);
            return true;
        }
    );
});

test("a command that cannot be started keeps the spawn error and its code", async () => {
    // Callers classify a missing binary or an exhausted descriptor table by
    // the spawn error's code, so the runner hands back the error itself.
    const result = await runCommand("autodev-not-a-real-binary", [], { stdio: "ignore" });
    assert.equal(result.failure, "start");
    assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
});

test("stdout and stderr can be captured together in their observed order", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('first'); setTimeout(() => process.stderr.write('second'), 10)"], {
        stdio: "pipe",
        all: true,
        encoding: "buffer"
    });
    assert.equal(result.status, 0);
    assert.equal(result.all, "firstsecond");
});

test("the combined output limit bounds stdout and stderr together", async () => {
    const result = await runCommand(
        process.execPath,
        ["-e", "process.stdout.write('x'.repeat(3000)); process.stderr.write('y'.repeat(3_000)); setTimeout(() => {}, 30_000)"],
        { stdio: "pipe", all: true, encoding: "buffer", maxOutput: { all: 4096 }, timeoutMs: 10_000 }
    );
    assert.equal(result.status, null);
    assert.equal(result.failure, "output_limit");
    assert.ok(Buffer.byteLength(result.all ?? "") <= 4096);
    assert.ok(Buffer.byteLength(result.stdout) <= 4096);
    assert.ok(Buffer.byteLength(result.stderr) <= 4096);
});

test("a command that writes past its output limit is killed and reported, not buffered", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(64 * 1024)); setTimeout(() => {}, 30_000)"], {
        stdio: "pipe",
        maxOutput: 1024,
        timeoutMs: 10_000
    });
    assert.equal(result.status, null);
    assert.equal(result.failure, "output_limit");
    assert.ok(result.stdout.length <= 1024);
});

test("buffer output limits count bytes and return decoded UTF-8 text", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('é'.repeat(800))"], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "buffer",
        maxOutput: { stdout: 1023 }
    });
    assert.equal(result.status, null);
    assert.equal(result.failure, "output_limit");
    assert.ok(result.stdout.length > 0);
    assert.ok(Buffer.byteLength(result.stdout) <= 1023, `captured ${Buffer.byteLength(result.stdout)} UTF-8 bytes`);
    assert.match(result.stdout, /^é*$/u);
});

test("a command that ignores SIGTERM is still stopped by its kill signal", async () => {
    const started = Date.now();
    const result = await runCommand(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30_000)"], {
        stdio: "ignore",
        timeoutMs: 250,
        killSignal: "SIGKILL"
    });
    assert.equal(result.failure, "timeout");
    // SIGKILL cannot be ignored, so the timeout ends the command at once
    // rather than after the default five-second grace period.
    assert.ok(Date.now() - started < 4000);
});

test("a cancelled command that ignores SIGTERM is killed after its grace period", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = runCommand(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30_000)"], {
        stdio: "ignore",
        signal: controller.signal,
        killGraceMs: 200
    });
    setTimeout(() => controller.abort(), 200);
    const result = await running;
    assert.equal(result.failure, "cancelled");
    assert.ok(Date.now() - started < 4000);
});

test("the awaited form of a command that has to succeed rejects with the child's reason", async () => {
    assert.equal(await runCheckedCommand(process.execPath, ["-e", "process.stdout.write('ready')"]), "ready");
    await assert.rejects(
        runCheckedCommand(process.execPath, ["-e", "process.stderr.write('ps: illegal option'); process.exit(1)"]),
        /^Error: Command failed \(exit 1\): [\s\S]*ps: illegal option/u
    );
});

test("isProcessAlive checks valid positive PIDs and treats EPERM as alive", () => {
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(0), false);
    assert.equal(isProcessAlive(-1), false);
    assert.equal(isProcessAlive(NaN), false);
    assert.equal(isProcessAlive(1.5), false);

    const originalKill = process.kill;
    let signaledPid: number | undefined;
    process.kill = ((pid: number) => {
        signaledPid = pid;
        throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    }) as typeof process.kill;
    try {
        assert.equal(isProcessAlive(0), false);
        assert.equal(signaledPid, undefined);
        assert.equal(isProcessAlive(999_999), true);
        assert.equal(signaledPid, 999_999);

        process.kill = (() => {
            throw Object.assign(new Error("No such process"), { code: "ESRCH" });
        }) as typeof process.kill;
        assert.equal(isProcessAlive(999_999), false);
    } finally {
        process.kill = originalKill;
    }
});
