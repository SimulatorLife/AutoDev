import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { commandAwareInputCoverage } from "../src/mcp/command-input-coverage.ts";
import { commandInputObservation, observeCommandWorkspaceRevision } from "../src/mcp/command-input-revision.ts";
import type { CommandDefinition } from "../src/mcp/commands-catalogue.ts";
import { type CommandExecutionScope, commandSandboxProfile } from "../src/mcp/commands-execution.ts";
import { installedResolution } from "../src/mcp/dependency-closure.ts";

interface WorkspaceFixture {
    readonly root: string;
    readonly workspace: string;
    readonly scratch: string;
    readonly cache: string;
    readonly externalDependency: string;
    readonly dependencyAlias: string;
    readonly appSource: string;
    readonly sharedSource: string;
    readonly unusedSource: string;
    readonly outsideFile: string;
    readonly outsideAlias: string;
    readonly rootConfiguration: string;
    readonly scope: CommandExecutionScope;
    dispose(): void;
}

function createFixture(): WorkspaceFixture {
    const temporaryDirectory = path.join(os.tmpdir(), "autodev-command-input-coverage-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch");
    const cache = path.join(root, "cache");
    mkdirSync(workspace);
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(cache, { mode: 0o700 });

    const write = (file: string, contents: string): void => {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, contents);
    };

    write(path.join(workspace, "package.json"), JSON.stringify({ name: "fixture-root", private: true }));
    write(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    write(path.join(workspace, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    write(path.join(workspace, "config", "shared.json"), JSON.stringify({ fixture: true }));

    write(
        path.join(workspace, "packages", "app", "package.json"),
        JSON.stringify({
            name: "@fixture/app",
            dependencies: { "@fixture/shared": "workspace:*" }
        })
    );
    write(path.join(workspace, "packages", "app", "src", "index.js"), "export const app = true;");

    write(path.join(workspace, "packages", "shared", "package.json"), JSON.stringify({ name: "@fixture/shared", dependencies: { tiny: "1.0.0" } }));
    const sharedSource = path.join(workspace, "packages", "shared", "src", "index.js");
    write(sharedSource, "export const shared = true;");

    write(path.join(workspace, "packages", "unused", "package.json"), JSON.stringify({ name: "@fixture/unused" }));
    const unusedSource = path.join(workspace, "packages", "unused", "src", "index.js");
    write(unusedSource, "export const unused = true;");

    write(
        path.join(workspace, "packages", "broken", "package.json"),
        JSON.stringify({ name: "@fixture/broken", dependencies: { missing: "1.0.0" } })
    );
    write(path.join(workspace, "packages", "broken", "src", "index.js"), "export const broken = true;");

    const externalDependency = path.join(root, "installed", "tiny");
    write(path.join(externalDependency, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
    write(path.join(externalDependency, "index.js"), "export const tiny = true;");

    const sharedNodeModules = path.join(workspace, "packages", "shared", "node_modules");
    mkdirSync(sharedNodeModules, { recursive: true });
    const dependencyAlias = path.join(sharedNodeModules, "tiny");
    symlinkSync(externalDependency, dependencyAlias, "dir");

    const appNodeModules = path.join(workspace, "packages", "app", "node_modules", "@fixture");
    mkdirSync(appNodeModules, { recursive: true });
    symlinkSync(path.join(workspace, "packages", "shared"), path.join(appNodeModules, "shared"), "dir");

    const outsideFile = path.join(root, "outside.js");
    write(outsideFile, "export const outside = true;");
    const outsideAlias = path.join(workspace, "packages", "app", "src", "outside.js");
    symlinkSync(outsideFile, outsideAlias, "file");

    const node = realpathSync(process.execPath);
    const scope: CommandExecutionScope = {
        workspace,
        scratch,
        cache,
        toolchainRoots: [path.dirname(node)],
        executables: { node }
    };

    return {
        root,
        workspace,
        scratch,
        cache,
        externalDependency,
        dependencyAlias,
        appSource: path.join(workspace, "packages", "app", "src", "index.js"),
        sharedSource,
        unusedSource,
        outsideFile,
        outsideAlias,
        rootConfiguration: path.join(workspace, "config", "shared.json"),
        scope,
        dispose: () => rmSync(root, { recursive: true, force: true })
    };
}

const validationDefinition: CommandDefinition = {
    description: "Validate selected workspace packages",
    executable: "node",
    args: [{ each: "workspaces", prefix: "--workspace=" }],
    parameters: {},
    selectors: { workspaces: { description: "Workspace packages", maxItems: 16 } },
    timeoutMs: 5000,
    executionClass: "validation",
    concurrency: "read_only",
    coalescing: "verified_inputs",
    cacheScope: "execution"
};

function selectedArguments(workspace: string): string[] {
    return [`--workspace=${workspace}`];
}

test("command-aware coverage includes selected and transitive packages, installed dependencies and shared root config", () => {
    const fixture = createFixture();
    try {
        const plan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
        assert.ok(plan);
        assert.ok(plan.coverage.roots.includes("packages/app"));
        assert.ok(plan.coverage.roots.includes("packages/shared"));
        assert.ok(plan.coverage.roots.includes("packages/unused/package.json"));
        assert.ok(!plan.coverage.roots.includes("packages/unused"));
        assert.ok(plan.coverage.roots.includes("packages/broken/package.json"));
        assert.ok(plan.coverage.roots.includes("config"));
        assert.ok(plan.coverage.roots.includes("tsconfig.base.json"));
        assert.deepEqual(plan.coverage.commandAware?.workspaceSelection, ["packages/app"]);
        assert.deepEqual(plan.coverage.commandAware?.externalRoots, [fixture.externalDependency]);
        assert.ok(plan.workspaceReadRoots.includes(path.join(fixture.workspace, "packages", "app")));
        assert.ok(plan.workspaceReadRoots.includes(path.join(fixture.workspace, "packages", "shared")));
        assert.ok(plan.workspaceReadRoots.includes(fixture.externalDependency));
        assert.ok(!plan.workspaceReadRoots.includes(path.join(fixture.workspace, "packages", "unused")));
    } finally {
        fixture.dispose();
    }
});

test(
    "[host] incomplete installed dependency closure keeps full workspace coverage",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const fixture = createFixture();
        try {
            assert.equal(commandAwareInputCoverage(fixture.workspace, ["packages/broken"], [], fixture.scope.toolchainRoots), null);
            const observation = commandInputObservation(
                "fixture-catalogue",
                "validate",
                validationDefinition,
                selectedArguments("packages/broken"),
                fixture.scope,
                false,
                [],
                ["packages/broken"]
            );
            assert.ok(observation);
            assert.deepEqual(observation.coverage?.roots, ["."]);
            assert.equal(observation.coverage?.commandAware, undefined);
            assert.equal(observation.workspaceReadRoots, undefined);
        } finally {
            fixture.dispose();
        }
    }
);

test(
    "[host] an installed dependency alias into a workspace ancestor keeps full workspace coverage",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const fixture = createFixture();
        try {
            writeFileSync(path.join(fixture.root, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
            unlinkSync(fixture.dependencyAlias);
            symlinkSync(fixture.root, fixture.dependencyAlias, "dir");
            assert.equal(commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots), null);
            const observation = commandInputObservation(
                "fixture-catalogue",
                "validate",
                validationDefinition,
                selectedArguments("packages/app"),
                fixture.scope,
                false,
                [],
                ["packages/app"]
            );
            assert.ok(observation);
            assert.deepEqual(observation.coverage?.roots, ["."]);
            assert.equal(observation.workspaceReadRoots, undefined);
        } finally {
            fixture.dispose();
        }
    }
);

test(
    "[host] a link beside an unselected package's source keeps full workspace coverage",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const fixture = createFixture();
        try {
            symlinkSync(fixture.outsideFile, path.join(fixture.workspace, "packages", "unused", "settings.mjs"), "file");
            assert.equal(commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots), null);
            const observation = commandInputObservation(
                "fixture-catalogue",
                "validate",
                validationDefinition,
                selectedArguments("packages/app"),
                fixture.scope,
                false,
                [],
                ["packages/app"]
            );
            assert.ok(observation);
            assert.deepEqual(observation.coverage?.roots, ["."]);
            assert.equal(observation.workspaceReadRoots, undefined);
        } finally {
            fixture.dispose();
        }
    }
);

test(
    "[host] an unselected package's configuration is an input, and its source is not",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const fixture = createFixture();
        try {
            const unused = path.join(fixture.workspace, "packages", "unused");
            const config = path.join(unused, "tsconfig.json");
            writeFileSync(config, "{}");
            mkdirSync(path.join(unused, "presets"));
            writeFileSync(path.join(unused, "presets", "base.mjs"), "export default {};");
            // The probe refuses a link that leaves the covered roots.
            unlinkSync(fixture.outsideAlias);
            const observe = async () => {
                const observation = commandInputObservation(
                    "fixture-catalogue",
                    "validate",
                    validationDefinition,
                    selectedArguments("packages/app"),
                    fixture.scope,
                    false,
                    [],
                    ["packages/app"]
                );
                assert.ok(observation?.coverage?.commandAware);
                const unusedRoots = observation.coverage.roots.filter((root) => root.startsWith("packages/unused"));
                assert.deepEqual(
                    unusedRoots,
                    ["package.json", "presets", "tsconfig.json"].map((name) => `packages/unused/${name}`)
                );
                const revision = await observation.revision(AbortSignal.timeout(20_000));
                assert.ok(revision, observation.failure?.() ?? "no revision");
                return { revision, coverage: observation.coverage };
            };
            const { revision: before, coverage } = await observe();
            // What goal completion does: observe the recorded coverage again.
            const reobserve = () => observeCommandWorkspaceRevision(fixture.workspace, AbortSignal.timeout(20_000), true, coverage);
            writeFileSync(fixture.unusedSource, "export const unused = false;");
            assert.equal((await observe()).revision, before);
            assert.equal((await reobserve()).revision, before);
            const added = path.join(unused, ".npmrc");
            writeFileSync(added, "");
            assert.equal((await reobserve()).failure, "execution_identity_changed", "a new input ends the evidence");
            unlinkSync(added);
            assert.equal((await reobserve()).revision, before);
            writeFileSync(config, JSON.stringify({ compilerOptions: { strict: false } }));
            assert.notEqual((await observe()).revision, before);
            assert.notEqual((await reobserve()).revision, before);
        } finally {
            fixture.dispose();
        }
    }
);

