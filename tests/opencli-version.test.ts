import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

import {
    OPENCLI_PACKAGE,
    opencliBridgePatchFileName,
    opencliPatchFileName,
    opencliPatchKey,
    opencliRepositoryDrift,
    opencliVersionDrift,
    parseLockfilePatchedDependencies,
    parsePatchedDependencies,
    pinnedOpencliVersion,
    withOpencliPatchEntry,
    withoutOpencliPatchEntry
} from "@simulatorlife/autodev-runtime/cli/opencli-version";

import { temporaryDirectory } from "../runtime/tests/support/temporary-directory.ts";

const root = path.resolve(import.meta.dirname, "..");

function readManifest(): string {
    return readFileSync(path.join(root, "runtime", "package.json"), "utf8");
}

function readWorkspace(): string {
    return readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
}

/**
The version the repository's own manifest pins.
*/
const OPENCLI_VERSION = pinnedOpencliVersion(readManifest())!;

const FIXTURE_PATCH = "--- a/dist/index.js\n+++ b/dist/index.js\n";

/**
The lockfile block pnpm writes for the pinned patch recorded as \`hash\`.
*/
function lockfileWithPatchHash(hash: string): string {
    return ["lockfileVersion: '9.0'", "patchedDependencies:", `  '${opencliPatchKey(OPENCLI_VERSION)}': ${hash}`, "importers:", ""].join("\n");
}

function workspaceWithPackagePatch(): string {
    return withOpencliPatchEntry(readWorkspace(), opencliPatchKey(OPENCLI_VERSION), opencliPatchFileName(OPENCLI_VERSION));
}

function writeInstalledVersion(directory: string, version: string): void {
    const packageRoot = path.join(directory, "runtime", "node_modules", ...OPENCLI_PACKAGE.split("/"));
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: OPENCLI_PACKAGE, version }));
}

/**
A repository whose statements about opencli agree, optionally with a local
package patch that the lockfile records.
*/
function consistentRepository(t: TestContext, hasPackagePatch = false): string {
    const directory = temporaryDirectory(t, "autodev-opencli-version-");
    mkdirSync(path.join(directory, "runtime"));
    writeFileSync(path.join(directory, "runtime", "package.json"), JSON.stringify({ dependencies: { [OPENCLI_PACKAGE]: OPENCLI_VERSION } }));
    writeFileSync(
        path.join(directory, "pnpm-workspace.yaml"),
        [
            "packages:",
            "  - runtime",
            "patchedDependencies:",
            ...(hasPackagePatch ? [`  '${opencliPatchKey(OPENCLI_VERSION)}': ${opencliPatchFileName(OPENCLI_VERSION)}`] : []),
            ""
        ].join("\n")
    );
    mkdirSync(path.join(directory, "patches"));
    if (hasPackagePatch) writeFileSync(path.join(directory, opencliPatchFileName(OPENCLI_VERSION)), FIXTURE_PATCH);
    writeFileSync(path.join(directory, opencliBridgePatchFileName(OPENCLI_VERSION)), FIXTURE_PATCH);
    const packagePatchHash = createHash("sha256").update(FIXTURE_PATCH).digest("hex");
    writeFileSync(
        path.join(directory, "pnpm-lock.yaml"),
        hasPackagePatch ? lockfileWithPatchHash(packagePatchHash) : ["lockfileVersion: '9.0'", "patchedDependencies: {}", "importers:", ""].join("\n")
    );
    writeInstalledVersion(directory, OPENCLI_VERSION);
    return directory;
}

describe("the pinned opencli version", () => {
    test("the manifest, package patch, Browser Bridge patch, lockfile and installed package agree", () => {
        assert.deepEqual(opencliRepositoryDrift(root), [], `the repository pins ${OPENCLI_VERSION}, but its OpenCLI metadata disagrees`);
    });

    test("the release retains the package patch for behavior not present upstream", () => {
        const patchFile = path.join(root, opencliPatchFileName(OPENCLI_VERSION));
        assert.ok(existsSync(patchFile));
        assert.equal(parsePatchedDependencies(readWorkspace()).get(opencliPatchKey(OPENCLI_VERSION)), opencliPatchFileName(OPENCLI_VERSION));
    });
});

