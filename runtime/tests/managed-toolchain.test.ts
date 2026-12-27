import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { preflightManagedToolchain } from "../src/platform/toolchain-preflight.ts";
import { findPnpmGlobalBinary, managedToolchainPath, pnpmHome as resolvePnpmHome, resolveManagedToolchain } from "../src/shared/managed-toolchain.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function fixture(pnpmVersion = "12.26.0"): { home: string; pnpmHome: string; runHome: string; dispose(): void } {
    const prefix = path.join(tmpdir(), "autodev-toolchain-");
    const root = realpathSync(mkdtempSync(prefix));
    const pnpmHome = path.join(root, "pnpm");
    mkdirSync(path.join(pnpmHome, "bin"), { recursive: true });
    for (const tool of ["pnpm", "pnpx"]) {
        writeFileSync(path.join(pnpmHome, "bin", tool), `#!/bin/sh\necho ${pnpmVersion}\n`, { mode: 0o755 });
    }
    // Globally installed CLIs in the same directory must not reach agents.
    writeFileSync(path.join(pnpmHome, "bin", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(path.join(pnpmHome, "bin", "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return { home: root, pnpmHome, runHome: path.join(root, "autodev"), dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test("agents get exactly the Runtime's Node and the operator's pnpm, never other global CLIs", () => {
    const { home, pnpmHome, runHome, dispose } = fixture();
    try {
        const environment = { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome, PATH: "/usr/bin:/bin" };
        const toolchain = resolveManagedToolchain(environment, "prepare");
        assert.ok(toolchain.binDirectory);
        assert.deepEqual(new Set(readdirSync(toolchain.binDirectory)), new Set(["node", "pnpm", "pnpx"]));
        // Node is the Runtime's own binary, not the pnpm home's copy.
        assert.equal(readlinkSync(path.join(toolchain.binDirectory, "node")), realpathSync(process.execPath));
        assert.equal(readlinkSync(path.join(toolchain.binDirectory, "pnpm")), path.join(pnpmHome, "bin", "pnpm"));

        const searchPath = managedToolchainPath(environment).split(path.delimiter);
        assert.deepEqual(searchPath, [toolchain.binDirectory, "/usr/bin", "/bin"]);
        // Publishing is idempotent and content-addressed.
        assert.equal(resolveManagedToolchain(environment, "prepare").binDirectory, toolchain.binDirectory);
        assert.deepEqual(
            readdirSync(path.join(runHome, "run", "toolchain")).filter((name) => name.startsWith(".staging-")),
            []
        );
    } finally {
        dispose();
    }
});

test("without pnpm the Runtime's Node still leads PATH and preflight names the fix", () => {
    const { home, runHome, dispose } = fixture();
    try {
        const environment = { HOME: home, PNPM_HOME: path.join(home, "missing"), AUTODEV_HOME: runHome, PATH: "/usr/bin" };
        assert.equal(resolveManagedToolchain(environment, "prepare").binDirectory, null);
        assert.equal(managedToolchainPath(environment).split(path.delimiter)[0], path.dirname(realpathSync(process.execPath)));
        const report = preflightManagedToolchain(REPO_ROOT, environment, "observe");
        assert.equal(report.pnpm.path, null);
        assert.ok(report.problems.some((problem) => /pnpm is not installed.*install pnpm/u.test(problem)));
    } finally {
        dispose();
    }
});

test("preflight reports a pnpm that differs from packageManager with the exact fix", () => {
    const { home, pnpmHome, runHome, dispose } = fixture("9.0.0");
    try {
        const report = preflightManagedToolchain(REPO_ROOT, { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome }, "prepare");
        assert.equal(report.pnpm.version, "9.0.0");
        assert.ok(report.pnpm.required);
        assert.ok(report.problems.some((problem) => problem.includes(`pnpm self-update ${report.pnpm.required}`)));
    } finally {
        dispose();
    }
});

test("a matching toolchain passes preflight", () => {
    const required = (JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { packageManager: string }).packageManager.replace(
        /^pnpm@/u,
        ""
    );
    const { home, pnpmHome, runHome, dispose } = fixture(required);
    try {
        const report = preflightManagedToolchain(REPO_ROOT, { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome }, "prepare");
        assert.deepEqual(report.problems, []);
        assert.equal(report.pnpm.version, required);
    } finally {
        dispose();
    }
});

test("observing toolchain preflight does not create a missing curated directory", () => {
    const { home, pnpmHome, runHome, dispose } = fixture();
    try {
        const environment = { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome, PATH: "/usr/bin:/bin" };
        const untouched = preflightManagedToolchain(REPO_ROOT, environment, "observe");
        assert.equal(untouched.binDirectory, null);
        assert.equal(existsSync(runHome), false, "observe does not publish even a parent directory");
        assert.ok(untouched.problems.some((problem) => problem.includes("toolchain directory is missing")));
        const prepared = resolveManagedToolchain(environment, "prepare");
        assert.ok(prepared.binDirectory);
        assert.equal(preflightManagedToolchain(REPO_ROOT, environment, "observe").binDirectory, prepared.binDirectory);
        assert.equal(managedToolchainPath(environment).split(path.delimiter)[0], prepared.binDirectory);
    } finally {
        dispose();
    }
});

test("neither observed nor prepared toolchains admit extra executable entries", () => {
    const { home, pnpmHome, runHome, dispose } = fixture();
    try {
        const environment = { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome, PATH: "/usr/bin:/bin" };
        const prepared = resolveManagedToolchain(environment, "prepare");
        assert.ok(prepared.binDirectory);
        const extra = path.join(prepared.binDirectory, "unreviewed");
        writeFileSync(extra, "untouched");
        assert.equal(resolveManagedToolchain(environment, "observe").binDirectory, null);
        assert.equal(resolveManagedToolchain(environment, "prepare").binDirectory, null, "prepare must not accept extra tools");
        assert.equal(readFileSync(extra, "utf8"), "untouched", "neither mode removes unrelated files");
        rmSync(extra);
        assert.equal(resolveManagedToolchain(environment, "observe").binDirectory, prepared.binDirectory);
    } finally {
        dispose();
    }
});

test("a formerly prepared generation cannot hide removed or replaced executable links", () => {
    const { home, pnpmHome, runHome, dispose } = fixture();
    try {
        const environment = { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome, PATH: "/usr/bin:/bin" };
        const prepared = resolveManagedToolchain(environment, "prepare");
        assert.ok(prepared.binDirectory);
        const pnpm = path.join(prepared.binDirectory, "pnpm");
        rmSync(pnpm);
        assert.equal(resolveManagedToolchain(environment, "observe").binDirectory, null, "prior in-memory success cannot hide missing links");
        assert.equal(existsSync(pnpm), false);
        symlinkSync(path.join(pnpmHome, "bin", "pnpx"), pnpm);
        assert.equal(resolveManagedToolchain(environment, "observe").binDirectory, null);
        assert.equal(readlinkSync(pnpm), path.join(pnpmHome, "bin", "pnpx"), "observe does not repair drifted links");
        rmSync(path.dirname(prepared.binDirectory), { recursive: true });
        assert.equal(resolveManagedToolchain(environment, "observe").binDirectory, null);
        assert.equal(resolveManagedToolchain(environment, "prepare").binDirectory, prepared.binDirectory);
    } finally {
        dispose();
    }
});

test("observe and prepare refuse a redirected curated root without touching its target", () => {
    const { home, pnpmHome, runHome, dispose } = fixture();
    try {
        const environment = { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome, PATH: "/usr/bin:/bin" };
        const curatedRoot = path.join(runHome, "run", "toolchain");
        mkdirSync(path.dirname(curatedRoot), { recursive: true });
        const redirected = path.join(home, "redirected");
        mkdirSync(redirected);
        writeFileSync(path.join(redirected, "marker"), "untouched");
        symlinkSync(redirected, curatedRoot, "junction");
        assert.equal(resolveManagedToolchain(environment, "observe").binDirectory, null);
        assert.deepEqual(readdirSync(redirected), ["marker"]);
        assert.equal(resolveManagedToolchain(environment, "prepare").binDirectory, null);
        assert.deepEqual(readdirSync(redirected), ["marker"]);
    } finally {
        dispose();
    }
});

test("pnpmHome and findPnpmGlobalBinary support platform defaults, PNPM_HOME overrides, and standalone layouts", () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-pnpm-layout-"));
    const root = realpathSync(rawRoot);
    try {
        const defaultHome = resolvePnpmHome({}, root);
        assert.equal(
            defaultHome,
            path.join(
                root,
                process.platform === "darwin" ? "Library/pnpm" : process.platform === "win32" ? "AppData/Local/pnpm" : ".local/share/pnpm"
            )
        );
        const custom = path.join(root, "custom-pnpm");
        assert.equal(resolvePnpmHome({ PNPM_HOME: custom }, root), custom);
        mkdirSync(custom, { recursive: true });
        const standalone = path.join(custom, "pnpm");
        writeFileSync(standalone, "#!/bin/sh\necho 12.26.0\n", { mode: 0o755 });
        assert.equal(findPnpmGlobalBinary("pnpm", root, { HOME: root, PNPM_HOME: custom }), standalone);
        // bin/pnpm takes precedence over standalone pnpm when both exist.
        mkdirSync(path.join(custom, "bin"), { recursive: true });
        const shimmed = path.join(custom, "bin", "pnpm");
        writeFileSync(shimmed, "#!/bin/sh\necho 12.26.0\n", { mode: 0o755 });
        assert.equal(findPnpmGlobalBinary("pnpm", root, { HOME: root, PNPM_HOME: custom }), shimmed);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
