import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { QUALIFICATION_DIAGNOSTIC_MAX_LENGTH } from "@simulatorlife/autodev-core";
import { TaskCancelledError } from "cockatiel";

import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { browserChecks } from "../src/qualification/checks/browser.ts";
import { configChecks } from "../src/qualification/checks/config.ts";
import { goalChecks } from "../src/qualification/checks/goals.ts";
import { servingReleaseResult } from "../src/qualification/checks/runtime.ts";
import { runQualification } from "../src/qualification/runner.ts";
import { readQualificationRun } from "../src/qualification/store.ts";
import { blocked, passed, type QualificationCheck, type QualificationOutcome } from "../src/qualification/types.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";

/**
Run one check against a throwaway installation, so the journal a run records is
the only state a test leaves behind.
*/
async function runOneCheck(check: QualificationCheck, timeoutMs = 30_000) {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualification-"));
    try {
        return await runQualification({
            codexHome: path.join(root, "codex"),
            home: root,
            stateHome: path.join(root, "state"),
            repositoryRoot: root,
            environment: {},
            checks: [check],
            timeoutMs
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test("a configured ChatGPT web provider is not proof of live MCP reachability", async () => {
    const check = browserChecks.find((entry) => entry.id === "browser.chatgpt_web_provider");
    assert.ok(check, "the ChatGPT web provider carries its own qualification check");
    const outcome = await check.run({
        codexHome: path.join(tmpdir(), "autodev-qualification-codex"),
        home: tmpdir(),
        stateHome: path.join(tmpdir(), "autodev-qualification-state"),
        repositoryRoot: path.resolve(import.meta.dirname, "..", ".."),
        environment: {},
        platform: process.platform,
        generation: "test",
        now: () => new Date()
    });
    assert.equal(outcome.status, "untested");
    assert.match(outcome.detail ?? "", /opencli-chatgpt.*registered with gateway ingress/u);
    assert.match(outcome.detail ?? "", /Live MCP reachability, host acknowledgment and ordinary browser continuation are not observed/u);
});

test("a role's skill qualifies only when its own instructions can be read where the role is sent", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-role-skills-"));
    const home = root.path;
    const codexHome = path.join(home, ".codex");
    const check = configChecks.find(({ id }) => id === "config.role-skills")!;
    const observe = async () =>
        check.run({
            codexHome,
            home,
            stateHome: home,
            repositoryRoot: home,
            environment: {},
            platform: process.platform,
            generation: "test",
            now: () => new Date()
        });
    const absent = await observe();
    assert.equal(absent.status, "blocked");

    mkdirSync(path.join(codexHome, "config"), { recursive: true });
    const roles = { worker: { mcp: [], skills: ["lint", "review"] }, validator: { mcp: [], skills: ["review"] } };
    writeFileSync(path.join(codexHome, "config", "execution-contract.json"), JSON.stringify({ roles }));
    const install = (directory: string, name: string) => {
        const skill = path.join(home, ".agents", "skills", directory);
        mkdirSync(skill, { recursive: true });
        writeFileSync(path.join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: A skill.\n---\n\nSteps.\n`);
    };
    install("lint", "lint");
    const missing = await observe();
    assert.equal(missing.status, "failed");
    assert.match(missing.detail ?? "", /: review \(worker, validator\)\.$/u);

    install("review", "another-skill");
    const mistaken = await observe();
    assert.equal(mistaken.status, "failed", "another skill's file is not this skill's instructions");

    install("review", "review");
    const installed = await observe();
    assert.equal(installed.status, "passed");
    assert.match(installed.detail ?? "", /all 2 skills given to roles can be read\. No agent was asked to use one/u);
});

test("the installed role contracts qualify only when every copy matches the declared roles", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-contracts-"));
    const home = root.path;
    const codexHome = path.join(home, ".codex");
    const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
    const copies = [codexHome, path.join(home, ".autodev")].map((base) => path.join(base, "config", "execution-contract.json"));
    const declared = readFileSync(path.join(repositoryRoot, "config", "execution-contract.json"), "utf8");
    const check = configChecks.find(({ id }) => id === "config.execution-contract")!;
    const observe = async () =>
        check.run({
            codexHome,
            home,
            stateHome: home,
            repositoryRoot,
            environment: {},
            platform: process.platform,
            generation: "test",
            now: () => new Date()
        });
    for (const copy of copies) {
        mkdirSync(path.dirname(copy), { recursive: true });
        // The installer writes another layout of the same contract.
        writeFileSync(copy, JSON.stringify(JSON.parse(declared)));
    }
    const current = await observe();
    assert.equal(current.status, "passed", current.detail);

    const [, second = ""] = copies;
    const changed = JSON.parse(declared) as { roles: Record<string, unknown> };
    delete changed.roles.worker;
    writeFileSync(second, JSON.stringify(changed));
    const drifted = await observe();
    assert.equal(drifted.status, "failed");
    assert.ok(drifted.detail?.includes(second));
    assert.ok(!drifted.detail?.includes(copies[0] ?? ""), "the matching copy is not named");

    rmSync(second);
    assert.equal((await observe()).status, "failed");
});

test("a check that answers synchronously is recorded as the verdict it reached", async () => {
    const run = await runOneCheck({
        id: "test.synchronous",
        area: "config",
        title: "A check that answers without awaiting",
        run: () => passed("answered synchronously")
    });
    const [evidence] = run.checks;
    assert.ok(evidence);
    assert.equal(evidence.status, "passed");
    assert.equal(evidence.detail, "answered synchronously");
    assert.equal(run.status, "passed");
});

test("a check that throws before it answers is recorded as failed rather than dropped", async () => {
    const run = await runOneCheck({
        id: "test.throwing",
        area: "config",
        title: "A check that throws while observing",
        run: () => {
            throw new Error("the check could not observe its capability");
        }
    });
    const [evidence] = run.checks;
    assert.ok(evidence);
    assert.equal(evidence.status, "failed");
    assert.equal(evidence.detail, "the check could not observe its capability");
});

test("a check that never answers is blocked by the timeout", async () => {
    const run = await runOneCheck(
        {
            id: "test.silent",
            area: "config",
            title: "A check that never answers",
            run: () =>
                new Promise<QualificationOutcome>(() => {
                    // The check observes nothing and never settles.
                })
        },
        5
    );
    const [evidence] = run.checks;
    assert.ok(evidence);
    assert.equal(evidence.status, "blocked");
    assert.match(evidence.detail ?? "", /did not answer within 5ms/u);
});

test("an internal TaskCancelledError thrown before timeout is recorded as failed, not blocked", async () => {
    const run = await runOneCheck({
        id: "test.inner-cancellation",
        area: "config",
        title: "A check that surfaces an inner cancellation",
        run: () => {
            throw new TaskCancelledError("inner transport cancelled");
        }
    });
    const [evidence] = run.checks;
    assert.ok(evidence);
    assert.equal(evidence.status, "failed");
    assert.match(evidence.detail ?? "", /inner transport cancelled/u);
});

test("a generation change during a check aborts qualification without publishing mixed evidence", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualification-"));
    const codexHome = path.join(root, "codex");
    const stateHome = path.join(root, "state");
    const generation = path.join(codexHome, ".src-first");
    const replacement = path.join(codexHome, ".src-second");
    const link = path.join(codexHome, "src");
    try {
        mkdirSync(generation, { recursive: true });
        mkdirSync(replacement);
        symlinkSync(generation, link, "junction");
        await assert.rejects(
            runQualification({
                codexHome,
                home: root,
                stateHome,
                repositoryRoot: root,
                environment: {},
                checks: [
                    { id: "test.first", area: "runtime", title: "Before replacement", run: () => passed() },
                    {
                        id: "test.second",
                        area: "runtime",
                        title: "During replacement",
                        run: () => {
                            rmSync(link);
                            symlinkSync(replacement, link, "junction");
                            return passed();
                        }
                    }
                ]
            }),
            /Installed runtime generation changed during qualification/u
        );
        const recorded = readQualificationRun(stateHome);
        assert.equal(recorded.status, "recorded");
        if (recorded.status !== "recorded") throw new Error("Missing journal");
        assert.equal(recorded.run.completedAt, null);
        assert.deepEqual(
            recorded.run.checks.map((check) => check.id),
            ["test.first"]
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("large normal check diagnostics remain readable in the durable qualification journal", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-qualification-bounds-"));
    const stateHome = path.join(root.path, "state");
    const detail = "Evidence. ".repeat(250);
    const remediation = "Inspect. ".repeat(300);
    const run = await runQualification({
        codexHome: path.join(root.path, "codex"),
        home: root.path,
        stateHome,
        repositoryRoot: root.path,
        environment: {},
        checks: [{ id: "test.long_diagnostics", area: "goals", title: "Long diagnostics", run: () => blocked(detail, remediation) }]
    });
    const evidence = run.checks[0]!;
    assert.equal(evidence.status, "blocked");
    for (const field of [evidence.detail, evidence.remediation]) {
        assert.ok(field);
        assert.equal(field.length, QUALIFICATION_DIAGNOSTIC_MAX_LENGTH);
        assert.match(field, /\[truncated\]$/u);
    }
    const recorded = readQualificationRun(stateHome);
    assert.equal(recorded.status, "recorded");
    if (recorded.status !== "recorded") throw new Error("Missing readable journal");
    assert.deepEqual(recorded.run, run);
});

function retainedGoalFixture(root: string) {
    const codexHome = path.join(root, "codex");
    const stateHome = path.join(root, "state");
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    const binding = { conversationKey: "a".repeat(24), role: "orchestrator", workspace: root, session: "qualification-goal-fixture" };
    const goal = store.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "qualification-observations",
            title: "Observe retained checks",
            rawCommand: "/goal Observe retained checks"
        })
    );
    const goalId = goal.goalId;
    assert.ok(goalId);
    const observe = (name: string, outcome: "pending" | "failed") =>
        store.recordObservedCheck(binding, {
            source: "gateway_command",
            name,
            outcome,
            expectedGoalId: goalId
        });
    const check = goalChecks.find((entry) => entry.id === "goals.lifecycle");
    assert.ok(check);
    const qualify = () =>
        runQualification({
            codexHome,
            home: root,
            stateHome,
            repositoryRoot: root,
            environment: {},
            checks: [check],
            resume: false
        });
    return { stateHome, observe, qualify, store };
}

test("retained pending goal observations block settled-evidence qualification", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-qualification-goal-pending-"));
    const { observe, qualify, store } = retainedGoalFixture(root.path);
    assert.equal(observe("pending-validation", "pending"), true);
    const pending = await qualify();
    assert.equal(pending.status, "blocked");
    assert.match(pending.checks[0]?.detail ?? "", /0 failed or interrupted, 1 unfinished/u);
    const record = store.listOperatorGoals()[0]!;
    store.applyOperatorAction({ recordKey: record.recordKey, expectedRevision: record.revision, action: "cancel" });
    const historical = await qualify();
    assert.equal(historical.status, "blocked");
    assert.match(historical.checks[0]?.detail ?? "", /cancelled: 1 goal\(s\), 0 failed check\(s\), 1 unfinished/u);
    assert.match(historical.checks[0]?.detail ?? "", /not whether a goal is continuing now/u);
});

test("retained large outstanding goal evidence remains complete and journal-readable", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-qualification-goal-evidence-"));
    const { stateHome, observe, qualify } = retainedGoalFixture(root.path);
    assert.equal(observe("pending-validation", "pending"), true);
    for (let index = 0; index < 40; index += 1) {
        const name = `validation-${String(index)}-${"a".repeat(60)}`;
        assert.equal(observe(name, "failed"), true);
    }
    const outstanding = await qualify();
    assert.equal(outstanding.status, "failed");
    const recorded = readQualificationRun(stateHome);
    assert.equal(recorded.status, "recorded");
    if (recorded.status !== "recorded") throw new Error("Missing readable journal");
    assert.deepEqual(recorded.run, outstanding);
    assert.match(outstanding.checks[0]?.detail ?? "", /40 failed or interrupted, 1 unfinished/u);
    assert.match(outstanding.checks[0]?.detail ?? "", /open: 1 goal\(s\), 40 failed check\(s\), 1 unfinished/u);
    assert.match(outstanding.checks[0]?.detail ?? "", /not whether a goal is continuing now/u);
});

test("an installed release the Router does not serve fails qualification", () => {
    // Observed 2026-12-31: an install whose Router hand-over timed out still
    // qualified, because the source check and the ingress check each passed.
    assert.equal(servingReleaseResult(".src-new", ".src-new").status, "passed");
    const behind = servingReleaseResult(".src-new", ".src-old");
    assert.equal(behind.status, "failed");
    assert.match(behind.detail ?? "", /still serves \.src-old, not the installed \.src-new/u);
    assert.equal(servingReleaseResult(null, ".src-old").status, "blocked");
    assert.equal(servingReleaseResult(".src-new", null).status, "blocked");
});