test(
    "[host] conditional workspace arguments keep full workspace coverage",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const fixture = createFixture();
        try {
            const conditionalDefinition: CommandDefinition = {
                ...validationDefinition,
                args: [
                    {
                        when: ["workspaces"],
                        args: [{ each: "workspaces", prefix: "--workspace=" }],
                        otherwise: [{ each: "workspaces", prefix: "--workspace=" }]
                    }
                ]
            };
            const observation = commandInputObservation(
                "fixture-catalogue",
                "validate",
                conditionalDefinition,
                selectedArguments("packages/app"),
                fixture.scope,
                false,
                [],
                ["packages/app"]
            );
            assert.ok(observation);
            assert.deepEqual(observation.coverage?.roots, ["."]);
            assert.equal(observation.coverage?.commandAware, undefined);
            assert.equal(observation.workspaceReadRoots, undefined);
        } finally {
            fixture.dispose();
        }
    }
);

test(
    "[host] a changed installed dependency alias cannot reuse or re-observe the earlier coverage",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const fixture = createFixture();
        try {
            const observation = commandInputObservation(
                "fixture-catalogue",
                "validate",
                validationDefinition,
                selectedArguments("packages/app"),
                fixture.scope,
                false,
                [],
                ["packages/app"]
            );
            assert.ok(observation);
            assert.ok(observation.coverage?.commandAware);
            assert.ok(observation.workspaceReadRoots);

            const replacement = path.join(fixture.root, "installed", "replacement");
            mkdirSync(replacement, { recursive: true });
            writeFileSync(path.join(replacement, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
            writeFileSync(path.join(replacement, "index.js"), "export const tiny = false;");
            unlinkSync(fixture.dependencyAlias);
            symlinkSync(replacement, fixture.dependencyAlias, "dir");

            assert.equal(await observation.revision(AbortSignal.timeout(2000)), null);
            assert.equal(observation.failure?.(), "execution_identity_changed");
            const reobserved = await observeCommandWorkspaceRevision(fixture.workspace, undefined, false, observation.coverage);
            assert.equal(reobserved.revision, null);
            assert.equal(reobserved.failure, "execution_identity_changed");
        } finally {
            fixture.dispose();
        }
    }
);

/**
Installs two versions of `gamma` in a package-manager store, both of them
part of `packages/app`'s closure, and returns the links that choose between
them: the one its dependency `alpha` declares, and the hoisted one that
serves a package loading `gamma` without declaring it.
*/
function installTwoGammas(workspace: string): {
    readonly declared: string;
    readonly hoisted: string;
    readonly other: string;
    readonly store: string;
} {
    const store = path.join(workspace, "node_modules", ".pnpm");
    const install = (name: string, version: string, dependencies: Record<string, string>): string => {
        const directory = path.join(store, `${name}@${version}`, "node_modules", name);
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name, version, dependencies }));
        return directory;
    };
    const link = (target: string, ...segments: string[]): string => {
        const alias = path.join(...segments);
        mkdirSync(path.dirname(alias), { recursive: true });
        symlinkSync(target, alias, "dir");
        return alias;
    };
    const first = install("gamma", "1.0.0", {});
    const other = install("gamma", "2.0.0", {});
    const alpha = install("alpha", "1.0.0", { gamma: "*" });
    const beta = install("beta", "1.0.0", { gamma: "2.0.0" });
    // Keeps the first version installed and in use whichever way the links move.
    const delta = install("delta", "1.0.0", { gamma: "1.0.0" });
    const declared = link(first, path.dirname(alpha), "gamma");
    link(other, path.dirname(beta), "gamma");
    link(first, path.dirname(delta), "gamma");
    const hoisted = link(first, store, "node_modules", "gamma");
    const app = path.join(workspace, "packages", "app");
    link(alpha, app, "node_modules", "alpha");
    link(beta, app, "node_modules", "beta");
    link(delta, app, "node_modules", "delta");
    writeFileSync(
        path.join(app, "package.json"),
        JSON.stringify({ name: "@fixture/app", dependencies: { "@fixture/shared": "workspace:*", alpha: "1.0.0", beta: "1.0.0", delta: "1.0.0" } })
    );
    return { declared, hoisted, other, store };
}

