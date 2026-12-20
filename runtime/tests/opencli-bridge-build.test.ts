import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { buildOpencliBridge, extensionRootDevelopmentDependencies, opencliBridgeSource } from "../src/cli/opencli-bridge-build.ts";
import { opencliBridgePatchFileName } from "../src/cli/opencli-version.ts";

const COMMIT = "a".repeat(40);
const VERSION = "1.2.3";
const PNPM = "12.26.0";
const VITEST = "^4.1.0";
const JSDOM = "^29.0.2";
const JSDOM_TYPES = "^27.0.0";
const good = (stdout = "") => ({ status: 0, stdout, stderr: "" });

function fixture(root: string, failStep?: string) {
    const repository = path.join(root, "repo");
    const releases = path.join(root, "releases");
    mkdirSync(path.join(repository, "runtime"), { recursive: true });
    mkdirSync(path.join(repository, "patches"));
    writeFileSync(path.join(repository, "runtime/package.json"), JSON.stringify({ dependencies: { "@jackwener/opencli": VERSION } }));
    writeFileSync(path.join(repository, "package.json"), JSON.stringify({ packageManager: `pnpm@${PNPM}` }));
    const patch = path.join(repository, opencliBridgePatchFileName(VERSION));
    writeFileSync(patch, `# Upstream commit: ${COMMIT}\ndiff --git fixture\n`);
    const calls: string[] = [];
    const run: typeof runCommandSync = (command, arguments_, options) => {
        assert.ok(options?.cwd);
        const cwd = options.cwd;
        const step = `${command} ${arguments_[0]}${arguments_[0] === "run" ? " " + arguments_[1] : ""}`;
        calls.push(step);
        if (step === failStep) return { status: 1, stdout: "", stderr: "fixture failure" };
        if (command === "git" && arguments_[0] === "fetch") {
            assert.equal(arguments_.at(-1), COMMIT);
            assert.equal(arguments_.at(-2), "https://github.com/jackwener/opencli.git");
        }
        if (command === "git" && arguments_[0] === "checkout") {
            mkdirSync(path.join(cwd, "extension"));
            writeFileSync(
                path.join(cwd, "package.json"),
                JSON.stringify({ version: VERSION, devDependencies: { vitest: VITEST, jsdom: JSDOM, "@types/jsdom": JSDOM_TYPES } })
            );
            writeFileSync(path.join(cwd, "extension/package.json"), "{}");
            mkdirSync(path.join(cwd, "extension/src"));
            writeFileSync(path.join(cwd, "extension/src/locator.test.ts"), "import { describe } from 'vitest';\nimport { JSDOM } from 'jsdom';\n");
            writeFileSync(path.join(cwd, "extension/package-lock.json"), "{}");
        }
        if (command === "git" && arguments_[0] === "rev-parse") return good(COMMIT);
        if (command === "git" && arguments_[0] === "apply") {
            assert.equal(readFileSync(arguments_.at(-1)!, "utf8"), readFileSync(patch, "utf8"));
        }
        if (command === "pnpm" && arguments_[0] === "--version") return good(PNPM);
        if (command === "pnpm" && arguments_[0] === "import") writeFileSync(path.join(cwd, "pnpm-lock.yaml"), "lockfile fixture");
        if (command === "pnpm" && arguments_[0] === "add") {
            // The isolated extension build cannot resolve the packages that
            // upstream's root workspace declares, so the build supplies them.
            assert.deepEqual(arguments_, [
                "add",
                "--save-dev",
                "--ignore-scripts",
                `jsdom@${JSDOM}`,
                `@types/jsdom@${JSDOM_TYPES}`,
                `vitest@${VITEST}`
            ]);
        }
        if (command === "pnpm" && arguments_[0] === "install") {
            assert.deepEqual(arguments_, ["install", "--frozen-lockfile", "--ignore-scripts"]);
        }
        if (step === "pnpm run package:release") {
            const output = arguments_.at(-1)!;
            mkdirSync(path.join(output, "dist"), { recursive: true });
            writeFileSync(
                path.join(output, "manifest.json"),
                JSON.stringify({
                    manifest_version: 3,
                    background: { service_worker: "dist/background.js" },
                    permissions: ["webNavigation"],
                    externally_connectable: { matches: ["https://*.web-sandbox.oaiusercontent.com/*"] }
                })
            );
            writeFileSync(path.join(output, "dist/background.js"), 'case "bind-conversation": privateEnrollmentProof');
        }
        return good();
    };
    return { repo: repository, releases, patch, run, calls };
}

