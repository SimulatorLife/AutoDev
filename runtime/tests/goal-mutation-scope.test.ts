import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type AttributionScopeInput, didObserveGoalToolChange, goalToolAttempt } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore, goalRevisionObservationSnapshot } from "../src/mcp/chatgpt-goals.ts";
import type { CommandInputCoverage } from "../src/mcp/commands-catalogue.ts";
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

test("a late mutation inside covered inputs cannot disappear behind a newer excluded mutation", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-late-scope-"));
    const store = createChatgptGoalStore(root.path);
    const { at } = goalWithTwoChecks(store);
    store.recordObservedCheck(BINDING, {
        source: "gateway_command",
        name: "typecheck",
        outcome: "passed",
        inputRevision: "b".repeat(64),
        inputCoverage: SCRATCH_COVERAGE,
        startedAt: at(15),
        observedAt: at(16)
    });
    assert.equal(store.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/scratch.txt"] }), true);
    const restarted = createChatgptGoalStore(root.path);
    assert.equal(restarted.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["src/index.ts"] }), true);
    const goal = restarted.get(BINDING).goal!;
    assert.equal(goal.lastWorkspaceMutationAt, at(20));
    assert.equal(goal.observedChecks.find(({ name }) => name === "test")?.invalidatedAt, at(10));
    assert.equal(goal.observedChecks.find(({ name }) => name === "typecheck")?.stale, false, "the later check did not cover the newer scratch write");
});

test("late command receipts use the same covered mutation evidence as already-recorded checks", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-late-check-"));
    const store = createChatgptGoalStore(root.path);
    const { at } = goalWithTwoChecks(store);
    store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["src/index.ts"] });
    store.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/scratch.txt"] });
    const restarted = createChatgptGoalStore(root.path);
    const record = (name: string, started: number, inputCoverage: CommandInputCoverage = SCRATCH_COVERAGE, isStale = false) =>
        restarted.recordObservedCheck(BINDING, {
            source: "gateway_command",
            name,
            outcome: "passed",
            inputRevision: "b".repeat(64),
            inputCoverage,
            startedAt: at(started),
            observedAt: at(30),
            stale: isStale
        });
    assert.equal(record("late-unaffected", 15), true);
    assert.equal(record("late-covered", 5), true);
    assert.equal(record("late-explicitly-stale", 15, SCRATCH_COVERAGE, true), true);
    assert.equal(record("late-all-inputs", 15, DEFAULT_COVERAGE), true);
    assert.equal(
        restarted.recordObservedCheck(BINDING, {
            source: "gateway_command",
            name: "late-unverified-coverage",
            outcome: "passed",
            inputCoverage: SCRATCH_COVERAGE,
            startedAt: at(15),
            observedAt: at(30)
        }),
        true
    );
    const checks = createChatgptGoalStore(root.path).get(BINDING).goal!.observedChecks;
    assert.partialDeepStrictEqual(
        checks.find(({ name }) => name === "late-unaffected"),
        { stale: false, invalidatedAt: null }
    );
    assert.partialDeepStrictEqual(
        checks.find(({ name }) => name === "late-covered"),
        {
            stale: true,
            invalidatedAt: at(10),
            reobservationRequired: true
        }
    );
    const explicit = checks.find(({ name }) => name === "late-explicitly-stale")!;
    assert.equal(explicit.stale, true);
    assert.equal(explicit.reobservationRequired, undefined);
    assert.partialDeepStrictEqual(
        checks.find(({ name }) => name === "late-all-inputs"),
        {
            stale: true,
            invalidatedAt: at(20),
            reobservationRequired: true
        }
    );
    const unverified = checks.find(({ name }) => name === "late-unverified-coverage")!;
    assert.equal(unverified.stale, true);
    assert.equal(unverified.invalidatedAt, at(20));
    assert.equal(unverified.reobservationRequired, undefined);
});

test("late path history changes the completion observation fence but exact replay does not", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-observation-fence-"));
    const store = createChatgptGoalStore(root.path);
    const { at } = goalWithTwoChecks(store);
    store.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/scratch.txt"] });
    const before = store.get(BINDING).goal!;
    // Both mutations are excluded by the still-fresh check; the other check
    // is already stale. Only the retained history changes, not the checks.
    store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["tmp/older.txt"] });
    const after = store.get(BINDING).goal!;
    assert.deepEqual(after.observedChecks, before.observedChecks);
    assert.equal(after.lastWorkspaceMutationAt, before.lastWorkspaceMutationAt);
    assert.notEqual(goalRevisionObservationSnapshot(after), goalRevisionObservationSnapshot(before));
    const restarted = createChatgptGoalStore(root.path);
    restarted.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["tmp/older.txt"] });
    assert.equal(goalRevisionObservationSnapshot(restarted.get(BINDING).goal!), goalRevisionObservationSnapshot(after));
});