test(
    "[host] a process confined to a narrowed coverage starts in the workspace, loads its installed closure and reads nothing else",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const fixture = createFixture();
        try {
            const { store } = installTwoGammas(fixture.workspace);
            for (const version of ["1.0.0", "2.0.0"]) {
                writeFileSync(path.join(store, `gamma@${version}`, "node_modules", "gamma", "index.js"), `module.exports = "${version}";`);
            }
            for (const name of ["alpha", "beta"]) {
                writeFileSync(path.join(store, `${name}@1.0.0`, "node_modules", name, "index.js"), 'module.exports = require("gamma");');
            }
            const plan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
            assert.ok(plan);
            const profile = commandSandboxProfile(fixture.workspace, fixture.scratch, fixture.cache, fixture.scope.toolchainRoots, {
                readOnly: true,
                workspaceReadRoots: plan.workspaceReadRoots
            });
            const program = `
                const load = require("node:module").createRequire(process.cwd() + "/packages/app/src/index.js");
                const read = (file) => { try { require("node:fs").readFileSync(file); return "read"; } catch (error) { return error.code; } };
                console.log(JSON.stringify([load("alpha"), load("beta"), read(${JSON.stringify(fixture.unusedSource)}), read(${JSON.stringify(fixture.outsideFile)})]));
            `;
            const output = execFileSync("/usr/bin/sandbox-exec", ["-p", profile, realpathSync(process.execPath), "--eval", program], {
                cwd: fixture.workspace,
                env: {},
                encoding: "utf8"
            });
            assert.deepEqual(JSON.parse(output), ["1.0.0", "2.0.0", "EPERM", "EPERM"]);
        } finally {
            fixture.dispose();
        }
    }
);

