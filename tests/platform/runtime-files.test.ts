import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    computeRepositoryPathsFingerprint,
    doesRuntimeFileMatch,
    doesRuntimeLinkMatch,
    doesSkillLinkMatch,
    linkRuntimeSource,
    linkSkillSource,
    materializeRuntimeFile,
    readRepositoryInstallCache,
    runRulesyncGitignore,
    runtimeTarget,
    writeRepositoryInstallCache
} from "@simulatorlife/autodev-runtime/platform/runtime-files";

import { withTemporaryDirectory } from "../support/test-helpers.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

test("runtime targets preserve relative depth for scripts and source files", () => {
    assert.equal(runtimeTarget("scripts/openlit/apply-patches.sh", "/runtime"), "/runtime/hooks/openlit/apply-patches.sh");
    assert.equal(runtimeTarget("config/execution-contract.json", "/runtime"), "/runtime/config/execution-contract.json");
    for (const platformSource of [
        "runtime/src/platform/host-arch.ts",
        "runtime/src/platform/macos/launchagent.ts",
        "runtime/src/platform/macos/launchd.ts",
        "runtime/src/platform/router-ensure.ts",
        "runtime/src/platform/copilot-ensure.ts",
        "runtime/src/platform/antigravity-ensure.ts",
        "runtime/src/platform/claude-ensure.ts",
        "runtime/src/platform/minimax-ensure.ts",
        "runtime/src/platform/install-state.ts",
        "runtime/src/platform/service-restart.ts",
        "runtime/src/platform/antigravity-settings.ts",
        "runtime/src/platform/dependencies.ts",
        "runtime/src/platform/install-check.ts",
        "runtime/src/platform/install-command.ts",
        "runtime/src/platform/install-materializer.ts",
        "runtime/src/cli/router-status.ts",
        "runtime/src/cli/router-status-client.ts",
        "runtime/src/platform/runtime-files.ts",
        "runtime/src/platform/runtime-reconciliation.ts"
    ]) {
        assert.equal(runtimeTarget(platformSource, "/runtime"), join("/runtime", platformSource.slice("runtime/".length)));
    }
    assert.equal(runtimeTarget("runtime/src/cli/service-restart.ts", "/runtime"), "/runtime/src/cli/service-restart.ts");
    assert.equal(runtimeTarget("runtime/src/control-api/preflight.ts", "/runtime"), "/runtime/src/control-api/preflight.ts");
    assert.equal(runtimeTarget("runtime/src/control-api/request-handler.ts", "/runtime"), "/runtime/src/control-api/request-handler.ts");
    assert.equal(runtimeTarget("runtime/src/control-api/github.ts", "/runtime"), "/runtime/src/control-api/github.ts");
    assert.equal(runtimeTarget("runtime/src/hooks/role-sandbox.ts", "/runtime"), "/runtime/src/hooks/role-sandbox.ts");
    assert.equal(runtimeTarget("runtime/src/providers/opencli.ts", "/runtime"), "/runtime/src/providers/opencli.ts");
    assert.equal(runtimeTarget("runtime/src/xacpx/manager.ts", "/runtime"), "/runtime/src/xacpx/manager.ts");
    assert.equal(runtimeTarget("runtime/src/xacpx/http.ts", "/runtime"), "/runtime/src/xacpx/http.ts");
    for (const mcpSource of ["runtime/src/mcp/mcp-telemetry.ts", "runtime/src/mcp/launcher.ts"]) {
        assert.equal(runtimeTarget(mcpSource, "/runtime"), join("/runtime", mcpSource.slice("runtime/".length)));
    }
});

test("removed standalone Collector implementations are not Runtime sources", () => {
    for (const filePath of ["runtime/src/platform/otel-collector.ts", "runtime/src/platform/otel-provision.ts"]) {
        assert.equal(existsSync(join(repositoryRoot, filePath)), false, `${filePath} must not return as Runtime-owned code`);
    }
});

test("materialization atomically replaces symlinks and applies the requested mode", () =>
    withTemporaryDirectory((directory) => {
        const source = join(directory, "source.ts");
        const target = join(directory, "nested", "target.ts");
        const old = join(directory, "old.ts");
        writeFileSync(source, "new content\n");
        writeFileSync(old, "old content\n");
        mkdirSync(join(directory, "nested"));
        // A broken symlink exercises the lstat/rename path without following it.
        symlinkSync(old, target);
        materializeRuntimeFile(source, target, 0o755);
        assert.equal(lstatSync(target).isSymbolicLink(), false);
        assert.equal(readFileSync(target, "utf8"), "new content\n");
        assert.equal(lstatSync(target).mode & 0o777, 0o755);
    }));

test("runtime matching is content-based and rejects symlink targets", () =>
    withTemporaryDirectory((directory) => {
        const source = join(directory, "source");
        const target = join(directory, "target");
        writeFileSync(source, "same");
        writeFileSync(target, "same");
        assert.equal(doesRuntimeFileMatch(source, target), true);
        writeFileSync(target, "different");
        assert.equal(doesRuntimeFileMatch(source, target), false);
        rmSync(target);
        symlinkSync(source, target);
        assert.equal(readlinkSync(target), source);
        assert.equal(doesRuntimeFileMatch(source, target), false);
    }));

