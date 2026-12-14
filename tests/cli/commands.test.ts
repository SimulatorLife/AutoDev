import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "@simulatorlife/autodev-runtime/cli";

async function withCapturedStdout<T>(run: () => Promise<T>): Promise<{ readonly result: T; readonly output: string }> {
    const output: string[] = [];
    const originalWrite = process.stdout.write;
    const originalExitCode = process.exitCode;
    process.stdout.write = ((chunk: string | Uint8Array) => {
        output.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    try {
        return { result: await run(), output: output.join("") };
    } finally {
        process.stdout.write = originalWrite;
        process.exitCode = originalExitCode;
    }
}

test("runMain serves explicit arguments through the Incur root CLI", async () => {
    const { result, output } = await withCapturedStdout(() => runMain(["operations", "--help"]));

    assert.equal(result, 0);
    assert.match(output, /get-runtime-status/u);
    assert.match(output, /get-control-api-contract/u);
});

test("runMain reads process arguments when argv is omitted", async () => {
    const originalArgv = process.argv;
    process.argv = [...originalArgv.slice(0, 2), "--help"];
    try {
        const { result, output } = await withCapturedStdout(() => runMain());
        assert.equal(result, 0);
        assert.match(output, /operations/u);
        assert.match(output, /config/u);
    } finally {
        process.argv = originalArgv;
    }
});

test("runMain removes the package-manager argument separator before Incur parsing", async () => {
    const { result, output } = await withCapturedStdout(() => runMain(["--", "--help"]));

    assert.equal(result, 0);
    assert.match(output, /autodev/u);
    assert.match(output, /operations/u);
});