test("shared invalidation receipts cannot forget a covered write when a later excluded write replaces the current scope", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-shared-history-"));
    const options = { listBindings: () => [BINDING] };
    const store = createChatgptGoalStore(root.path, options);
    const { at } = goalWithTwoChecks(store);
    // Shared mutation visibility is an overlay; no goal update saves it yet.
    store.recordSharedWorkspaceMutation(BINDING.workspace, ["src/index.ts"]);
    const first = store.get(BINDING).goal!;
    assert.equal(first.observedChecks.find(({ name }) => name === "test")?.stale, true);
    store.recordSharedWorkspaceMutation(BINDING.workspace, ["tmp/scratch.txt"]);
    const restarted = createChatgptGoalStore(root.path, options).get(BINDING).goal!;
    assert.equal(restarted.observedChecks.find(({ name }) => name === "test")?.stale, true);
    assert.ok(Date.parse(restarted.lastWorkspaceMutationAt!) >= Date.parse(at(1)));
});

test("equal-time scopes combine and bounded history compacts without restoring old covered evidence", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-history-bound-"));
    const store = createChatgptGoalStore(root.path);
    const { at } = goalWithTwoChecks(store);
    store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["tmp/scratch.txt"] });
    store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["src/index.ts"] });
    const tied = store.get(BINDING).goal!;
    assert.deepEqual(tied.lastWorkspaceMutationPaths, ["src/index.ts", "tmp/scratch.txt"]);
    assert.equal(tied.observedChecks.find(({ name }) => name === "test")?.stale, true);
    for (let index = 0; index < 65; index++) {
        store.recordWorkspaceMutation(BINDING, { observedAt: at(20 + index), affectedPaths: [`tmp/entry-${index}`] });
    }
    const restarted = createChatgptGoalStore(root.path).get(BINDING).goal!;
    assert.ok(restarted.workspaceMutationPathHistory!.paths.length <= 64);
    assert.ok(Date.parse(restarted.workspaceMutationPathHistory!.broadAt!) >= Date.parse(at(10)));
    assert.equal(restarted.observedChecks.find(({ name }) => name === "test")?.stale, true);
});

test("shared invalidation byte pressure compacts large scopes without dropping active goal fences", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-ledger-budget-"));
    const bindings = Array.from({ length: 10 }, (_, index) => ({
        ...BINDING,
        conversationKey: index.toString(16).padStart(24, "0"),
        session: `budget-${index}`
    }));
    const options = { listBindings: () => bindings };
    const store = createChatgptGoalStore(root.path, options);
    for (const binding of bindings) goalWithTwoChecks(store, binding);
    const paths = Array.from({ length: 64 }, (_, index) => `tmp/${"x".repeat(480)}-${index}`);
    store.recordSharedWorkspaceMutation(BINDING.workspace, paths);
    const encoded = readFileSync(path.join(root.path, "workspace-invalidations.json"), "utf8");
    assert.ok(Buffer.byteLength(encoded, "utf8") <= 256 * 1024);
    assert.equal(Object.keys(JSON.parse(encoded)).length, bindings.length);
    const restarted = createChatgptGoalStore(root.path, options);
    const checks = bindings.map((binding) => restarted.get(binding).goal!.observedChecks);
    assert.ok(checks.every((entries) => entries.find(({ name }) => name === "lint")?.stale));
    assert.ok(
        checks.some((entries) => entries.find(({ name }) => name === "test")?.stale),
        "pressure safely broadens one or more exact scopes"
    );
});