describe("the repository drift check", () => {
    test("a repository that says the pinned version everywhere has no drift", (t) => {
        assert.deepEqual(opencliRepositoryDrift(consistentRepository(t)), []);
    });

    test("a registered package patch without its file is drift", (t) => {
        const directory = consistentRepository(t, true);
        rmSync(path.join(directory, opencliPatchFileName(OPENCLI_VERSION)));
        assert.deepEqual(
            opencliRepositoryDrift(directory).map((entry) => [entry.file, entry.expected, entry.found]),
            [[opencliPatchFileName(OPENCLI_VERSION), "present", "missing"]]
        );
    });

    test("a repository without the Browser Bridge patch file is drift", (t) => {
        const directory = consistentRepository(t);
        rmSync(path.join(directory, opencliBridgePatchFileName(OPENCLI_VERSION)));
        assert.deepEqual(
            opencliRepositoryDrift(directory).map((entry) => [entry.file, entry.expected, entry.found]),
            [[opencliBridgePatchFileName(OPENCLI_VERSION), "present", "missing"]]
        );
    });

    test("an installed package of another version is drift", (t) => {
        const directory = consistentRepository(t);
        writeInstalledVersion(directory, "0.0.1");
        assert.deepEqual(
            opencliRepositoryDrift(directory).map((entry) => [entry.file, entry.expected, entry.found]),
            [[`runtime/node_modules/${OPENCLI_PACKAGE}`, OPENCLI_VERSION, "0.0.1"]]
        );
    });

    test("a lockfile that installed another patch than the repository holds is drift", (t) => {
        const directory = consistentRepository(t, true);
        writeFileSync(path.join(directory, "pnpm-lock.yaml"), lockfileWithPatchHash("0".repeat(64)));
        const drift = opencliRepositoryDrift(directory);
        assert.equal(drift.length, 1);
        assert.equal(drift[0]?.file, "pnpm-lock.yaml");
        assert.match(drift[0]?.reason ?? "", /different patch/u);
    });
});

