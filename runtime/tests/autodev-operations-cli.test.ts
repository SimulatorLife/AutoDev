import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "../src/cli/autodev.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";

async function captureCli(argv: string[]): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    await createAutoDevelopmentCli().serve(argv, {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { output: chunks.join(""), status };
}

test("the top-level CLI no longer dispatches the duplicate diagnostics command", () => {
    assert.throws(() => runMain(["diagnostics", "session-123"]), /unsupported command: diagnostics/u);
});

test("Incur CLI help lists the same operations exposed through its generated API", async () => {
    const definitions = createAutoDevelopmentCli();
    const response = await definitions.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(response.status, 200);
    const specification = (await response.json()) as { readonly paths?: Record<string, unknown> };
    const operationNames = Object.keys(specification.paths ?? {}).map((route) => route.split("/").filter(Boolean).at(-1) ?? "");

    const help = await captureCli([]);
    for (const operation of operationNames) {
        assert.ok(help.output.includes(operation), `Incur CLI help omits ${operation}`);
    }

    const recentHelp = await captureCli(["list-recent-sessions", "--help"]);
    assert.match(recentHelp.output, /--limit/u);

    const invalid = await captureCli(["list-recent-sessions", "--limit", "0"]);
    assert.notEqual(invalid.status, 0, "the CLI rejects the same invalid limit as HTTP and MCP");
});
