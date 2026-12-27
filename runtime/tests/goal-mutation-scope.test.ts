import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { confinedMutationTarget, workspaceRelativeMutationPath } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";

/**
The coverage a check without an explicit narrower one is measured under: the
whole workspace with nothing excluded.
*/
const DEFAULT_COVERAGE = { version: 1 as const, roots: ["."], excluded: [] };
/**
The coverage of a check that leaves its own scratch out of its inputs.
*/
const SCRATCH_COVERAGE = { version: 1 as const, roots: ["."], excluded: [{ path: "tmp", kind: "directory" as const }] };
const BINDING = {
    conversationKey: "1234567890abcdef12345678",
    workspace: "/projects/alpha",
    role: "orchestrator",
    session: "session-alpha"
};
const setInput = chatgptGoalSetInputSchema.parse({
    expectedRevision: 0,
    idempotencyKey: "mutation-scope-set-0001",
    title: "Keep unaffected evidence",
    description: "A scratch-only mutation must not invalidate unrelated checks",
    progressSummary: "Started",
    progressPercent: 10,
    evidence: ["Plan recorded"]
});

/**
A goal with two verified checks: one that leaves scratch out of its inputs
and one that covers the whole workspace.
*/
function goalWithTwoChecks(store: ReturnType<typeof createChatgptGoalStore>, binding = BINDING): { at: (offset: number) => string } {
    store.set(binding, setInput);
    const createdAt = store.get(binding).goal!.createdAt;
    const at = (offset: number) => new Date(Date.parse(createdAt) + offset).toISOString();
    const revision = "a".repeat(64);
    store.recordObservedCheck(binding, {
        source: "gateway_command",
        name: "test",
        outcome: "passed",
        inputRevision: revision,
        inputCoverage: SCRATCH_COVERAGE,
        startedAt: at(1),
        observedAt: at(2)
    });
    store.recordObservedCheck(binding, {
        source: "gateway_command",
        name: "lint",
        outcome: "passed",
        inputRevision: revision,
        inputCoverage: DEFAULT_COVERAGE,
        startedAt: at(3),
        observedAt: at(4)
    });
    return { at };
}

test("a mutation confined to excluded scratch preserves the checks whose coverage excludes it", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-scope-"));
    const directory = path.join(root.path, "goals");
    const store = createChatgptGoalStore(directory);
    const { at } = goalWithTwoChecks(store);

    assert.equal(store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["tmp/scratch.txt"] }), true);
    const goal = store.get(BINDING).goal!;
    assert.deepEqual(
        goal.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", false],
            ["lint", true]
        ],
        "a mutation inside excluded scratch does not reach the check that excludes it"
    );
    assert.deepEqual(goal.lastWorkspaceMutationPaths, ["tmp/scratch.txt"]);

    // The scope survives a restart: the next mutation is compared against it.
    const restarted = createChatgptGoalStore(directory);
    assert.deepEqual(restarted.get(BINDING).goal?.lastWorkspaceMutationPaths, ["tmp/scratch.txt"]);
    assert.equal(restarted.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/other.txt"] }), true);
    assert.deepEqual(
        restarted.get(BINDING).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", false],
            ["lint", true]
        ]
    );
});

test("a shared scratch mutation stays scoped to exact workspace roots", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-shared-mutation-scope-"));
    const sibling = { ...BINDING, conversationKey: "234567890abcdef123456789", session: "session-beta" };
    const nested = {
        ...BINDING,
        conversationKey: "34567890abcdef1234567890",
        workspace: path.join(BINDING.workspace, "nested"),
        session: "session-nested"
    };
    const bindings = [BINDING, sibling, nested];
    const store = createChatgptGoalStore(path.join(root.path, "goals"), { listBindings: () => bindings });
    for (const binding of bindings) goalWithTwoChecks(store, binding);

    store.recordSharedWorkspaceMutation(BINDING.workspace, ["tmp/scratch.txt"]);

    for (const binding of [BINDING, sibling]) {
        assert.deepEqual(
            store.get(binding).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
            [
                ["test", false],
                ["lint", true]
            ],
            "same-root goals preserve evidence whose coverage excludes the changed path"
        );
    }
    assert.deepEqual(
        store.get(nested).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", true],
            ["lint", true]
        ],
        "overlapping roots remain conservative until path translation is proven"
    );
});

