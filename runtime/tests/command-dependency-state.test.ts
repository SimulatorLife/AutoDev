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

test("dependency installation is marked incomplete before launch and requires full recovery after failure", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-dependency-state-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const marker = path.join(root, "incomplete");
    const scoped = { workspaces: ["child"] };

    const failed = await runWithDependencyState(root, "fixture", install, scoped, async (isRepair) => {
        assert.equal(isRepair, false);
        assert.ok(existsSync(marker));
        return result("failed");
    });
    assert.equal(failed.status, "failed");
    assert.ok(existsSync(marker));

    // Reopening the same state from another broker must not run a check or
    // mistake a filtered install for a full repair.
    for (const [definition, selection] of [
        [validation, null],
        [install, scoped]
    ] as const) {
        const blocked = await runWithDependencyState(root, "fixture", definition, selection, () => {
            assert.fail("An incomplete dependency tree must not be used.");
        });
        assert.equal(blocked.status, "startup_failure");
        assert.match(blocked.stderr, /without workspace selectors/u);
    }

    const repaired = await runWithDependencyState(root, "fixture", install, null, async (isRepair) => {
        assert.equal(isRepair, true);
        assert.ok(existsSync(marker));
        return result("succeeded");
    });
    assert.equal(repaired.status, "succeeded");
    assert.equal(existsSync(marker), false);
    assert.equal((await runWithDependencyState(root, "fixture", validation, null, async () => result("succeeded"))).status, "succeeded");
    assert.equal((await runWithDependencyState(root, "fixture", install, scoped, async () => result("succeeded"))).status, "succeeded");
    assert.equal(existsSync(marker), false);
});

test("an interrupted installation leaves a durable marker and does not block unrelated Git commands", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-dependency-state-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    await assert.rejects(
        runWithDependencyState(root, "fixture", install, null, () => Promise.reject(new Error("broker stopped"))),
        /broker stopped/u
    );
    assert.ok(existsSync(path.join(root, "incomplete")));
    const git = { ...validation, executable: "git", concurrency: "read_only" } satisfies CommandDefinition;
    assert.equal((await runWithDependencyState(root, "fixture", git, null, async () => result("succeeded"))).status, "succeeded");
});
