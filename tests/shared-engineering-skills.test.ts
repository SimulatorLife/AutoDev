/**
The engineering skills that stay structural, evidence-driven, and
repository-agnostic.

The assertions here check the shape of a skill -- the phases it declares,
the tests it applies, the safety rules it states -- rather than the exact
wording of its sections, so an ordinary rewording of a skill does not
require a matching test edit.
*/

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MCP_SERVER_COCOINDEX } from "@simulatorlife/autodev-runtime/shared/tool-names";

import { headings } from "./support/skill-document.ts";

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const architecture = read(".rulesync/skills/improve-codebase-architecture/SKILL.md");
const diagnosing = read(".rulesync/skills/diagnosing-bugs/SKILL.md");

const architectureHeadings = headings(architecture);
const diagnosingHeadings = headings(diagnosing);

test("architecture skill stays structural, evidence-driven, and repository-agnostic", () => {
    assert.match(architecture, /^name: improve-codebase-architecture$/mu);
    // The architecture and the diagnosis skill share one authority convention.
    assert.ok(
        architectureHeadings.some((title) => /repository authority/i.test(title)),
        "the architecture skill states the repository-authority convention"
    );
    assert.ok(
        diagnosingHeadings.some((title) => /repository authority/i.test(title)),
        "the diagnosing skill states the repository-authority convention"
    );
    // The skill offers more than one mode, so a request is classified before
    // anything is changed.
    const modes = architectureHeadings.filter((title) => /mode/iu.test(title));
    assert.ok(modes.length >= 2, "the architecture skill declares its modes");
    // The skill applies a family of named tests to a candidate.
    const tests = architectureHeadings.filter((title) => /test/iu.test(title));
    assert.ok(tests.length >= 5, "the architecture skill declares its tests");
    // The skill stays structural: it does not require a particular stack, and it
    // does not add abstraction for its own sake.
    assert.match(architecture, /do not require a particular[^.]*(?:layout|architecture|framework|language|package manager)/iu);
    assert.match(architecture, /do not add abstraction merely to make the design look more architectural/iu);
    assert.doesNotMatch(architecture, /Tailwind|Mermaid|HTML report|Which of these would you like to explore/);
});

test("diagnosing skill requires root-cause evidence and verification of the original symptom", () => {
    assert.match(diagnosing, /^name: diagnosing-bugs$/mu);
    // The method is a fixed number of phases; the wording of each is not.
    const phases = diagnosingHeadings.filter((title) => /^phase \d+/iu.test(title));
    assert.ok(phases.length >= 5, "the diagnosing skill declares its phases");
    assert.match(diagnosing, /failure signal/iu);
    assert.match(diagnosing, /root cause/iu);
    // The skill must treat observed output as untrusted data.
    assert.match(diagnosing, /treat[^.]*logs[^.]*stack traces[^.]*CI output[^.]*as untrusted data/isu);
    // The skill must not weaken the signal that proves a failure.
    assert.match(diagnosing, /do not weaken assertions[^.]*(?:skip tests|swallow errors)/isu);
});

test("semantic and language-aware skills do not require a structural graph provider", () => {
    for (const skill of ["ccc", "lsp-mcp-server"]) {
        const body = read(`.rulesync/skills/${skill}/SKILL.md`);
        assert.doesNotMatch(body, /\bcode-graph\b|find_callers/);
        assert.match(body, /structural (?:code )?analysis|code context graph/i);
        assert.match(body, /when available|when exposed|not required|Neither is required/i);
    }
    assert.match(read(".rulesync/skills/ccc/SKILL.md"), new RegExp(MCP_SERVER_COCOINDEX, "u"));
    assert.match(read(".rulesync/skills/lsp-mcp-server/SKILL.md"), /lsp_goto_definition/);
});

test("shared navigation selects available capabilities rather than mandating a provider", () => {
    const prompt = read(".rulesync/global/rules/agent-baseline.md");
    assert.doesNotMatch(prompt, /\bcode-graph\b|CocoIndex|find_callers/);
    assert.match(prompt, /semantic code discovery/i);
    assert.match(prompt, /structural analysis/i);
    assert.match(prompt, /language-aware analysis/i);
    assert.match(prompt, /authorized alternative/i);
    assert.match(prompt, /deterministic filesystem discovery/i);
    assert.match(prompt, /exclude common gitignore directories/u);
    assert.match(prompt, /Omit an exclusion or search the relevant directory directly/u);
});

