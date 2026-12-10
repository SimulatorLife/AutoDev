import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "@simulatorlife/autodev-runtime/cli";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";

async function captureCli(argv: string[]): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    const previousExitCode = process.exitCode;
    const capture = (chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
    };
    process.stdout.write = capture as typeof process.stdout.write;
    process.stderr.write = capture as typeof process.stderr.write;
    try {
        await runMain(argv);
        return { output: chunks.join(""), status: process.exitCode ?? 0 };
    } finally {
        process.stdout.write = originalStdoutWrite;
        process.stderr.write = originalStderrWrite;
        process.exitCode = previousExitCode;
    }
}

test("Incur CLI help lists the same operations exposed through its generated API", async () => {
    const definitions = createAutoDevelopmentCli();
    const response = await definitions.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(response.status, 200);
    const specification = await response.json() as { readonly paths?: Record<string, unknown> };
    const operationNames = Object.keys(specification.paths ?? {})
        .map((route) => route.split("/").filter(Boolean).at(-1) ?? "");

    const help = await captureCli(["operations", "--help"]);
    for (const operation of operationNames) {
        assert.ok(help.output.includes(operation), `Incur CLI help omits ${operation}`);
    }

    const recentHelp = await captureCli(["operations", "list_recent_sessions", "--help"]);
    assert.match(recentHelp.output, /--limit/u);

    const invalid = await captureCli(["operations", "list_recent_sessions", "--limit", "0"]);
    assert.notEqual(invalid.status, 0, "the CLI rejects the same invalid limit as HTTP and MCP");
});
