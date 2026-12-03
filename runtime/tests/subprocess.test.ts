import assert from "node:assert/strict";
import test from "node:test";

import { runCheckedCommandSync, runCommand, runCommandSync } from "../src/shared/subprocess.ts";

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
    assert.equal(result.error?.message, "command timed out");
});

test("the environment replaces the Runtime's own rather than extending it", async () => {
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write(process.env.AUTODEV_PROBE ?? 'absent')"], {
        stdio: "pipe",
        env: { AUTODEV_PROBE: "set" }
    });
    assert.equal(result.stdout, "set");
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
    assert.equal(result.error?.message, "command was cancelled");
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

test("the blocking form writes its input and closes the stream", () => {
    const result = runCommandSync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe", input: "hello" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "hello");
});

test("a command that has to succeed returns its output", () => {
    // execa strips the one final newline; callers that need the bare value trim
    // anyway, and nothing depends on it.
    assert.equal(runCheckedCommandSync(process.execPath, ["-e", String.raw`process.stdout.write('ready\n')`]), "ready");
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