for (const mode of ["direct", "shared"] as const) {
    test(`a large valid goal retains ${mode} covered mutation evidence when exact path history exceeds its record budget`, () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-record-budget-"));
        const options = { listBindings: () => [BINDING] };
        const store = createChatgptGoalStore(root.path, options);
        store.set(BINDING, setInput);
        const at = (offset: number) => new Date(Date.parse(store.get(BINDING).goal!.createdAt) + offset).toISOString();
        const deep = Array.from({ length: 4 }, () => "x".repeat(100)).join("/");
        const roots = Array.from({ length: 550 }, (_, index) => `src/${deep}/${index}`);
        const scratch = Array.from({ length: 30 }, (_, index) => `tmp/${deep}/${index}`);
        const coverage = { ...SCRATCH_COVERAGE, roots };
        assert.equal(
            store.recordObservedCheck(BINDING, {
                source: "gateway_command",
                name: "test",
                outcome: "passed",
                inputRevision: "a".repeat(64),
                inputCoverage: coverage,
                startedAt: at(1),
                observedAt: at(2)
            }),
            true
        );
        store.recordWorkspaceMutation(BINDING, { observedAt: at(3), affectedPaths: scratch });
        assert.equal(store.get(BINDING).goal!.observedChecks[0]!.stale, false);
        if (mode === "direct") {
            assert.equal(store.recordWorkspaceMutation(BINDING, { observedAt: at(4), affectedPaths: roots.slice(0, 30) }), true);
            assert.equal(store.get(BINDING).goal!.lastWorkspaceMutationAt, at(4));
        } else {
            store.recordSharedWorkspaceMutation(BINDING.workspace, roots.slice(0, 30));
            const overlaid = store.get(BINDING);
            assert.equal(overlaid.goal!.observedChecks[0]!.stale, true);
            store.update(BINDING, {
                expectedRevision: overlaid.revision,
                idempotencyKey: "record-budget-shared-progress",
                progressSummary: "Continue after shared mutation"
            });
        }
        const restarted = createChatgptGoalStore(root.path, options).get(BINDING).goal!;
        assert.ok(Date.parse(restarted.lastWorkspaceMutationAt!) >= Date.parse(at(4)));
        assert.partialDeepStrictEqual(restarted.observedChecks[0], {
            stale: true,
            reobservationRequired: true,
            inputCoverage: coverage
        });
        const filename = readdirSync(root.path).find((name) => /^[0-9a-f]{64}\.json$/u.test(name))!;
        const persisted = readFileSync(path.join(root.path, filename), "utf8");
        assert.ok(Buffer.byteLength(persisted, "utf8") <= 256 * 1024);
    });
}

test("first-generation writers remain legacy-readable until the shared format is activated", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-activation-"));
    const options = { listBindings: () => [BINDING], requireMutationHistoryActivation: true };
    const gateway = createChatgptGoalStore(root.path, options);
    const commands = createChatgptGoalStore(root.path, options);
    const { at } = goalWithTwoChecks(gateway);
    const assertLegacyWire = () => {
        for (const file of readdirSync(root.path)) {
            if (!file.endsWith(".json")) continue;
            const raw = readFileSync(path.join(root.path, file), "utf8");
            assert.ok(!raw.includes('"workspaceMutationPathHistory"') && !raw.includes('"pathHistory"'), file);
        }
    };
    gateway.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["src/input.ts"] });
    gateway.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/scratch.txt"] });
    commands.recordSharedWorkspaceMutation(BINDING.workspace, ["src/shared.ts"]);
    commands.recordSharedWorkspaceMutation(BINDING.workspace, ["tmp/extra.txt"]);
    const before = gateway.get(BINDING);
    gateway.update(BINDING, { expectedRevision: before.revision, idempotencyKey: "activation-mixed-progress", progressSummary: "Mixed generation" });
    assertLegacyWire();
    assert.ok(gateway.get(BINDING).goal!.observedChecks.every(({ stale }) => stale));

    // Both independently constructed services must see the activation without restarting.
    gateway.activateMutationHistory();
    const later = Date.now() + 100;
    commands.recordWorkspaceMutation(BINDING, { observedAt: new Date(later).toISOString(), affectedPaths: ["src/new.ts"] });
    gateway.recordWorkspaceMutation(BINDING, { observedAt: new Date(later + 10).toISOString(), affectedPaths: ["tmp/new.txt"] });
    assert.ok(createChatgptGoalStore(root.path, options).get(BINDING).goal!.workspaceMutationPathHistory);

    // A failed downgrade must not silently deactivate the writer format.
    const settle = commands.beginWorkspaceCommand(BINDING.workspace);
    assert.throws(() => gateway.compactMutationHistoryForLegacyReaders(), /workspace commands are unsettled/u);
    assert.ok(commands.get(BINDING).goal!.workspaceMutationPathHistory);
    settle({ mayHaveChanged: false, cleanupVerified: true });
    gateway.compactMutationHistoryForLegacyReaders();
    assertLegacyWire();
    commands.recordWorkspaceMutation(BINDING, { observedAt: new Date(later + 20).toISOString(), affectedPaths: ["src/after.ts"] });
    gateway.recordWorkspaceMutation(BINDING, { observedAt: new Date(later + 30).toISOString(), affectedPaths: ["tmp/after.txt"] });
    assertLegacyWire();
});

