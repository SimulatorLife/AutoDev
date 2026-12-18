import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { installedDependencyClosure } from "../src/mcp/dependency-closure.ts";
import { declaredDependencies, discoverWorkspacePackages, WorkspaceManifestError } from "../src/mcp/workspace-packages.ts";

/**
A checkout laid out the way a package manager lays one out: the root
manifest, the workspace's own packages, and a store where every installed
package has its dependencies linked beside it.
*/
interface Checkout {
    readonly root: string;
    readonly workspace: string;
    writeManifest(relativePath: string, manifest: unknown): void;
    install(name: string, version: string, manifest?: Record<string, unknown>): string;
    link(fromDirectory: string, name: string, targetDirectory: string): void;
    linkBeside(directory: string, name: string, targetDirectory: string): void;
    dispose(): void;
}

function checkout(): Checkout {
    const temporary = mkdtempSync(path.join(os.tmpdir(), "autodev-dependency-closure-"));
    const root = realpathSync(temporary);
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const writeManifest = (relativePath: string, manifest: unknown): void => {
        const file = path.join(workspace, relativePath);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, typeof manifest === "string" ? manifest : `${JSON.stringify(manifest, undefined, 4)}\n`);
    };
    const install = (name: string, version: string, manifest: Record<string, unknown> = {}): string => {
        const directory = path.join(workspace, "node_modules", ".pnpm", `${name}@${version}`, "node_modules", name);
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name, version, ...manifest }, undefined, 4)}\n`);
        return directory;
    };
    const link = (fromDirectory: string, name: string, targetDirectory: string): void => {
        const linkPath = path.join(fromDirectory, "node_modules", name);
        mkdirSync(path.dirname(linkPath), { recursive: true });
        symlinkSync(path.relative(path.dirname(linkPath), targetDirectory), linkPath);
    };
    // The store links a package's dependencies beside it, not inside it.
    const linkBeside = (directory: string, name: string, targetDirectory: string): void => {
        const linkPath = path.join(directory, name);
        mkdirSync(path.dirname(linkPath), { recursive: true });
        symlinkSync(path.relative(path.dirname(linkPath), targetDirectory), linkPath);
    };
    return { root, workspace, writeManifest, install, link, linkBeside, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test("the closure resolves a transitive dependency through the installed tree", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", devDependencies: { tool: "1.0.0" } });
        fixture.writeManifest("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
        const tool = fixture.install("tool", "1.0.0", { dependencies: { gamma: "3.0.0" } });
        const gamma = fixture.install("gamma", "3.0.0");
        // The store links a package's dependencies beside it, and the root
        // links the package the root manifest declares.
        const store = path.join(fixture.workspace, "node_modules", ".pnpm", "tool@1.0.0", "node_modules");
        fixture.linkBeside(store, "gamma", gamma);
        fixture.link(fixture.workspace, "tool", tool);

        const closure = installedDependencyClosure(fixture.workspace);
        assert.equal(closure.complete, true);
        assert.deepEqual(
            closure.dependencies.map((dependency) => `${dependency.name}@${dependency.version}`),
            ["gamma@3.0.0", "tool@1.0.0"]
        );
        assert.deepEqual(closure.unresolved, []);
    } finally {
        fixture.dispose();
    }
});

test("a required dependency that is not installed leaves the closure incomplete", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", dependencies: { missing: "1.0.0" } });

        const closure = installedDependencyClosure(fixture.workspace);
        assert.equal(closure.complete, false);
        assert.deepEqual(
            closure.unresolved.map((entry) => ({
                name: entry.requestedName,
                kind: entry.kind,
                optional: entry.optional,
                declaredBy: entry.declaredBy
            })),
            [{ name: "missing", kind: "required", optional: false, declaredBy: "." }]
        );
    } finally {
        fixture.dispose();
    }
});

test("an optional dependency and an optional peer that are not installed do not leave the closure incomplete", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", {
            name: "root",
            dependencies: { present: "1.0.0" },
            optionalDependencies: { "platform-binary": "1.0.0" }
        });
        const present = fixture.install("present", "1.0.0", {
            peerDependencies: { "optional-peer": "*" },
            peerDependenciesMeta: { "optional-peer": { optional: true } }
        });
        fixture.link(fixture.workspace, "present", present);

        const closure = installedDependencyClosure(fixture.workspace);
        assert.equal(closure.complete, true);
        assert.deepEqual(closure.unresolved.map((entry) => entry.requestedName).sort(compareStrings), ["optional-peer", "platform-binary"]);
    } finally {
        fixture.dispose();
    }
});

test("a peer that is not marked optional and is not installed leaves the closure incomplete", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", dependencies: { present: "1.0.0" } });
        const present = fixture.install("present", "1.0.0", { peerDependencies: { "required-peer": "*" } });
        fixture.link(fixture.workspace, "present", present);

        const closure = installedDependencyClosure(fixture.workspace);
        assert.equal(closure.complete, false);
        assert.deepEqual(
            closure.unresolved.map((entry) => ({ name: entry.requestedName, kind: entry.kind, optional: entry.optional })),
            [{ name: "required-peer", kind: "peer", optional: false }]
        );
    } finally {
        fixture.dispose();
    }
});

test("a development dependency of an installed package is not part of the closure", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", dependencies: { tool: "1.0.0" } });
        const tool = fixture.install("tool", "1.0.0", { devDependencies: { "tool-dev": "1.0.0" } });
        const toolDevelopment = fixture.install("tool-dev", "1.0.0");
        const store = path.join(fixture.workspace, "node_modules", ".pnpm", "tool@1.0.0", "node_modules");
        fixture.linkBeside(store, "tool-dev", toolDevelopment);
        fixture.link(fixture.workspace, "tool", tool);

        const closure = installedDependencyClosure(fixture.workspace);
        assert.deepEqual(
            closure.dependencies.map((dependency) => dependency.name),
            ["tool"]
        );
        assert.deepEqual(closure.unresolved, []);
    } finally {
        fixture.dispose();
    }
});

test("a development dependency of the workspace's own package is part of the closure", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", devDependencies: { tool: "1.0.0" } });
        const tool = fixture.install("tool", "1.0.0");
        fixture.link(fixture.workspace, "tool", tool);

        const closure = installedDependencyClosure(fixture.workspace);
        assert.deepEqual(
            closure.dependencies.map((dependency) => dependency.name),
            ["tool"]
        );
    } finally {
        fixture.dispose();
    }
});

test("a workspace package reached through a link brings its own dependencies", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", dependencies: { alpha: "workspace:*" } });
        fixture.writeManifest("pnpm-workspace.yaml", "packages:\n  - packages/alpha\n");
        fixture.writeManifest("packages/alpha/package.json", { name: "alpha", dependencies: { beta: "2.0.0" } });
        const beta = fixture.install("beta", "2.0.0");
        fixture.link(path.join(fixture.workspace, "packages", "alpha"), "beta", beta);
        fixture.link(fixture.workspace, "alpha", path.join(fixture.workspace, "packages", "alpha"));

        const closure = installedDependencyClosure(fixture.workspace);
        assert.equal(closure.complete, true);
        assert.deepEqual(
            closure.dependencies.map((dependency) => `${dependency.name}:${dependency.isWorkspacePackage}`),
            ["alpha:true", "beta:false"]
        );
    } finally {
        fixture.dispose();
    }
});

test("an installed package whose manifest cannot be read leaves the closure incomplete", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", dependencies: { tool: "1.0.0" } });
        const tool = fixture.install("tool", "1.0.0");
        writeFileSync(path.join(tool, "package.json"), "{ not json");
        fixture.link(fixture.workspace, "tool", tool);

        const closure = installedDependencyClosure(fixture.workspace);
        assert.equal(closure.complete, false);
        assert.deepEqual(closure.unreadable.length, 1);
    } finally {
        fixture.dispose();
    }
});

test("the closure of the named packages does not include the other packages' dependencies", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", devDependencies: { rootTool: "1.0.0" } });
        fixture.writeManifest("pnpm-workspace.yaml", "packages:\n  - packages/alpha\n");
        fixture.writeManifest("packages/alpha/package.json", { name: "alpha", dependencies: { alphaTool: "1.0.0" } });
        const rootTool = fixture.install("rootTool", "1.0.0");
        const alphaTool = fixture.install("alphaTool", "1.0.0");
        fixture.link(fixture.workspace, "rootTool", rootTool);
        fixture.link(path.join(fixture.workspace, "packages", "alpha"), "alphaTool", alphaTool);

        const packages = discoverWorkspacePackages(fixture.workspace);
        const alpha = packages.find((entry) => entry.name === "alpha");
        assert.ok(alpha, "the workspace has the alpha package");
        const closure = installedDependencyClosure(fixture.workspace, { entries: [alpha] });
        assert.deepEqual(
            closure.dependencies.map((dependency) => dependency.name),
            ["alphaTool"]
        );
    } finally {
        fixture.dispose();
    }
});

test("a closure that reaches its package bound is reported as truncated, never as complete", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root", dependencies: { tool: "1.0.0" } });
        const tool = fixture.install("tool", "1.0.0", { dependencies: { gamma: "3.0.0" } });
        const gamma = fixture.install("gamma", "3.0.0");
        const store = path.join(fixture.workspace, "node_modules", ".pnpm", "tool@1.0.0", "node_modules");
        fixture.linkBeside(store, "gamma", gamma);
        fixture.link(fixture.workspace, "tool", tool);

        const closure = installedDependencyClosure(fixture.workspace, { maxPackages: 1 });
        assert.equal(closure.truncated, true);
        assert.equal(closure.complete, false);
        assert.deepEqual(
            closure.dependencies.map((dependency) => dependency.name),
            ["tool"]
        );
    } finally {
        fixture.dispose();
    }
});

test("the kind of a declared dependency decides whether its absence is a defect", () => {
    const dependencies = declaredDependencies({
        dependencies: { required: "1.0.0", alsoDevelopment: "2.0.0" },
        devDependencies: { alsoDevelopment: "2.0.0", development: "3.0.0" },
        optionalDependencies: { optional: "1.0.0" },
        peerDependencies: { peer: "*", optionalPeer: "*" },
        peerDependenciesMeta: { optionalPeer: { optional: true } }
    });
    assert.deepEqual(
        dependencies.map((dependency) => ({ name: dependency.name, kind: dependency.kind, optional: dependency.optional })),
        [
            { name: "alsoDevelopment", kind: "required", optional: false },
            { name: "development", kind: "development", optional: true },
            { name: "optional", kind: "optional", optional: true },
            { name: "optionalPeer", kind: "peer", optional: true },
            { name: "peer", kind: "peer", optional: false },
            { name: "required", kind: "required", optional: false }
        ]
    );
});

test("a workspace whose manifest cannot be parsed is reported instead of skipped", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root" });
        writeFileSync(path.join(fixture.workspace, "package.json"), "{ not json");
        assert.throws(() => discoverWorkspacePackages(fixture.workspace), WorkspaceManifestError);
    } finally {
        fixture.dispose();
    }
});

test("a workspace that declares a pattern selection cannot support is reported", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root" });
        fixture.writeManifest("pnpm-workspace.yaml", "packages:\n  - packages/**/deep\n");
        assert.throws(() => discoverWorkspacePackages(fixture.workspace), WorkspaceManifestError);
    } finally {
        fixture.dispose();
    }
});

test("the workspace's own packages are discovered from its own manifest", () => {
    const fixture = checkout();
    try {
        fixture.writeManifest("package.json", { name: "root" });
        fixture.writeManifest("pnpm-workspace.yaml", "packages:\n  - packages/alpha\n  - packages/beta\n");
        fixture.writeManifest("packages/alpha/package.json", { name: "alpha" });
        fixture.writeManifest("packages/beta/package.json", { name: "beta" });

        assert.deepEqual(
            discoverWorkspacePackages(fixture.workspace).map((entry) => entry.directory),
            [".", "packages/alpha", "packages/beta"]
        );
    } finally {
        fixture.dispose();
    }
});
