import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
    chmodSync,
    existsSync,
    globSync,
    lstatSync,
    mkdirSync,
    mkdtempDisposableSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PRELOAD = fileURLToPath(new URL("support/isolate-autodev-state.ts", import.meta.url));

interface IsolatedState {
    readonly codexHome: string | undefined;
    readonly autodevHome: string | undefined;
    readonly routerStateFile: string | undefined;
    readonly codexHomeExisted: boolean;
    readonly autodevHomeExisted: boolean;
    readonly sessionId: string | undefined;
    readonly agentRole: string | undefined;
}

/**
Run a process with the isolation preload and report selected resulting state.
*/
function runIsolatedProcess(overrides: NodeJS.ProcessEnv = {}): Promise<IsolatedState> {
    const environment = { ...process.env, ...overrides };
    delete environment.CODEX_HOME;
    delete environment.AUTODEV_HOME;
    delete environment.CODEX_ROUTER_STATE_FILE;
    delete environment.AUTODEV_TEST_PRESERVE_STATE;
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            [
                "--import",
                PRELOAD,
                "--eval",
                'const { existsSync } = require("node:fs");process.stdout.write(JSON.stringify({ codexHome: process.env.CODEX_HOME, autodevHome: process.env.AUTODEV_HOME, routerStateFile: process.env.CODEX_ROUTER_STATE_FILE, codexHomeExisted: existsSync(process.env.CODEX_HOME), autodevHomeExisted: existsSync(process.env.AUTODEV_HOME), sessionId: process.env.AUTODEV_SESSION_ID, agentRole: process.env.AUTODEV_AGENT_ROLE }));'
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
    assert.match(state.autodevHome ?? "", /autodev-test-autodev-home-/u);
    assert.match(state.routerStateFile ?? "", /autodev-test-router-state-/u);
    assert.equal(state.codexHomeExisted, true);
    assert.equal(state.autodevHomeExisted, true);

    // The state belongs to the process that created it, so it is gone now.
    assert.equal(existsSync(state.codexHome ?? ""), false);
    assert.equal(existsSync(state.autodevHome ?? ""), false);
    assert.equal(existsSync(path.dirname(state.routerStateFile ?? "")), false);
});

test("the isolation preload strips inherited AutoDev session identity", async () => {
    const state = await runIsolatedProcess({
        AUTODEV_SESSION_ID: "ambient-session-fixture",
        AUTODEV_AGENT_ROLE: "explorer"
    });

    assert.equal(state.sessionId, undefined);
    assert.equal(state.agentRole, undefined);
});

test("the isolation preload removes read-only generation directories without modifying symlink targets", async () => {
    const targetPrefix = path.join(tmpdir(), "autodev-isolate-target-");
    const externalDirectory = realpathSync(mkdtempSync(targetPrefix));
    chmodSync(externalDirectory, 0o555);
    const environment = { ...process.env };
    delete environment.CODEX_HOME;
    delete environment.AUTODEV_HOME;
    delete environment.CODEX_ROUTER_STATE_FILE;
    delete environment.AUTODEV_TEST_PRESERVE_STATE;
    try {
        const createdHome = await new Promise<string>((resolve, reject) => {
            execFile(
                process.execPath,
                [
                    "--import",
                    PRELOAD,
                    "--eval",
                    [
                        'const { chmodSync, mkdirSync, symlinkSync, writeFileSync } = require("node:fs");',
                        'const path = require("node:path");',
                        "const codexHome = process.env.CODEX_HOME;",
                        'const gen = path.join(codexHome, ".src-0123456789abcdef");',
                        'const nested = path.join(gen, "nested");',
                        "mkdirSync(nested, { recursive: true });",
                        'const file = path.join(nested, "mod.ts");',
                        String.raw`writeFileSync(file, "export {};\n");`,
                        "chmodSync(file, 0o444);",
                        'symlinkSync(process.env.EXTERNAL_TARGET, path.join(gen, "node_modules"));',
                        "chmodSync(nested, 0o555);",
                        "chmodSync(gen, 0o555);",
                        "process.stdout.write(codexHome);"
                    ].join(" ")
                ],
                { env: { ...environment, EXTERNAL_TARGET: externalDirectory }, encoding: "utf8" },
                (error, stdout) => {
                    if (error) reject(error);
                    else resolve(stdout);
                }
            );
        });
        assert.equal(existsSync(createdHome), false);
        assert.equal(lstatSync(externalDirectory).mode & 0o777, 0o555);
    } finally {
        chmodSync(externalDirectory, 0o755);
        rmSync(externalDirectory, { recursive: true, force: true });
    }
});

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const readSource = (file: string): string => readFileSync(path.join(repositoryRoot, file), "utf8");
const STARTS_ROUTER_AUTHORITY = /new (?:RouterIngress|SharedRouterStateServer)\(|startRouterIngressProcess\(/u;

test("a test file that starts a Router authority isolates itself, however it is run", async () => {
    const files = globSync("{runtime/tests,tests}/**/*.test.ts", { cwd: repositoryRoot, exclude: ["**/node_modules/**"] });
    const starting = files.filter((file) => STARTS_ROUTER_AUTHORITY.test(readSource(file)));
    assert.ok(starting.length > 0);
    for (const file of starting) {
        const [firstImport = ""] = /^import .*$/mu.exec(readSource(file)) ?? [];
        assert.match(firstImport, /support\/isolate-autodev-state\.ts"/u, `${file} must import the isolation module before anything else`);
    }

    // The operator's own state, held by a live owner, while a file runs without the preload.
    const temporaryRoot = realpathSync(tmpdir());
    using home = mkdtempDisposableSync(path.join(temporaryRoot, "ad-live-"));
    const recovery = path.join(home.path, ".codex", "codex-router-state.json.specialized-turns");
    mkdirSync(recovery, { recursive: true, mode: 0o700 });
    const evidence = path.join(recovery, "owner-evidence");
    writeFileSync(evidence, String(process.pid));
    const listed = readdirSync(home.path, { recursive: true });
    const environment: NodeJS.ProcessEnv = { ...process.env, HOME: home.path };
    for (const name of ["CODEX_HOME", "AUTODEV_HOME", "CODEX_ROUTER_STATE_FILE", "NODE_TEST_CONTEXT", "NODE_OPTIONS"]) delete environment[name];
    const output = await new Promise<string>((resolve, reject) => {
        execFile(
            process.execPath,
            ["--test", "--test-name-pattern", "a real drain refuses", path.join(repositoryRoot, "runtime/tests/router-ingress-maintenance.test.ts")],
            { env: environment, encoding: "utf8" },
            (error, stdout) => (error ? reject(new Error(stdout, { cause: error })) : resolve(stdout))
        );
    });
    assert.match(output, /pass [1-9]/u);
    assert.deepEqual(readdirSync(home.path, { recursive: true }), listed, "nothing was created in, or removed from, the operator's home");
    assert.equal(readFileSync(evidence, "utf8"), String(process.pid));
});
