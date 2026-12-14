import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { TaskCancelledError } from "cockatiel";

import { browserChecks } from "../src/qualification/checks/browser.ts";
import { runQualification } from "../src/qualification/runner.ts";
import { readQualificationRun } from "../src/qualification/store.ts";
import { passed, type QualificationCheck, type QualificationOutcome } from "../src/qualification/types.ts";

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

test("the ChatGPT web provider is qualified against the canonical registry and contract", async () => {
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
    assert.equal(outcome.status, "passed");
    assert.match(outcome.detail ?? "", /opencli-chatgpt/u);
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