test("interrupted deactivation conservatively reads and completes the still-rich on-disk projection", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-format-interrupted-"));
    const options = { listBindings: () => [BINDING], requireMutationHistoryActivation: true };
    const store = createChatgptGoalStore(root.path, options);
    const { at } = goalWithTwoChecks(store);
    store.activateMutationHistory();
    store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["src/one.ts"] });
    store.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/two.txt"] });
    const filename = readdirSync(root.path).find((name) => /^[0-9a-f]{64}\.json$/u.test(name))!;
    const record = path.join(root.path, filename);
    const marker = path.join(root.path, "mutation-format.json");
    assert.ok(readFileSync(record, "utf8").includes('"workspaceMutationPathHistory"'));
    // A process died after fencing new writers but before projecting its first record.
    writeFileSync(marker, '"legacy"', { mode: 0o600 });
    const restarted = createChatgptGoalStore(root.path, options);
    assert.equal(restarted.get(BINDING).goal?.workspaceMutationPathHistory, undefined);
    assert.ok(restarted.get(BINDING).goal?.observedChecks.every(({ stale }) => stale));
    assert.ok(readFileSync(record, "utf8").includes('"workspaceMutationPathHistory"'));
    assert.equal(restarted.compactMutationHistoryForLegacyReaders().records, 1);
    assert.ok(!readFileSync(record, "utf8").includes('"workspaceMutationPathHistory"'));
    assert.deepEqual(restarted.compactMutationHistoryForLegacyReaders(), { records: 0, fences: 0 });
    writeFileSync(marker, '"unrecognized-format"', { mode: 0o600 });
    assert.throws(() => restarted.activateMutationHistory(), /format marker is invalid/u);
    assert.throws(() => restarted.recordWorkspaceMutation(BINDING), /format marker is invalid/u);
});

test("legacy rollback projection conservatively retains both direct and shared mutation evidence", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-mutation-legacy-projection-"));
    const sibling = { ...BINDING, conversationKey: "234567890abcdef123456789", session: "session-beta" };
    const options = { listBindings: () => [BINDING, sibling] };
    const store = createChatgptGoalStore(root.path, options);
    const { at } = goalWithTwoChecks(store);
    goalWithTwoChecks(store, sibling);
    store.recordObservedCheck(BINDING, {
        source: "gateway_command",
        name: "typecheck",
        outcome: "passed",
        inputRevision: "b".repeat(64),
        inputCoverage: SCRATCH_COVERAGE,
        startedAt: at(15),
        observedAt: at(16)
    });
    store.recordWorkspaceMutation(BINDING, { observedAt: at(20), affectedPaths: ["tmp/late.txt"] });
    store.recordWorkspaceMutation(BINDING, { observedAt: at(10), affectedPaths: ["src/index.ts"] });
    const direct = store.get(BINDING).goal!;
    assert.ok(direct.workspaceMutationPathHistory);
    assert.equal(direct.observedChecks.find(({ name }) => name === "typecheck")?.stale, false);
    store.recordSharedWorkspaceMutation(sibling.workspace, ["src/other.ts"]);
    assert.ok(store.get(sibling).goal?.observedChecks.every(({ stale }) => stale));
    store.recordSharedWorkspaceMutation(sibling.workspace, ["tmp/scratch.txt"]);
    const settle = store.beginWorkspaceCommand(BINDING.workspace);
    assert.throws(() => store.compactMutationHistoryForLegacyReaders(), /workspace commands are unsettled/u);
    settle({ mayHaveChanged: false, cleanupVerified: true });
    const projected = store.compactMutationHistoryForLegacyReaders();
    assert.ok(projected.records >= 1);
    assert.equal(projected.fences, 2);
    const restarted = createChatgptGoalStore(root.path, options);
    for (const binding of [BINDING, sibling]) {
        const goal = restarted.get(binding).goal!;
        assert.equal(goal.workspaceMutationPathHistory, undefined);
        assert.ok(goal.observedChecks.every(({ stale }) => stale));
    }
    for (const file of readdirSync(root.path)) {
        if (!file.endsWith(".json")) continue;
        const raw = readFileSync(path.join(root.path, file), "utf8");
        assert.ok(!raw.includes('"workspaceMutationPathHistory"') && !raw.includes('"pathHistory"'));
    }
    assert.deepEqual(restarted.compactMutationHistoryForLegacyReaders(), { records: 0, fences: 0 });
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