for (const kind of ["declared", "hoisted"] as const) {
    test(
        `[host] a ${kind} link moved to another installed version ends the evidence, though the installed set is the same`,
        { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
        async () => {
            const fixture = createFixture();
            try {
                const { other, ...links } = installTwoGammas(fixture.workspace);
                const observation = commandInputObservation(
                    "revision",
                    "validate",
                    validationDefinition,
                    selectedArguments("packages/app"),
                    fixture.scope,
                    false,
                    [],
                    ["packages/app"]
                );
                assert.ok(observation?.coverage?.commandAware);
                const before = await observeCommandWorkspaceRevision(fixture.workspace, undefined, false, observation.coverage);
                assert.ok(before.revision, JSON.stringify(before));

                unlinkSync(links[kind]);
                symlinkSync(other, links[kind], "dir");

                const after = await observeCommandWorkspaceRevision(fixture.workspace, undefined, false, observation.coverage);
                assert.equal(after.revision, null);
                assert.equal(after.failure, "execution_identity_changed");
            } finally {
                fixture.dispose();
            }
        }
    );
}

test("Seatbelt profile binds the command-aware roots and denies omitted and outside alias targets", () => {
    const fixture = createFixture();
    try {
        const plan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
        assert.ok(plan);
        const profile = commandSandboxProfile(fixture.workspace, fixture.scratch, fixture.cache, fixture.scope.toolchainRoots, {
            readOnly: true,
            workspaceReadRoots: plan.workspaceReadRoots
        });
        assert.ok(profile.includes("(deny default)"));
        const allowedRoots = [
            ...plan.workspaceReadRoots,
            fixture.scratch,
            fixture.cache,
            ...fixture.scope.toolchainRoots,
            "/System",
            "/usr/lib",
            "/usr/share",
            "/usr/bin",
            "/bin",
            "/Library/Apple/System"
        ];
        for (const root of allowedRoots) {
            assert.ok(profile.includes(`(subpath ${JSON.stringify(root)})`), `Seatbelt profile must include ${root}`);
        }
        for (const denied of [fixture.unusedSource, fixture.outsideFile, fixture.outsideAlias]) {
            assert.ok(!profile.includes(`(subpath ${JSON.stringify(denied)})`), `Seatbelt profile must omit ${denied}`);
        }
    } finally {
        fixture.dispose();
    }
});

test("installed-resolution identity retains the scope of every resolvable name", () => {
    const fixture = createFixture();
    try {
        const lookup = path.join(fixture.workspace, "node_modules");
        const scope = path.join(lookup, "@scope");
        const scoped = path.join(scope, "same");
        const unscoped = path.join(lookup, "same");
        mkdirSync(scope, { recursive: true });
        symlinkSync(fixture.externalDependency, scoped, "dir");
        const before = installedResolution([fixture.workspace]);
        const beforePlan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
        assert.ok(beforePlan?.coverage.commandAware);
        unlinkSync(scoped);
        symlinkSync(fixture.externalDependency, unscoped, "dir");
        const afterPlan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
        assert.ok(afterPlan?.coverage.commandAware);
        assert.notDeepEqual(installedResolution([fixture.workspace]), before);
        assert.notEqual(afterPlan.coverage.commandAware.dependencyClosure, beforePlan.coverage.commandAware.dependencyClosure);
    } finally {
        fixture.dispose();
    }
});

test("installed-resolution identity sees package links inside a symlinked scope", () => {
    const fixture = createFixture();
    try {
        const lookup = path.join(fixture.workspace, "node_modules");
        const scope = path.join(lookup, "@scope");
        const scopeTarget = path.join(lookup, ".linked-scope");
        const hoisted = path.join(scopeTarget, "hoisted");
        mkdirSync(scopeTarget, { recursive: true });
        symlinkSync(scopeTarget, scope, "dir");
        symlinkSync(fixture.externalDependency, hoisted, "dir");
        const before = installedResolution([fixture.workspace]);
        const beforePlan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
        assert.ok(beforePlan?.coverage.commandAware);
        unlinkSync(hoisted);
        symlinkSync(path.join(fixture.workspace, "packages", "shared"), hoisted, "dir");
        const afterPlan = commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots);
        assert.ok(afterPlan?.coverage.commandAware);
        assert.notDeepEqual(installedResolution([fixture.workspace]), before);
        assert.notEqual(afterPlan.coverage.commandAware.dependencyClosure, beforePlan.coverage.commandAware.dependencyClosure);
    } finally {
        fixture.dispose();
    }
});

test("a scope link that cannot be inspected prevents verified command-aware coverage", () => {
    const fixture = createFixture();
    try {
        const lookup = path.join(fixture.workspace, "node_modules");
        mkdirSync(lookup, { recursive: true });
        symlinkSync(path.join(lookup, ".missing-scope"), path.join(lookup, "@scope"), "dir");
        assert.equal(commandAwareInputCoverage(fixture.workspace, ["packages/app"], [], fixture.scope.toolchainRoots), null);
    } finally {
        fixture.dispose();
    }
});

test("installed-resolution scope traversal stops at the package name level", () => {
    const fixture = createFixture();
    try {
        const lookup = path.join(fixture.workspace, "node_modules");
        const scope = path.join(lookup, "@scope");
        mkdirSync(scope, { recursive: true });
        // The scope points back at the lookup as a child package. Its own
        // children are not additional offered package names at this level.
        symlinkSync(lookup, path.join(scope, "@nested"), "dir");
        const offered = installedResolution([fixture.workspace]).find(([directory]) => directory === lookup)?.[1];
        assert.deepEqual(offered, [
            ["@scope", scope],
            ["@scope/@nested", lookup]
        ]);
    } finally {
        fixture.dispose();
    }
});
