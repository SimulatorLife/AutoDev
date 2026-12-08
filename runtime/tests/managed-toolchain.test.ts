import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { inspectManagedToolchain } from "../src/platform/toolchain-preflight.ts";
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
        const toolchain = resolveManagedToolchain(environment);
        assert.ok(toolchain.binDirectory);
        assert.deepEqual(new Set(readdirSync(toolchain.binDirectory)), new Set(["node", "pnpm", "pnpx"]));
        // Node is the Runtime's own binary, not the pnpm home's copy.
        assert.equal(readlinkSync(path.join(toolchain.binDirectory, "node")), realpathSync(process.execPath));
        assert.equal(readlinkSync(path.join(toolchain.binDirectory, "pnpm")), path.join(pnpmHome, "bin", "pnpm"));

        const searchPath = managedToolchainPath(environment).split(path.delimiter);
        assert.deepEqual(searchPath, [toolchain.binDirectory, "/usr/bin", "/bin"]);
        // Publishing is idempotent and content-addressed.
        assert.equal(resolveManagedToolchain(environment).binDirectory, toolchain.binDirectory);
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
        assert.equal(resolveManagedToolchain(environment).binDirectory, null);
        assert.equal(managedToolchainPath(environment).split(path.delimiter)[0], path.dirname(realpathSync(process.execPath)));
        const report = inspectManagedToolchain(REPO_ROOT, environment);
        assert.equal(report.pnpm.path, null);
        assert.ok(report.problems.some((problem) => /pnpm is not installed.*install pnpm/u.test(problem)));
    } finally {
        dispose();
    }
});

test("preflight reports a pnpm that differs from packageManager with the exact fix", () => {
    const { home, pnpmHome, runHome, dispose } = fixture("9.0.0");
    try {
        const report = inspectManagedToolchain(REPO_ROOT, { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome });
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
        const report = inspectManagedToolchain(REPO_ROOT, { HOME: home, PNPM_HOME: pnpmHome, AUTODEV_HOME: runHome });
        assert.deepEqual(report.problems, []);
        assert.equal(report.pnpm.version, required);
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
