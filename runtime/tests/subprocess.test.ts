import assert from "node:assert/strict";
import test from "node:test";

import {
  runCommand,
  runCommandSync
} from "../src/shared/subprocess.ts";

test("a command that succeeds reports its status and output", async () => {
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write('ready')"],
    { stdio: "pipe" }
  );
  assert.equal(result.status, 0);
  assert.equal(result.error, undefined);
  assert.equal(result.stdout, "ready");
});

test("a command that exits with a status is a status, not an error", async () => {
  // The command ran and answered; its own output explains the failure, so the
  // caller is told the exit code rather than handed an exception.
  const result = await runCommand(
    process.execPath,
    ["-e", "process.exit(3)"],
    { stdio: "ignore" }
  );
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
  const result = await runCommand(
    process.execPath,
    ["-e", "setTimeout(() => {}, 30_000)"],
    { stdio: "ignore", timeoutMs: 250 }
  );
  assert.equal(result.status, null);
  assert.equal(result.error?.message, "command timed out");
});

test("the environment replaces the Runtime's own rather than extending it", async () => {
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write(process.env.AUTODEV_PROBE ?? 'absent')"],
    { stdio: "pipe", env: { AUTODEV_PROBE: "set" } }
  );
  assert.equal(result.stdout, "set");
});

test("a signal stops the command", async () => {
  const controller = new AbortController();
  const running = runCommand(
    process.execPath,
    ["-e", "setTimeout(() => {}, 30_000)"],
    { stdio: "ignore", signal: controller.signal }
  );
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
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write('should not run')"],
    { stdio: "pipe", signal: controller.signal }
  );
  assert.equal(result.status, null);
  assert.ok(result.error instanceof Error);
  assert.equal(result.stdout, "");
});

test("a command reads the text the runner gives it", async () => {
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdio: "pipe", input: "hello" }
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "hello");
});

test("the blocking form reports the same outcomes", () => {
  const ok = runCommandSync(
    process.execPath,
    ["-e", "process.stdout.write('ready')"],
    { stdio: "pipe" }
  );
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
