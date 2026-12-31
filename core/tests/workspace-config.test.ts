import assert from "node:assert/strict";
import test from "node:test";

import { parseWorkspaceConfig, WORKSPACE_CONFIG_SCHEMA } from "../src/index.ts";

const install = {
    description: "Install onto this machine",
    args: ["--materialize-only"],
    executionClass: "host_install",
    hostWriteRoots: [".autodev", ".codex"],
    postSettle: "service_restart"
};

function config(scripts: Record<string, unknown>) {
    return parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } });
}

test("a workspace config needs its schema and refuses unknown sections", () => {
    assert.deepEqual(parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA }), { schema: WORKSPACE_CONFIG_SCHEMA, commands: null });
    assert.throws(() => parseWorkspaceConfig({ commands: {} }), /must declare "schema"/u);
    assert.throws(() => parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA, comands: {} }), /unknown section: comands/u);
});

test("script entries are normalized with their effective defaults", () => {
    const parsed = config({ build: { description: "Build it" }, "install:autodev": install });
    assert.deepEqual(parsed.commands?.scripts.build, {
        description: "Build it",
        args: [],
        executionClass: "workspace_mutation",
        hostWriteRoots: [],
        postSettle: null,
        timeoutMs: null,
        scope: null
    });
    assert.deepEqual(parsed.commands?.scripts["install:autodev"]?.hostWriteRoots, [".autodev", ".codex"]);
});

test("only host_install may write host roots or run a post-settle action, and it must name its roots", () => {
    assert.throws(() => config({ build: { description: "x", hostWriteRoots: [".codex"] } }), /valid only for the host_install class/u);
    assert.throws(() => config({ build: { description: "x", postSettle: "service_restart" } }), /valid only for the host_install class/u);
    assert.throws(() => config({ install: { description: "x", executionClass: "host_install" } }), /required for the host_install class/u);
    for (const root of ["/etc", "~/.codex", "../x", "a/../b", ""]) {
        assert.throws(() => config({ install: { ...install, hostWriteRoots: [root] } }), /home-relative/u, root);
    }
    assert.deepEqual(config({ install: { ...install, hostWriteRoots: ["."] } }).commands?.scripts.install?.hostWriteRoots, ["."]);
});

test("script names cannot be options, and entries carry no unknown fields", () => {
    assert.throws(() => config({ "-rf": { description: "x" } }), /not a valid manifest script name/u);
    assert.throws(() => config({ build: { description: "x", shell: true } }), /unknown field: shell/u);
});

test("a script's scope is read from its declaration", () => {
    const declared = config({
        "test:unit": {
            description: "Unit tests",
            executionClass: "validation",
            scope: { command: "test", testNamePatternOption: "--test-name-pattern=" }
        }
    }).commands;
    assert.deepEqual(declared?.scripts["test:unit"]?.scope, {
        command: "test",
        testNamePatternOption: "--test-name-pattern=",
        workers: null
    });
});

test("a worker budget is declared only on the test command's own script, with a bounded default", () => {
    const declare = (workers: unknown, script = "test", command = "test") =>
        config({ [script]: { description: "Tests", executionClass: "validation", scope: { command, workers } } }).commands?.scripts[script]?.scope
            ?.workers;
    assert.deepEqual(declare({ option: "--workers=", default: 4 }), { option: "--workers=", default: 4 });
    for (const count of [0, 65, 1.5, "4", undefined]) assert.throws(() => declare({ option: "--workers=", default: count }), /integer from 1 to 64/u);
    assert.throws(() => declare({ option: "-j", default: 4 }), /option prefix/u);
    assert.throws(() => declare({ option: "--workers=", default: 4 }, "test:unit"), /only on the "test" script/u);
    assert.throws(() => declare({ option: "--workers=", default: 4 }, "lint", "lint"), /only on the "test" script/u);
});

test("validation isolation declares only literal, distinct workspace-relative paths", () => {
    const parse = (paths: unknown) => parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { isolatedValidationPaths: paths } });
    assert.deepEqual(config({}).commands?.isolatedValidationPaths, []);
    assert.deepEqual(parse([".claude/worktrees", "tmp/branches"]).commands?.isolatedValidationPaths, [".claude/worktrees", "tmp/branches"]);
    for (const invalid of [["."], ["../outside"], ["/outside"], ["tmp/*"], ["tmp//child"], ["tmp/../x"], ["tmp", "tmp/child"], ["tmp", "tmp"]]) {
        assert.throws(() => parse(invalid), /isolatedValidationPaths/u);
    }
});
