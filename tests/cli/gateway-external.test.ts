import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "@simulatorlife/autodev-runtime/cli";

async function capture(argv: string[]): Promise<string> {
    const output: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
        output.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    try {
        await runMain(argv);
    } finally {
        process.stdout.write = originalWrite;
    }
    return output.join("");
}

test("external workspace admission commands are generated from canonical operations", async () => {
    const operationHelp = await capture(["operations", "--help"]);
    const gatewayHelp = await capture(["gateway", "--help"]);

    assert.match(operationHelp, /list-external-workspace-admissions/u);
    assert.match(operationHelp, /admit-external-workspace/u);
    assert.match(operationHelp, /revoke-external-workspace/u);
    assert.doesNotMatch(gatewayHelp, /external workspace/u);
});
