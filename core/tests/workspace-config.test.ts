import assert from "node:assert/strict";
import test from "node:test";

import {
    approvedWorkspaceScripts,
    parseWorkspaceCommandScriptsApproval,
    parseWorkspaceConfig,
    serializeWorkspaceCommandScriptsApproval,
    WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA,
    WORKSPACE_CONFIG_SCHEMA,
    workspaceScriptStatuses
} from "../src/index.ts";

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

test("only exactly approved entries are exposed; any difference is pending approval", () => {
    const declared = config({ "install:autodev": install, build: { description: "Build it" } }).commands;
    const approval = parseWorkspaceCommandScriptsApproval(
        serializeWorkspaceCommandScriptsApproval({
            schema: WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA,
            workspaceId: "owner/repo",
            scripts: { "install:autodev": declared!.scripts["install:autodev"]! },
            approvedAt: "2026-12-11T00:00:00.000Z"
        })
    );
    assert.deepEqual(Object.keys(approvedWorkspaceScripts(declared, approval)), ["install:autodev"]);
    assert.deepEqual(
        workspaceScriptStatuses(declared, approval).map(({ name, state }) => [name, state]),
        [
            ["install:autodev", "approved"],
            ["build", "pending_approval"]
        ]
    );
    const widened = config({ "install:autodev": { ...install, hostWriteRoots: [".autodev", ".codex", ".ssh"] } }).commands;
    assert.deepEqual(approvedWorkspaceScripts(widened, approval), {});
    assert.deepEqual(approvedWorkspaceScripts(declared, null), {});
});

test("a script's scope survives approval round-trip, and a changed scope is pending approval", () => {
    const scoped = {
        description: "Unit tests",
        executionClass: "validation",
        scope: { command: "test", testNamePatternOption: "--test-name-pattern=" }
    };
    const declared = config({ "test:unit": scoped }).commands;
    assert.deepEqual(declared?.scripts["test:unit"]?.scope, { command: "test", testNamePatternOption: "--test-name-pattern=" });
    const approval = parseWorkspaceCommandScriptsApproval(
        serializeWorkspaceCommandScriptsApproval({
            schema: WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA,
            workspaceId: "owner/repo",
            scripts: { "test:unit": declared!.scripts["test:unit"]! },
            approvedAt: "2026-12-19T00:00:00.000Z"
        })
    );
    assert.deepEqual(Object.keys(approvedWorkspaceScripts(declared, approval)), ["test:unit"]);
    const unfiltered = config({ "test:unit": { ...scoped, scope: { command: "test" } } }).commands;
    assert.deepEqual(approvedWorkspaceScripts(unfiltered, approval), {});
});
