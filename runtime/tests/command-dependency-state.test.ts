import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runWithDependencyState } from "../src/mcp/command-dependency-state.ts";
import type { CommandDefinition, CommandResult } from "../src/mcp/commands-catalogue.ts";

const install = {
    description: "Install",
    executable: "pnpm",
    args: ["install"],
    parameters: {},
    timeoutMs: 1000,
    executionClass: "dependency_install",
    concurrency: "exclusive"
} satisfies CommandDefinition;
const validation = { ...install, executionClass: "validation", args: ["test"] } satisfies CommandDefinition;

function result(status: "succeeded" | "failed"): CommandResult {
    return {
        commandId: "fixture",
        status,
        exitCode: status === "succeeded" ? 0 : 1,
        durationMs: 1,
        stdout: "",
        stderr: "",
        outputTruncated: false
    };
}

test("failed installation state never prevents pnpm commands from reporting their actual results", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-dependency-state-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, "incomplete");
    const scoped = { workspaces: ["child"] };

    const failed = await runWithDependencyState(root, install, scoped, async (isRepair) => {
        assert.equal(isRepair, false);
        assert.ok(existsSync(marker));
        return result("failed");
    });
    assert.equal(failed.status, "failed");
    assert.ok(existsSync(marker));

    for (const definition of [
        validation,
        ...["build", "format", "lint:fix"].map(
            (script) => ({ ...install, executionClass: "workspace_mutation", args: ["run", script] }) satisfies CommandDefinition
        )
    ]) {
        for (const status of ["succeeded", "failed"] as const) {
            const expected = { ...result(status), stderr: status === "failed" ? "ERR_MODULE_NOT_FOUND" : "" };
            const actual = await runWithDependencyState(root, definition, null, async (isRepair) => {
                assert.equal(isRepair, false);
                assert.ok(existsSync(marker));
                return expected;
            });
            assert.deepEqual(actual, expected);
            assert.ok(existsSync(marker));
        }
    }

    // A filtered retry may repair its own packages, but must neither force
    // a workspace-wide install nor erase uncertainty about other packages.
    const retried = await runWithDependencyState(root, install, scoped, async (isRepair) => {
        assert.equal(isRepair, false);
        assert.ok(existsSync(marker));
        return result("succeeded");
    });
    assert.equal(retried.status, "succeeded");
    assert.ok(existsSync(marker));

    const failedRepair = await runWithDependencyState(root, install, null, async (isRepair) => {
        assert.equal(isRepair, true);
        return result("failed");
    });
    assert.equal(failedRepair.status, "failed");
    assert.ok(existsSync(marker));

    const repaired = await runWithDependencyState(root, install, null, async (isRepair) => {
        assert.equal(isRepair, true);
        assert.ok(existsSync(marker));
        return result("succeeded");
    });
    assert.equal(repaired.status, "succeeded");
    assert.equal(existsSync(marker), false);

    // A successful ordinary install does not introduce recovery state.
    for (const selection of [scoped, null]) {
        const installed = await runWithDependencyState(root, install, selection, async (isRepair) => {
            assert.equal(isRepair, false);
            assert.ok(existsSync(marker));
            return result("succeeded");
        });
        assert.equal(installed.status, "succeeded");
        assert.equal(existsSync(marker), false);
    }
});

test("an interrupted installation leaves durable recovery state without blocking other commands", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-dependency-state-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, "incomplete");
    await assert.rejects(
        runWithDependencyState(root, install, null, () => Promise.reject(new Error("broker stopped"))),
        /broker stopped/u
    );
    assert.ok(existsSync(marker));
    const git = { ...validation, executable: "git", concurrency: "read_only" } satisfies CommandDefinition;
    const build = { ...install, executionClass: "workspace_mutation", args: ["run", "build"] } satisfies CommandDefinition;
    for (const definition of [git, build, validation]) {
        const actual = await runWithDependencyState(root, definition, null, async (isRepair) => {
            assert.equal(isRepair, false);
            return result("succeeded");
        });
        assert.equal(actual.status, "succeeded");
        assert.ok(existsSync(marker));
    }
});

test("a prelaunch refusal does not mark a fresh install incomplete or erase an older interruption", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-dependency-state-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, "incomplete");
    const refused: CommandResult = { ...result("failed"), status: "startup_failure", exitCode: null };
    assert.deepEqual(await runWithDependencyState(root, install, null, async () => refused), refused);
    assert.equal(existsSync(marker), false);
    await assert.rejects(
        runWithDependencyState(root, install, null, async () => {
            throw new Error("interrupted");
        }),
        /interrupted/u
    );
    assert.equal(existsSync(marker), true);
    await runWithDependencyState(root, install, null, async () => refused);
    assert.equal(existsSync(marker), true);
});
