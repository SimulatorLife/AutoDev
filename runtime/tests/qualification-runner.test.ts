import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runQualification } from "../src/qualification/runner.ts";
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
