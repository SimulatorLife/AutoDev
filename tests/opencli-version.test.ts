import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
    withOpencliPatchEntry
} from "@simulatorlife/autodev-runtime/cli/opencli-version";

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

function writeInstalledVersion(directory: string, version: string): void {
    const packageRoot = path.join(directory, "runtime", "node_modules", ...OPENCLI_PACKAGE.split("/"));
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: OPENCLI_PACKAGE, version }));
}

/**
A repository whose every statement about opencli says the pinned version:
manifest, workspace patch key, patch file, lockfile and installed package.
*/
function consistentRepository(t: TestContext): string {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-opencli-version-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(path.join(directory, "runtime"));
    writeFileSync(path.join(directory, "runtime", "package.json"), JSON.stringify({ dependencies: { [OPENCLI_PACKAGE]: OPENCLI_VERSION } }));
    writeFileSync(
        path.join(directory, "pnpm-workspace.yaml"),
        [
            "packages:",
            "  - runtime",
            "patchedDependencies:",
            `  '${opencliPatchKey(OPENCLI_VERSION)}': ${opencliPatchFileName(OPENCLI_VERSION)}`,
            ""
        ].join("\n")
    );
    mkdirSync(path.join(directory, "patches"));
    writeFileSync(path.join(directory, opencliPatchFileName(OPENCLI_VERSION)), FIXTURE_PATCH);
    writeFileSync(path.join(directory, opencliBridgePatchFileName(OPENCLI_VERSION)), FIXTURE_PATCH);
    writeFileSync(path.join(directory, "pnpm-lock.yaml"), lockfileWithPatchHash(createHash("sha256").update(FIXTURE_PATCH).digest("hex")));
    writeInstalledVersion(directory, OPENCLI_VERSION);
    return directory;
}

describe("the pinned opencli version", () => {
    test("the repository's manifest, patch key, patch file, lockfile and installed package agree", () => {
        assert.deepEqual(
            opencliRepositoryDrift(root),
            [],
            `the repository pins ${OPENCLI_VERSION} in ${opencliPatchKey(OPENCLI_VERSION)}, but the files disagree`
        );
    });

    test("every file the patch touches is one the installed package has", () => {
        const patch = readFileSync(path.join(root, opencliPatchFileName(OPENCLI_VERSION)), "utf8");
        const targets = Array.from(patch.matchAll(/^\+\+\+ b\/(.+)$/gmu), (match) => match[1]!);
        assert.ok(targets.length > 0, "the patch names no files");
        const packageRoot = path.join(root, "runtime", "node_modules", ...OPENCLI_PACKAGE.split("/"));
        if (!existsSync(packageRoot)) return;
        for (const target of targets)
            assert.ok(existsSync(path.join(packageRoot, target)), `the patch touches ${target}, which the installed package does not have`);
    });
});

describe("the repository drift check", () => {
    test("a repository that says the pinned version everywhere has no drift", (t) => {
        assert.deepEqual(opencliRepositoryDrift(consistentRepository(t)), []);
    });

    test("a repository without the patch file is drift", (t) => {
        const directory = consistentRepository(t);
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
        const directory = consistentRepository(t);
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
            workspace: readWorkspace(),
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

    test("the repository's own lockfile records the pinned patch", () => {
        const lockfile = readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8");
        assert.match(parseLockfilePatchedDependencies(lockfile).get(opencliPatchKey(OPENCLI_VERSION)) ?? "", /^[\da-f]{64}$/u);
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
            workspace: readWorkspace().replace(opencliPatchKey(OPENCLI_VERSION), () => `${OPENCLI_PACKAGE}@0.0.1`)
        });
        assert.equal(drift.length, 1);
        assert.equal(drift[0]!.file, "pnpm-workspace.yaml");
    });

    test("a workspace that patches no version at all is drift", () => {
        const workspace = readWorkspace()
            .split("\n")
            .filter((line) => !line.includes(`${OPENCLI_PACKAGE}@`))
            .join("\n");
        const drift = opencliVersionDrift({
            manifest: readManifest(),
            workspace
        });
        assert.equal(drift.length, 1);
        assert.match(drift[0]!.reason, /patches no version/u);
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

    test("writing the entry to the repository's own workspace changes nothing", () => {
        const workspace = readWorkspace();
        assert.equal(withOpencliPatchEntry(workspace, opencliPatchKey(OPENCLI_VERSION), opencliPatchFileName(OPENCLI_VERSION)), workspace);
    });
});