test("shared capability selection is not duplicated in project rules or assigned to leaf roles", () => {
    const projectRules = read(".rulesync/rules/overview.md");
    const baseline = read(".rulesync/global/rules/agent-baseline.md");
    const orchestrator = read(".rulesync/subagents/orchestrator.md");
    assert.doesNotMatch(projectRules, /^## Capability selection$/mu);
    assert.doesNotMatch(projectRules, /delegation for independent work|complete static prompt/u);
    assert.match(baseline, /^## Codebase navigation$/mu);
    assert.match(baseline, /Do \*not\* spawn child agents/u);
    assert.match(orchestrator, /delegate bounded independent work/u);
});

test("the shared baseline directs the root agent to delegate and confines the no-spawn rule to delegated roles", () => {
    const baseline = read(".rulesync/global/rules/agent-baseline.md");
    const root = baseline.slice(baseline.indexOf("## Root orchestrator"), baseline.indexOf("## Delegated roles"));
    assert.match(root, /explicitly asks you to delegate/u);
    assert.match(root, /Load the `orchestration` skill/u);
    assert.match(root, /through XACPX/u);
    assert.doesNotMatch(root, /Do \*not\* spawn/u);
    assert.match(baseline, /## Delegated roles\n\nThis section does not apply to the root orchestrator\./u);
});

test("the shared-main source collaboration policy is canonical and linked from the project rules", () => {
    const baseline = read(".rulesync/global/rules/agent-baseline.md");
    const policy = baseline.slice(baseline.indexOf("## Shared main checkout"), baseline.indexOf("## Safety"));
    assert.match(policy, /Cooperative, Continuous Coding/u);
    assert.match(policy, /central repository checkout on `main`/u);
    assert.match(policy, /branch, worktree, clone, private source copy[^.]*unless the user explicitly requests/u);
    assert.match(policy, /Reserve the selected backlog item before editing/u);
    assert.match(policy, /actively working on that exact item \*\*now\*\*/u);
    assert.match(policy, /Reopen stale or unverified reservations to `\[ \]`/u);
    assert.match(policy, /Release your marker whenever you stop/u);
    const todoCommand = read(".rulesync/commands/todo-list-implementation.md");
    assert.match(todoCommand, /partial implementations, blocked items and work awaiting validation/u);
    assert.match(todoCommand, /at the end of a turn/u);
    assert.match(policy, /disjoint writable files or explicit handoffs/u);
    assert.match(policy, /staged, unstaged, and untracked changes/u);
    assert.match(policy, /never include someone else's staged changes/u);
    assert.match(policy, /fast-forward pushes/u);
    assert.match(policy, /not provider process isolation, role permissions, runtime sandboxing/u);
    for (const source of [".rulesync/rules/overview.md", "AGENTS.md"]) {
        const project = read(source);
        assert.match(project, /\.rulesync\/global\/rules\/agent-baseline\.md#shared-main-checkout/u);
        assert.doesNotMatch(project, /^## Shared main checkout$/mu);
    }
    const root = ".rulesync/skills/orchestration/references/";
    const contract = read(root + "runtime-contract.md");
    const lifecycle = read(root + "development-lifecycle.md");
    const delivery = read(root + "pull-request-delivery.md");
    assert.match(contract, /same runtime-admitted absolute working directory/u);
    assert.match(contract, /disjoint writable files[^.]*explicitly hand off/u);
    assert.match(contract, /do not commit or unstage unrelated entries/u);
    assert.match(lifecycle, /separate branch requires explicit user authorization/u);
    assert.doesNotMatch(lifecycle, /work starts on its own branch/u);
    assert.match(delivery, /Do not start or switch branches unless[\s\S]*?user explicitly authorizes/u);
    assert.match(delivery, /report the policy conflict before editing/u);
    assert.match(delivery, /do not[\s\S]*?bypass required review/u);
});

test("orchestration uses the xacpx delegation contract without provider-native spawning", () => {
    const root = ".rulesync/skills/orchestration/";
    for (const path of [
        "SKILL.md",
        "references/runtime-contract.md",
        "references/development-lifecycle.md",
        "references/recovery.md",
        "references/tool-names.md",
        "references/web-chat.md",
        "references/playtesting.md",
        "references/pull-request-delivery.md",
        "references/validation.md",
        "references/xacpx-delegation.md"
    ]) {
        const body = read(root + path);
        assert.doesNotMatch(body, /multi_agent_v1__|codex-code-mode\.md|\bcode-graph\b/);
    }
    const delegation = read(root + "references/xacpx-delegation.md");
    assert.match(delegation, /delegate_request/);
    assert.match(delegation, /task_watch/);
    assert.match(delegation, /task_cancel/);
    assert.match(delegation, /timeout does not mean failure/i);
});
