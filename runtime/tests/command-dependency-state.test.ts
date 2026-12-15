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

test("a failed dependency install leaves a marker but does not block validation commands", async (t) => {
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

    // A check can report whether the dependencies it needs are available.
    // Its result does not erase the marker that protects later installs.
    const checked = await runWithDependencyState(root, "fixture", validation, null, async (isRepair) => {
        assert.equal(isRepair, false);
        assert.ok(existsSync(marker));
        return result("succeeded");
    });
    assert.equal(checked.status, "succeeded");
    assert.ok(existsSync(marker));

    // A broken dependency still produces the package manager's actual failure.
    const broken = await runWithDependencyState(root, "fixture", validation, null, async () => ({
        ...result("failed"),
        stderr: "ERR_MODULE_NOT_FOUND"
    }));
    assert.equal(broken.status, "failed");
    assert.match(broken.stderr, /ERR_MODULE_NOT_FOUND/u);
    assert.ok(existsSync(marker));

    // A filtered install or a workspace mutation cannot treat that check as
    // proof that the entire dependency tree is ready.
    const blocked = await runWithDependencyState(root, "fixture", install, scoped, () => {
        assert.fail("A filtered install cannot repair the whole dependency tree.");
    });
    assert.equal(blocked.status, "startup_failure");
    assert.match(blocked.stderr, /without workspace selectors/u);
    assert.ok(existsSync(marker));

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