test("a mutation without proven paths stays broad and invalidates every check it precedes", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-broad-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { at } = goalWithTwoChecks(store);

    assert.equal(store.recordWorkspaceMutation(BINDING, { observedAt: at(10) }), true);
    assert.deepEqual(
        store.get(BINDING).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", true],
            ["lint", true]
        ]
    );
});

test("a mutation naming an unsafe path stays broad", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-unsafe-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    const { at } = goalWithTwoChecks(store);

    assert.equal(store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["../outside.txt"] }), true);
    assert.deepEqual(
        store.get(BINDING).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", true],
            ["lint", true]
        ],
        "a path that is not a safe workspace-relative path cannot scope a mutation"
    );
    assert.equal(store.get(BINDING).goal?.lastWorkspaceMutationPaths, undefined);
});

test("a check without a comparable coverage is invalidated by a scoped mutation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-uncovered-"));
    const store = createChatgptGoalStore(path.join(root.path, "goals"));
    store.set(BINDING, setInput);
    const createdAt = store.get(BINDING).goal!.createdAt;
    const at = (offset: number) => new Date(Date.parse(createdAt) + offset).toISOString();
    store.recordObservedCheck(BINDING, {
        source: "gateway_command",
        name: "test",
        outcome: "passed",
        startedAt: at(1),
        observedAt: at(2)
    });

    assert.equal(store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["tmp/scratch.txt"] }), true);
    assert.equal(store.get(BINDING).goal?.observedChecks[0]?.stale, true);
});

test("a confined filesystem mutation names one resolved path, and every other mutation stays broad", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-mutation-scope-"));
    const workspace = root.path;
    const physical = realpathSync(workspace);
    mkdirSync(path.join(workspace, "tmp"), { recursive: true });
    writeFileSync(path.join(workspace, "tmp", "scratch.txt"), "scratch");

    // A tool that names one existing file has an effect confined to it.
    assert.equal(confinedMutationTarget(workspace, "write_file", ["tmp/scratch.txt"]), path.join(physical, "tmp", "scratch.txt"));
    assert.equal(confinedMutationTarget(workspace, "edit_file", ["tmp/scratch.txt"]), path.join(physical, "tmp", "scratch.txt"));

    // A tool that creates directories or moves a tree is not confined.
    assert.equal(confinedMutationTarget(workspace, "create_directory", ["tmp/new"]), null);
    assert.equal(confinedMutationTarget(workspace, "move_file", ["tmp/scratch.txt", "tmp/other.txt"]), null);
    assert.equal(confinedMutationTarget(workspace, "copy_file", ["tmp/scratch.txt", "tmp/other.txt"]), null);

    // A parent that does not exist may be created by the tool.
    assert.equal(confinedMutationTarget(workspace, "write_file", ["missing/child.txt"]), null);

    // A link is not the path it names.
    symlinkSync(path.join(workspace, "tmp"), path.join(workspace, "link"));
    assert.equal(confinedMutationTarget(workspace, "write_file", ["link/scratch.txt"]), null);

    // A path outside the workspace is refused.
    assert.equal(confinedMutationTarget(workspace, "write_file", ["../outside.txt"]), null);

    // The relative path is measured against the workspace that observes it.
    assert.equal(workspaceRelativeMutationPath(workspace, path.join(physical, "tmp", "scratch.txt")), "tmp/scratch.txt");
    assert.equal(workspaceRelativeMutationPath(workspace, path.resolve(physical, "../outside.txt")), null);
});
