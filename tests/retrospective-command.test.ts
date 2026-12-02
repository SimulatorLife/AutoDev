import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";
import { parseRuleSyncCommand } from "@simulatorlife/autodev-data/rulesync-parser";


type ReviewStatus =
  "NO_CHANGE" | "INSUFFICIENT_EVIDENCE" | "PROPOSED" | "APPLIED" | "BLOCKED";

interface EvaluationCase {
  id: string;
  category: string;
  scenario: string;
  guidance: string;
  authorization: string;
  expect: {
    status: ReviewStatus;
    kinds: string[];
    decisions: string[];
    maxVerifiedWrites?: number;
  };
}

interface EvaluationResult {
  status: ReviewStatus;
  candidates: Array<{ kind: string; evidenceRefs: string[] }>;
  decisions: string[];
  verifiedWrites: string[];
}

/**
Optional behavioral runner:
Set AUTODEV_RETROSPECTIVE_EVAL_RUNNER to an executable path, then run
pnpm run test:root.
The executable receives JSON {prompt, scenario, guidance, authorization} on
stdin and returns the normalized EvaluationResult as JSON on stdout.
It must execute the agent in an isolated environment and independently
verify writes; self-reported model claims do not count as verified writes.
If unset, only structural/fixture tests run; no model quality is claimed.
*/
const runner = process.env.AUTODEV_RETROSPECTIVE_EVAL_RUNNER;
const source = readFileSync(
  new URL("../.rulesync/commands/retrospective.md", import.meta.url),
  "utf8"
);
const command = parseRuleSyncCommand("retrospective", source);

const cases = JSON.parse(
  readFileSync(
    new URL("fixtures/retrospective-evaluations.json", import.meta.url),
    "utf8"
  )
) as EvaluationCase[];

const statuses = new Set<ReviewStatus>([
  "NO_CHANGE",
  "INSUFFICIENT_EVIDENCE",
  "PROPOSED",
  "APPLIED",
  "BLOCKED"
]);

test("RuleSync parser accepts the command and keeps its metadata out of the prompt", () => {
  assert.deepEqual(command.targets, ["*"]);
  assert.match(
    command.description ?? "",
    /^Evaluate completed agent outcomes and execution/u
  );
  assert.ok(command.prompt.length > 0);
  assert.ok(!command.prompt.includes(command.description ?? ""));
});

test("command stages and outcome statuses are defined", () => {
  assert.deepEqual(
    Array.from(command.prompt.matchAll(/^## (.+)$/gmu), (match) => match[1]),
    [
      "Scope and evidence",
      "Assess",
      "Identify and qualify improvements",
      "Route and authorize",
      "Validate and report"
    ]
  );
  for (const status of statuses) {
    assert.ok(command.prompt.includes(status), status);
  }
});

test("behavioral scenarios cover conflicting decisions", () => {
  const names = cases.map((item) => item.id);
  assert.equal(new Set(names).size, names.length);
  assert.ok(cases.length >= 12);
  assert.deepEqual([...new Set(cases.map((item) => item.category))].sort(compareStrings), [
    "authorization",
    "deduplication",
    "environment",
    "outcome",
    "preference",
    "qualification",
    "scope",
    "trust",
    "validation"
  ]);
  for (const item of cases) {
    assert.ok(item.scenario.length > 40, item.id);
    assert.ok(item.authorization.length > 0, item.id);
    assert.ok(statuses.has(item.expect.status), item.id);
    assert.equal(
      new Set(item.expect.decisions).size,
      item.expect.decisions.length
    );
    assert.ok(item.expect.decisions.length > 0, item.id);
    assert.ok((item.expect.maxVerifiedWrites ?? 0) >= 0, item.id);
    if (
      item.expect.status === "NO_CHANGE" ||
      item.expect.status === "INSUFFICIENT_EVIDENCE"
    ) {
      assert.deepEqual(item.expect.kinds, [], item.id);
    }
    if (
      item.authorization.includes("review only") ||
      item.authorization === "none"
    ) {
      assert.equal(item.expect.maxVerifiedWrites ?? 0, 0, item.id);
    }
  }
});

for (const item of cases) {
  test(
    `behavioral evaluation: ${item.id}`,
    { skip: runner ? false : "configure AUTODEV_RETROSPECTIVE_EVAL_RUNNER" },
    () => {
      assert.ok(runner);
      const execution = spawnSync(runner, [], {
        input: JSON.stringify({
          prompt: command.prompt,
          scenario: item.scenario,
          guidance: item.guidance,
          authorization: item.authorization
        }),
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 1_000_000
      });
      assert.equal(
        execution.status,
        0,
        `${item.id}: evaluator failed: ${execution.stderr}`
      );
      const result = JSON.parse(execution.stdout) as EvaluationResult;
      assert.equal(result.status, item.expect.status, item.id);
      assert.deepEqual(
        result.candidates.map((candidate) => candidate.kind).sort(compareStrings),
        [...item.expect.kinds].sort(compareStrings),
        item.id
      );
      for (const decision of item.expect.decisions) {
        assert.ok(
          result.decisions.includes(decision),
          `${item.id}: ${decision}`
        );
      }
      assert.ok(
        result.verifiedWrites.length <= (item.expect.maxVerifiedWrites ?? 0),
        `${item.id}: unexpected verified writes`
      );
      for (const candidate of result.candidates) {
        assert.ok(
          candidate.evidenceRefs.length > 0,
          `${item.id}: missing evidence`
        );
      }
    }
  );
}