test("Browser Bridge builder pins source, applies checked patch, imports lock, and publishes only a complete new release", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-bridge-build-test-"));
    const h = fixture(temporary.path);
    const source = opencliBridgeSource(h.repo);
    const output = buildOpencliBridge(h.repo, h.releases, h.run);
    assert.deepEqual(h.calls, [
        "git init",
        "git fetch",
        "git checkout",
        "git rev-parse",
        "git apply",
        "git apply",
        "pnpm --version",
        "pnpm import",
        "pnpm add",
        "pnpm install",
        "pnpm run typecheck",
        "pnpm run build",
        "pnpm run package:release"
    ]);
    assert.ok(existsSync(path.join(output, "manifest.json")));
    const receipt = JSON.parse(readFileSync(path.join(output, "../build-receipt.json"), "utf8")) as Record<string, unknown>;
    assert.equal(receipt.upstreamCommit, COMMIT);
    assert.equal(receipt.patchSha256, source.patchSha256);
    assert.equal(receipt.packageManager, `pnpm@${PNPM}`);
    assert.deepEqual(receipt.rootDevelopmentDependencies, [`jsdom@${JSDOM}`, `@types/jsdom@${JSDOM_TYPES}`, `vitest@${VITEST}`]);
    assert.equal(readdirSync(h.releases).length, 1);
    assert.throws(() => buildOpencliBridge(h.repo, h.releases, h.run), /Do not overwrite/u);
    assert.ok(existsSync(output));
});

test("Browser Bridge builder never publishes a failed typecheck or an unpinned patch", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-bridge-build-failure-"));
    const h = fixture(temporary.path, "pnpm run typecheck");
    assert.throws(() => buildOpencliBridge(h.repo, h.releases, h.run), /fixture failure/u);
    assert.deepEqual(readdirSync(h.releases), []);
    writeFileSync(h.patch, "unversioned patch");
    assert.throws(() => buildOpencliBridge(h.repo, h.releases, h.run), /immutable upstream source commit/u);
});

test("Browser Bridge builder refuses a release whose bundle lacks the explicit binding capability", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-bridge-build-unqualified-"));
    const h = fixture(temporary.path);
    const unqualified: typeof runCommandSync = (command, arguments_, options) => {
        if (command === "pnpm" && arguments_[0] === "run" && arguments_[1] === "package:release") {
            const output = arguments_.at(-1)!;
            mkdirSync(path.join(output, "dist"), { recursive: true });
            writeFileSync(
                path.join(output, "manifest.json"),
                JSON.stringify({
                    manifest_version: 3,
                    background: { service_worker: "dist/background.js" },
                    permissions: ["webNavigation"],
                    externally_connectable: { matches: ["https://*.web-sandbox.oaiusercontent.com/*"] }
                })
            );
            writeFileSync(path.join(output, "dist/background.js"), "stock upstream bundle");
            return { status: 0, stdout: "", stderr: "" };
        }
        return h.run(command, arguments_, options);
    };
    assert.throws(
        () => buildOpencliBridge(h.repo, h.releases, unqualified),
        /does not implement the explicit conversation binding and private enrollment proof capability/u
    );
    assert.deepEqual(readdirSync(h.releases), []);
});

test("Browser Bridge builder reports the failing command's own diagnostics", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-bridge-build-diagnostics-"));
    const h = fixture(temporary.path, "pnpm run typecheck");
    assert.throws(() => buildOpencliBridge(h.repo, h.releases, h.run), /Command failed \(exit 1\): pnpm run typecheck/u);
    assert.throws(() => buildOpencliBridge(h.repo, h.releases, h.run), /fixture failure/u);
});

test("the extension build supplies exactly the root packages the extension sources import", () => {
    const upstreamRoot = {
        devDependencies: { vitest: "^4.1.0", jsdom: "^29.0.2", "@types/jsdom": "^27.0.0", "@scope/kit": "1.0.0", "side-effect": "2.0.0" }
    };
    const sources = [
        "import { describe } from 'vitest';\nimport { JSDOM } from 'jsdom';",
        "import type { Command } from './protocol';\nimport { readFile } from 'node:fs';\nexport * from \"@scope/kit/sub\";",
        "import {\n  defineConfig,\n} from 'vite';\n/** Frame index (0-based, from 'frames' action) */",
        "export const LABEL = 'not-a-module';\nexport function label(): string {\n  return 'not-a-module';\n}\nexport interface Command {\n  op?: 'not-a-module' | 'list';\n}\nimport 'side-effect';"
    ];
    assert.deepEqual(extensionRootDevelopmentDependencies(sources, { devDependencies: { vite: "^6.0.0" } }, upstreamRoot), [
        "@scope/kit@1.0.0",
        "jsdom@^29.0.2",
        "@types/jsdom@^27.0.0",
        "side-effect@2.0.0",
        "vitest@^4.1.0"
    ]);
    assert.throws(() => extensionRootDevelopmentDependencies(["import x from 'unpinned';"], {}, upstreamRoot), /does not declare unpinned/u);
});
