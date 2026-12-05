import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PRELOAD = fileURLToPath(new URL("support/isolate-autodev-state.ts", import.meta.url));

interface IsolatedState {
    readonly codexHome: string | undefined;
    readonly routerStateFile: string | undefined;
    readonly codexHomeExisted: boolean;
}

/**
Run a process that loads the isolation preload and reports the state it was
given, without any state of its own to inherit.
*/
function runIsolatedProcess(): Promise<IsolatedState> {
    const environment = { ...process.env };
    delete environment.CODEX_HOME;
    delete environment.CODEX_ROUTER_STATE_FILE;
    delete environment.AUTODEV_TEST_PRESERVE_STATE;
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            [
                "--import",
                PRELOAD,
                "--eval",
                'const { existsSync } = require("node:fs");process.stdout.write(JSON.stringify({ codexHome: process.env.CODEX_HOME, routerStateFile: process.env.CODEX_ROUTER_STATE_FILE, codexHomeExisted: existsSync(process.env.CODEX_HOME) }));'
            ],
            { env: environment, encoding: "utf8" },
            (error, stdout) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve(JSON.parse(stdout) as IsolatedState);
            }
        );
    });
}

test("the isolation preload removes the state it created when the process ends", async () => {
    const state = await runIsolatedProcess();

    // The process was given its own state, and it existed while the process ran.
    assert.match(state.codexHome ?? "", /autodev-test-codex-home-/u);
    assert.match(state.routerStateFile ?? "", /autodev-test-router-state-/u);
    assert.equal(state.codexHomeExisted, true);

    // The state belongs to the process that created it, so it is gone now.
    assert.equal(existsSync(state.codexHome ?? ""), false);
    assert.equal(existsSync(path.dirname(state.routerStateFile ?? "")), false);
});