test("runtime links replace files and validate canonical skill directories", () =>
    withTemporaryDirectory((directory) => {
        const source = join(directory, "source");
        const target = join(directory, "target");
        writeFileSync(source, "source");
        writeFileSync(target, "old");
        linkRuntimeSource(source, target);
        assert.equal(doesRuntimeLinkMatch(source, target), true);

        const skill = join(directory, "skill");
        mkdirSync(skill);
        writeFileSync(join(skill, "SKILL.md"), "# skill");
        const skillTarget = join(directory, "skills", "skill");
        linkSkillSource(skill, skillTarget);
        assert.equal(doesSkillLinkMatch(skill, skillTarget), true);
    }));

test("runtime links replace broken symlinks idempotently and refuse non-symlink directories", () =>
    withTemporaryDirectory((directory) => {
        const source = join(directory, "source");
        const target = join(directory, "target");
        writeFileSync(source, "source content");

        // Point to a nonexistent path (broken symlink)
        symlinkSync(join(directory, "nonexistent-source"), target);
        assert.equal(lstatSync(target).isSymbolicLink(), true);

        // First call should replace the broken symlink
        linkRuntimeSource(source, target);
        assert.equal(doesRuntimeLinkMatch(source, target), true);
        assert.equal(readlinkSync(target), source);

        // Second call must be a clean idempotent no-op
        linkRuntimeSource(source, target);
        assert.equal(doesRuntimeLinkMatch(source, target), true);

        // Non-symlink directories must fail closed to protect data
        const directoryTarget = join(directory, "managed-dir");
        mkdirSync(directoryTarget);
        assert.throws(() => linkRuntimeSource(source, directoryTarget), /refusing to replace directory/);
    }));

test("materialization replaces truly broken symlinks cleanly", () =>
    withTemporaryDirectory((directory) => {
        const source = join(directory, "source.ts");
        const target = join(directory, "target.ts");
        writeFileSync(source, "materialized content\n");
        symlinkSync(join(directory, "does-not-exist"), target);
        assert.equal(lstatSync(target).isSymbolicLink(), true);

        materializeRuntimeFile(source, target, 0o644);
        assert.equal(lstatSync(target).isSymbolicLink(), false);
        assert.equal(readFileSync(target, "utf8"), "materialized content\n");
        assert.equal(lstatSync(target).mode & 0o777, 0o644);
    }));

test("materialization is a no-op when target file content and mode already match", () =>
    withTemporaryDirectory((directory) => {
        const source = join(directory, "source.ts");
        const target = join(directory, "target.ts");
        writeFileSync(source, "unchanged content\n");
        materializeRuntimeFile(source, target, 0o644);
        const firstStat = lstatSync(target);

        materializeRuntimeFile(source, target, 0o644);
        const secondStat = lstatSync(target);
        assert.equal(secondStat.ino, firstStat.ino, "matching content and mode must not rewrite the target inode");

        // Changing the mode must trigger a replacement
        materializeRuntimeFile(source, target, 0o755);
        assert.equal(lstatSync(target).mode & 0o777, 0o755);
    }));

test("repo install cache persists across reads and fingerprints detect file modifications", () =>
    withTemporaryDirectory((directory) => {
        mkdirSync(join(directory, ".git"), { recursive: true });
        mkdirSync(join(directory, ".rulesync", "skills", "demo"), {
            recursive: true
        });
        const skillFile = join(directory, ".rulesync", "skills", "demo", "SKILL.md");
        writeFileSync(skillFile, "# demo v1\n");

        const initialFingerprint = computeRepositoryPathsFingerprint(directory, [".rulesync"], ["rulesync:test"]);
        assert.equal(computeRepositoryPathsFingerprint(directory, [".rulesync"], ["rulesync:test"]), initialFingerprint);

        writeRepositoryInstallCache(directory, {
            schema: "autodev-install-cache-v1",
            rulesyncInstallFingerprint: initialFingerprint,
            rulesyncGenerate: initialFingerprint,
            openlitWorkspacesSync: { stamp: "ws-stamp" }
        });
        writeRepositoryInstallCache(directory, {
            schema: "autodev-install-cache-v1",
            rulesyncInstallFingerprint: initialFingerprint,
            rulesyncGenerate: initialFingerprint
        });
        const loaded = readRepositoryInstallCache(directory);
        assert.equal(loaded.rulesyncInstallFingerprint, initialFingerprint);
        assert.equal(loaded.rulesyncGenerate, initialFingerprint);
        assert.deepEqual(loaded.openlitWorkspacesSync, { stamp: "ws-stamp" });

        writeFileSync(skillFile, "# demo v2\n");
        const updatedFingerprint = computeRepositoryPathsFingerprint(directory, [".rulesync"], ["rulesync:test"]);
        assert.notEqual(updatedFingerprint, initialFingerprint);
    }));

test("a failing rulesync run throws with rulesync's own reason and leaves the cache unstamped", () =>
    withTemporaryDirectory((directory) => {
        const bin = join(directory, "node_modules", ".bin");
        mkdirSync(bin, { recursive: true });
        const rulesync = join(bin, "rulesync");
        writeFileSync(rulesync, "#!/bin/sh\necho 'rulesync: .rulesync/rules is unreadable' >&2\nexit 3\n");
        chmodSync(rulesync, 0o755);
        assert.throws(() => runRulesyncGitignore(directory), /exit 3[\s\S]*\.rulesync\/rules is unreadable/u);
        assert.equal(readRepositoryInstallCache(directory).rulesyncGitignore, undefined);
    }));