describe("the drift check", () => {
    test("a lockfile that installs another patch is drift", () => {
        const drift = opencliVersionDrift({
            manifest: readManifest(),
            workspace: workspaceWithPackagePatch(),
            lockfile: lockfileWithPatchHash("0".repeat(64)),
            patchHash: "a".repeat(64)
        });
        assert.equal(drift.length, 1);
        assert.equal(drift[0]?.file, "pnpm-lock.yaml");
        assert.match(drift[0]?.reason ?? "", /different patch/u);
    });

    test("the lockfile's patched dependencies are read", () => {
        const entries = parseLockfilePatchedDependencies(lockfileWithPatchHash("abc123"));
        assert.equal(entries.size, 1);
        assert.equal(entries.get(opencliPatchKey(OPENCLI_VERSION)), "abc123");
    });

    test("the lockfile's patched dependencies are read from the project document of a multi-document lockfile", () => {
        const lockfile = [
            "---",
            "lockfileVersion: '9.0'",
            "packageManagerDependencies:",
            "  pnpm: 1.0.0",
            "",
            "---",
            lockfileWithPatchHash("def456")
        ].join("\n");
        assert.deepEqual(parseLockfilePatchedDependencies(lockfile), new Map([[opencliPatchKey(OPENCLI_VERSION), "def456"]]));
    });

    test("the repository's own lockfile records the exact OpenCLI package patch", () => {
        const lockfile = readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8");
        const patch = readFileSync(path.join(root, opencliPatchFileName(OPENCLI_VERSION)));
        const patchHash = createHash("sha256").update(patch).digest("hex");
        assert.equal(parseLockfilePatchedDependencies(lockfile).get(opencliPatchKey(OPENCLI_VERSION)), patchHash);
    });

    test("the pinned version is read from the manifest", () => {
        assert.equal(pinnedOpencliVersion(JSON.stringify({ dependencies: { [OPENCLI_PACKAGE]: "9.8.7" } })), "9.8.7");
    });

    test("a manifest that does not pin one exact version is drift", () => {
        for (const declared of ["^2.0.3", "latest", undefined]) {
            const drift = opencliVersionDrift({
                manifest: JSON.stringify({
                    dependencies: declared ? { [OPENCLI_PACKAGE]: declared } : {}
                }),
                workspace: readWorkspace()
            });
            assert.equal(drift.length, 1);
            assert.equal(drift[0]!.file, "runtime/package.json");
            assert.equal(drift[0]!.found, "unpinned");
        }
    });

    test("a workspace that patches another version is drift", () => {
        const drift = opencliVersionDrift({
            manifest: readManifest(),
            workspace: workspaceWithPackagePatch().replace(opencliPatchKey(OPENCLI_VERSION), () => `${OPENCLI_PACKAGE}@0.0.1`)
        });
        assert.equal(drift.length, 1);
        assert.equal(drift[0]!.file, "pnpm-workspace.yaml");
    });

    test("a workspace without a package patch is valid when the lockfile has no stale patch entry", () => {
        const drift = opencliVersionDrift({
            manifest: readManifest(),
            workspace: withoutOpencliPatchEntry(readWorkspace()),
            lockfile: ["lockfileVersion: '9.0'", "patchedDependencies: {}", "importers:", ""].join("\n")
        });
        assert.deepEqual(drift, []);
    });

    test("a lockfile retaining an unregistered OpenCLI package patch is drift", () => {
        const drift = opencliVersionDrift({
            manifest: readManifest(),
            workspace: withoutOpencliPatchEntry(readWorkspace()),
            lockfile: lockfileWithPatchHash("0".repeat(64))
        });
        assert.equal(drift.length, 1);
        assert.equal(drift[0]?.file, "pnpm-lock.yaml");
        assert.match(drift[0]?.reason ?? "", /no longer applies/u);
    });

    test("writing the entry puts the pinned version back", () => {
        const workspace = withOpencliPatchEntry(readWorkspace(), opencliPatchKey(OPENCLI_VERSION), opencliPatchFileName(OPENCLI_VERSION));
        const patched = parsePatchedDependencies(workspace);
        assert.equal(patched.get(opencliPatchKey(OPENCLI_VERSION)), opencliPatchFileName(OPENCLI_VERSION));
        assert.deepEqual(
            patched
                .keys()
                .filter((key) => key.startsWith(OPENCLI_PACKAGE))
                .toArray(),
            [opencliPatchKey(OPENCLI_VERSION)]
        );
    });

    test("writing the entry after a version bump retires the previous version's key and keeps everything else", () => {
        const workspace = [
            "packages:",
            "  - runtime",
            "# Patches AutoDev applies to dependencies.",
            "patchedDependencies:",
            `  '${OPENCLI_PACKAGE}@0.0.1': patches/${OPENCLI_PACKAGE.replaceAll("/", "__")}@0.0.1.patch`,
            "  quota-axi@1.0.0: patches/quota-axi@1.0.0.patch",
            "skills:",
            "  dirs: []",
            ""
        ].join("\n");
        const written = withOpencliPatchEntry(workspace, opencliPatchKey(OPENCLI_VERSION), opencliPatchFileName(OPENCLI_VERSION));
        assert.deepEqual(
            parsePatchedDependencies(written),
            new Map([
                ["quota-axi@1.0.0", "patches/quota-axi@1.0.0.patch"],
                [opencliPatchKey(OPENCLI_VERSION), opencliPatchFileName(OPENCLI_VERSION)]
            ])
        );
        assert.match(written, /^# Patches AutoDev applies to dependencies\.$/mu);
        assert.match(written, /^skills:\n {2}dirs: \[\]$/mu);
        assert.deepEqual(opencliVersionDrift({ manifest: readManifest(), workspace: written }), []);
    });

    test("writing the entry to a workspace with no package patch adds it", () => {
        const workspace = readWorkspace();
        const written = withOpencliPatchEntry(workspace, opencliPatchKey(OPENCLI_VERSION), opencliPatchFileName(OPENCLI_VERSION));
        assert.equal(parsePatchedDependencies(written).get(opencliPatchKey(OPENCLI_VERSION)), opencliPatchFileName(OPENCLI_VERSION));
    });

    test("removing package patch entries preserves other patched dependencies", () => {
        const workspace = [
            "packages:",
            "  - runtime",
            "patchedDependencies:",
            `  '${opencliPatchKey(OPENCLI_VERSION)}': ${opencliPatchFileName(OPENCLI_VERSION)}`,
            "  quota-axi@1.0.0: patches/quota-axi@1.0.0.patch",
            ""
        ].join("\n");
        assert.deepEqual(
            parsePatchedDependencies(withoutOpencliPatchEntry(workspace)),
            new Map([["quota-axi@1.0.0", "patches/quota-axi@1.0.0.patch"]])
        );
    });
});
