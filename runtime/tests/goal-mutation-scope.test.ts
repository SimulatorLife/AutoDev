import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type AttributionScopeInput, didObserveGoalToolChange, goalToolAttempt } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import type { WorkspaceControl } from "../src/mcp/workspace-control.ts";
import { MCP_SERVER_FILESYSTEM } from "../src/shared/tool-names.ts";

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

function mutationScope(workspace: string, goalScope: typeof BINDING, tool: string, arguments_: Record<string, unknown>): AttributionScopeInput {
    return {
        key: "goal-mutation-scope",
        goalScope,
        toolWorkspace: workspace,
        server: MCP_SERVER_FILESYSTEM,
        message: { method: "tools/call", params: { name: tool, arguments: arguments_ } }
    };
}

function workspaceControlFor(goals: ReturnType<typeof createChatgptGoalStore>): WorkspaceControl {
    return {
        list: () => [],
        resolve: (nomination) => nomination,
        get: () => null,
        goals,
        select: (_conversationKey, _role, nomination) => ({ workspace: nomination, session: BINDING.session })
    };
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

test("a new file outside a narrowed coverage's recorded roots counts unless the coverage omits its place", () => {
    const hash = "c".repeat(64);
    const inputCoverage = {
        version: 1 as const,
        // `packages/app` is selected; of `packages/unused` only its own configuration is an input.
        roots: ["package.json", "packages/app", "packages/unused/package.json"],
        excluded: [],
        commandAware: {
            workspaceSelection: ["packages/app"],
            externalRoots: [],
            dependencyClosure: hash,
            toolchainRoots: [],
            enforcedBoundary: hash
        }
    };
    const isStaleAfter = (affectedPath: string) => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-narrowed-"));
        const store = createChatgptGoalStore(path.join(root.path, "goals"));
        store.set(BINDING, setInput);
        const createdAt = Date.parse(store.get(BINDING).goal!.createdAt);
        const at = (offset: number) => new Date(createdAt + offset).toISOString();
        const check = { source: "gateway_command" as const, name: "test", outcome: "passed" as const, inputRevision: hash, inputCoverage };
        store.recordObservedCheck(BINDING, { ...check, startedAt: at(1), observedAt: at(2) });
        store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: [affectedPath] });
        return store.get(BINDING).goal?.observedChecks[0]?.stale;
    };
    for (const omitted of ["packages/unused/src/index.ts", "packages/unused/tests/unit/a.test.ts", "packages/unused/dist/index.js"]) {
        assert.equal(isStaleAfter(omitted), false, omitted);
    }
    for (const input of [
        "packages/app/src/new.ts",
        "packages/unused/package.json",
        "packages/unused/tsconfig.json",
        "packages/unused/presets/base.mjs",
        "packages/unused/src",
        "packages/unused/src/nested/package.json",
        "packages/added/src/index.ts",
        "src/index.ts",
        ".npmrc"
    ]) {
        assert.equal(isStaleAfter(input), true, input);
    }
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

test("filesystem attribution scopes only a single safe file mutation", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-mutation-scope-"));
    const workspace = realpathSync(root.path);
    const binding = { ...BINDING, workspace };
    const store = createChatgptGoalStore(path.join(workspace, "goals"));
    goalWithTwoChecks(store, binding);
    const goalId = store.get(binding).goal!.id;
    const workspaceControl = workspaceControlFor(store);
    const target = path.join(workspace, "tmp", "scratch.txt");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "scratch");

    const writeScope = mutationScope(workspace, binding, "write_file", { path: "tmp/scratch.txt" });
    const attempt = await goalToolAttempt(workspaceControl, writeScope, goalId);
    assert.equal(attempt?.mutation?.affectedTarget, target);
    writeFileSync(target, "changed");
    assert.equal(await didObserveGoalToolChange(workspaceControl, writeScope, { result: {} }, attempt), true);
    assert.deepEqual(
        store.get(binding).goal?.observedChecks.map(({ name, stale }) => [name, stale]),
        [
            ["test", false],
            ["lint", true]
        ],
        "a proven path is translated into the same workspace-relative coverage used by goal evidence"
    );
    assert.deepEqual(store.get(binding).goal?.lastWorkspaceMutationPaths, ["tmp/scratch.txt"]);

    const edit = await goalToolAttempt(workspaceControl, mutationScope(workspace, binding, "edit_file", { path: "tmp/scratch.txt" }), goalId);
    assert.equal(edit?.mutation?.affectedTarget, target);
    symlinkSync(path.join(workspace, "tmp"), path.join(workspace, "link"));
    const unsupportedOrUnsafe = [
        ["create_directory", { path: "tmp/new" }],
        ["move_file", { source: "tmp/scratch.txt", destination: "tmp/other.txt" }],
        ["copy_file", { source: "tmp/scratch.txt", destination: "tmp/other.txt" }],
        ["write_file", { path: "missing/child.txt" }],
        ["write_file", { path: "../outside.txt" }],
        ["write_file", { path: "link/scratch.txt" }]
    ] as const;
    for (const [tool, arguments_] of unsupportedOrUnsafe) {
        const unsafe = await goalToolAttempt(workspaceControl, mutationScope(workspace, binding, tool, arguments_), goalId);
        assert.equal(unsafe?.mutation?.affectedTarget, undefined, `${tool} must not claim a confined mutation path`);
    }
});
