import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, PLAYTEST_PERSONAS, WORKSPACE_PLAYTESTING_LIMITS } from "@simulatorlife/autodev-core";
import { readRuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";

import { assertReportSections } from "./support/playtesting-sections.ts";

const repositoryRoot = new URL("../", import.meta.url);
const subagentsDirectory = fileURLToPath(new URL(`${SUBAGENTS_SOURCE}/`, repositoryRoot));

function readText(relativePath: string): string {
    return readFileSync(new URL(relativePath, repositoryRoot), "utf8");
}

function rolePrompt(name: string): string {
    return readRuleSyncSubagent(subagentsDirectory, name).prompt;
}

/**
The section of a document that states how to invoke its tools.

The section is found by its heading rather than by its position, so a
document that reorganises its sections still has its tool-invocation
contract checked.
*/
function toolInvocationSection(document: string): string {
    const heading = /^#{1,6}[ \t].*tool invocation.*$/imu.exec(document);
    if (!heading) return "";
    const rest = document.slice(heading.index + heading[0].length);
    const next = /^#{1,6}[ \t]+/mu.exec(rest);
    return next ? rest.slice(0, next.index) : rest;
}

test("the playtester's playtest MCP grant resolves its runner token from protected secrets, not the child environment", () => {
    const playtester = readRuleSyncSubagent(subagentsDirectory, "playtester");
    const environmentVariables = playtester.mcp.playtest?.envVars ?? [];
    assert.equal(environmentVariables.includes("AUTODEV_PLAYTEST_CONTROL_API_TOKEN"), false);
});

test("orchestration skill keeps playtest execution, analysis, validation, and publication separate", () => {
    const skill = readText(".rulesync/skills/orchestration/references/playtesting.md");
    // The four canonical playtesting roles have to be routed by name.
    for (const role of ["playtester", "playtest-analyst", "validator", "browser-tester"]) {
        assert.match(skill, new RegExp(`\`${role}\``, "u"), `the orchestration skill does not route to ${role}`);
    }
    // Running a playtest is not authorized by the request itself.
    assert.match(skill, /workspace enablement alone is not run approval/iu, "the orchestration skill must state that enablement is not approval");
    // The root keeps the decisions that belong to it.
    for (const authority of ["workspace approval", "experiment authorization", "issue publication", "owner-promotion"]) {
        assert.match(skill, new RegExp(authority.replaceAll("-", "[- ]"), "iu"), `the orchestration skill does not reserve ${authority} to the root`);
    }
});

test("Playtester instructions use the role-scoped provider MCP surface instead of the parent's tool list", () => {
    const prompt = rolePrompt("playtester");
    const skill = readText(".rulesync/skills/game-playtesting/SKILL.md");
    for (const [source, label] of [
        [prompt, "Playtester role prompt"],
        [skill, "game-playtesting skill"]
    ] as const) {
        // The role-scoped surface is the only one the role may use, so the
        // instructions have to name it and forbid reaching outside it.
        const invocation = toolInvocationSection(source);
        assert.ok(invocation, `${label} states how to invoke its tools`);
        assert.match(invocation, /playtest/i, label);
        assert.match(invocation, /MCP/i, label);
        assert.match(
            invocation,
            /(?:do not|never)[^.]*(?:infer|unrelated|global|another (?:agent|role))/iu,
            `${label} must forbid reaching beyond the role-scoped surface`
        );
        assert.match(invocation, /report/iu, label);
        assert.match(invocation, /stop/iu, label);
    }
});

test("playtest-analyst is granted none of smart's capabilities", () => {
    const analyst = readRuleSyncSubagent(subagentsDirectory, "playtest-analyst");
    const smart = readRuleSyncSubagent(subagentsDirectory, "smart");

    // smart writes, runs a shell and researches the web; the analyst does none of it.
    assert.equal(smart.readOnly, false);
    assert.equal(smart.shell, true);
    assert.ok("exa" in smart.mcp);
    for (const server of ["lsp", "playwright", "cocoindex-code", "code-graph"]) assert.ok(Object.hasOwn(smart.mcp, server), server);
    assert.equal(analyst.readOnly, true);
    assert.equal(analyst.shell, false);
    assert.equal(analyst.hooks, false);
    assert.equal(analyst.webResearch, undefined);
    assert.deepEqual(Object.keys(analyst.mcp), ["playtest"]);

    const environmentVariables = analyst.mcp.playtest?.envVars ?? [];
    assert.equal(
        new Set(environmentVariables).size,
        environmentVariables.length,
        "analyst MCP environment allowlist must not contain duplicate variables"
    );
    for (const variable of [
        "AUTODEV_CONTROL_API_BASE_URL",
        "AUTODEV_PLAYTEST_CONTROL_API_TOKEN",
        "AUTODEV_PLAYTEST_CONTROL_API_ACTOR",
        "AUTODEV_PLAYTEST_CONTROL_API_ROLE",
        "AUTODEV_OPENLIT_USAGE_TOKEN"
    ]) {
        assert.ok(!environmentVariables.includes(variable), `analyst MCP must not receive ${variable}`);
    }
});

test("playtester prompt requires the exact authorized workspace/grant gate and explicit report format", () => {
    const prompt = rolePrompt("playtester");

    // Workspace and grant gate:
    assert.match(prompt, /authorized workspace and grant gate/i, "playtester prompt must mention the authorized workspace and grant gate");
    assert.match(
        prompt,
        /workspace enablement alone is not run approval/i,
        "playtester prompt must state workspace enablement alone is not run approval"
    );

    // Explicit evidence/report format:
    assert.match(prompt, /explicit evidence and report format/i, "playtester prompt must define explicit evidence/report format");
    assert.match(prompt, /Workspace & build authorization/i);
    assert.match(prompt, /Run configuration/i);
    assert.match(prompt, /Execution outcome/i);
    assert.match(prompt, /Authoritative evidence locators/i);
    assert.match(prompt, /Observed anomalies and failures/i);
    assert.match(prompt, /Evidence handoff/i);

    // Negative trigger examples:
    assert.match(prompt, /Negative triggers/i);
    assert.match(prompt, /fix this code so the build passes/);
    assert.match(prompt, /analyze why the player was confused/);
    assert.match(prompt, /file a GitHub issue for this bug/);

    // Safety boundaries:
    assert.match(prompt, /source-code read-only/i);
    assert.match(prompt, /Do not critique your own gameplay/i);
    assert.match(prompt, /Do not open, comment on, or write GitHub issues/i);
});

test("playtest-analyst prompt requires smart tier isolation, workspace gate, and 10 report sections", () => {
    const prompt = rolePrompt("playtest-analyst");

    // Tool calls must use the role's actual code-mode surface, not assume
    // dotted MCP operation labels are top-level provider functions.
    assert.match(prompt, /AutoDev Code Mode/u);
    assert.match(prompt, /tools\.mcp__<server>__<tool>/u);
    assert.match(prompt, /not direct top-level provider functions/u);

    // Smart model tier without smart permissions:
    assert.match(prompt, /autodev\/smart/i, "analyst prompt must mention autodev/smart model tier");
    assert.match(prompt, /without inheriting smart role permissions/i, "analyst prompt must specify not inheriting smart role permissions");

    // Workspace gate:
    assert.match(prompt, /authorized workspace gate/i, "analyst prompt must mention the authorized workspace gate");
    assert.match(prompt, /Reject cross-workspace data access/i, "analyst prompt must reject cross-workspace data");

    // Explicit evidence/report format (10 sections per docs/playtesting-target-state.md §6):
    assertReportSections(prompt, "playtest-analyst prompt");

    assert.match(prompt, /Reviews are hypothesis-only: the submission accepts no numeric dimension score/u);

    // Negative trigger examples:
    assert.match(prompt, /Negative triggers/i);
    assert.match(prompt, /"play ten episodes of the target game"/);
    assert.match(prompt, /"fix this code so the build passes"/);

    // Safety boundaries:
    assert.match(prompt, /read-only for source code and for gameplay/i);
    assert.match(prompt, /never run or extend gameplay/i);
    assert.match(prompt, /Do not create, comment on, or close a GitHub issue/i);
});

test("game-playtesting skill enforces workspace gate, explicit report format, and negative triggers", () => {
    const skillText = readText(".rulesync/skills/game-playtesting/SKILL.md");

    // Authorized workspace/target gate:
    assert.match(skillText, /## Workspace and grant authorization gate/i, "skill must include workspace authorization section");
    assert.match(skillText, /workspace enablement alone is not run approval/i, "skill must state workspace enablement alone is not run approval");

    // Negative trigger examples:
    assert.match(skillText, /### Negative trigger examples/i);
    assert.match(skillText, /"fix this code so the build passes"/);
    assert.match(skillText, /"analyze this existing trace"/);
    assert.match(skillText, /"score the difficulty curve"/);
    assert.match(skillText, /"file a GitHub issue for this bug"/);

    // Explicit evidence/report format:
    assert.match(skillText, /## Explicit evidence\/report format/i);
    assert.match(skillText, /Workspace & build authorization/i);
    assert.match(skillText, /Authoritative trace & evidence locators/i);
    assert.match(skillText, /Observed anomalies & failures/i);
});

test("playtest-analysis skill enforces workspace gate, negative triggers, and null-safe scoring", () => {
    const skillText = readText(".rulesync/skills/playtest-analysis/SKILL.md");

    // Tool calls must use the runtime's role-scoped MCP surface, and the skill
    // has to say how to discover the callable names there rather than naming a
    // provider's direct functions.
    const invocation = toolInvocationSection(skillText);
    assert.ok(invocation, "the skill states how to invoke its tools");
    assert.match(invocation, /playtest/i);
    assert.match(invocation, /MCP/i);
    assert.match(invocation, /discover/iu);
    assert.match(invocation, /(?:callable names|schemas)/iu);
    assert.match(
        invocation,
        /(?:do not|never|rather than)[^.]*(?:shell|filesystem|network|another role)/iu,
        "the skill must forbid the capabilities outside its role"
    );

    // Authorized workspace gate:
    assert.match(skillText, /## Workspace authorization gate/i, "skill must include workspace authorization section");
    assert.match(skillText, /Reject cross-workspace data access/i, "skill must reject cross-workspace data access");

    // Negative trigger examples:
    assert.match(skillText, /### Negative trigger examples/i);
    assert.match(skillText, /"play ten episodes of the target game"/);
    assert.match(skillText, /"run a playtest batch"/);
    assert.match(skillText, /"fix this code so the build passes"/);
    assert.match(skillText, /"file a GitHub issue for this bug"/);
    assert.match(skillText, /playtest\.prepareReview/);
    assert.match(skillText, /packet is the citation boundary/i);
    assert.match(skillText, /Required inputs are.*episodeId.*packetId.*packetArtifactId.*packetSha256/s);
    assert.match(
        skillText,
        /Each observation, interpretation, and alternative explanation is exactly `\{hypothesisId, status, text, evidenceRefs\}`/u
    );
    assert.match(skillText, /There is no score, metric, finding, or verified-bug field/u);
    assert.match(skillText, /One session cannot establish a trend/u);

    // References exist and are linked:
    assert.ok(existsSync(new URL(".rulesync/skills/playtest-analysis/references/session-review.md", repositoryRoot)));
    assert.ok(existsSync(new URL(".rulesync/skills/playtest-analysis/references/human-validation.md", repositoryRoot)));
});

test("playtester prompt states the grant, preflight, and launch request", () => {
    const prompt = rolePrompt("playtester");

    assert.match(prompt, /one execution mode, `autonomous-visual`/u);
    assert.match(prompt, /typed refusal/u);

    // Operator authorization gate is explicit; "this task" is not authorization.
    assert.match(prompt, /explicit exact operator approval/u, "playtester prompt must require explicit exact operator approval");
    assert.match(prompt, /operator authorization/u);

    // Preflight confirms capabilityRevision, the grant in force and the source's readiness.
    assert.match(prompt, /capabilityRevision/u, "playtester prompt must mention capabilityRevision");
    assert.match(prompt, /`grantId`/u);
    assert.match(prompt, /You cannot approve, widen, or revoke a grant/u);
    assert.match(prompt, /served at a URL is started by an operator in Console, never by an agent/u);
    assert.match(prompt, /If there is a typed blocker, the source is not ready,[^.]*report the exact blocker and stop/u);

    // The request is the current schema: source, persona, focus and every limit.
    assert.match(prompt, new RegExp(PLAYTEST_LAUNCH_REQUEST_SCHEMA, "u"));
    for (const persona of PLAYTEST_PERSONAS) assert.match(prompt, new RegExp(persona, "u"));
    assert.match(prompt, /may only lower the grant's limits/u);
    assert.match(prompt, /`areasOfFocus`/u);
    for (const limit of WORKSPACE_PLAYTESTING_LIMITS) {
        assert.match(prompt, new RegExp(limit, "u"), `playtester prompt missing limit: ${limit}`);
    }

    // URL-only visual must stay Build unknown / Commit not applicable and never
    // inherit *any* game checkout's HEAD; in particular not RacingGame/HEAD.
    assert.match(prompt, /Build unknown/u);
    assert.match(prompt, /Commit not applicable/u);
    assert.match(prompt, /never inherit.{0,40}(?:HEAD|checkout)/iu, "playtester prompt must forbid inheriting any checkout HEAD");

    assert.match(prompt, /not-ready.{0,200}typed refusal/is, "playtester prompt must treat a not-ready launch as a typed refusal");
    assert.match(prompt, /never look for another way to run/u);
    assert.match(prompt, /It carries no other fields/u);
    assert.match(
        prompt,
        /Never fabricate a build SHA, grant, origin,[\s\S]{0,80}request budget/u,
        "playtester prompt must forbid fabricating build SHA/grant/origin/budget"
    );

    // Analysis stays separate: playtester reads traces; operator triggers
    // analysis in Console; playtest-analyst reviews independently.
    assert.match(prompt, /Analysis is separate/u, "playtester prompt must separate execution from analysis");
    assert.match(prompt, /`playtest-analyst` independently/u);

    // Same-request idempotency/recovery rules.
    assert.match(prompt, /[Ss]ame-request idempotency/u);
    assert.match(prompt, /never mint a new ID/u);
});

test("playtester prompt treats a game at a URL as having no known build", () => {
    const prompt = rolePrompt("playtester");
    assert.match(prompt, /`?Build unknown \/ Commit not applicable`?/u);
    assert.match(prompt, /never inherit this AutoDev checkout/u, "the grant gate must forbid inheriting this AutoDev checkout");
    assert.match(
        prompt,
        /1\. Workspace & build authorization[\s\S]{0,800}Build unknown/u,
        "report-format section 1 must include Build unknown for a game at a URL"
    );
});

test("game-playtesting skill states the grant, preflight, and launch request", () => {
    const skillText = readText(".rulesync/skills/game-playtesting/SKILL.md");

    assert.match(skillText, /one execution mode, `autonomous-visual`/u);
    assert.match(skillText, /typed refusal/u, "skill must treat unavailable visual as a typed refusal");

    // Preflight: capabilityRevision, the grant in force, permitted inputs, limits
    // and the source's readiness.
    assert.match(skillText, /capabilityRevision/u);
    assert.match(skillText, /grantId/u);
    assert.match(skillText, /You cannot approve, widen, or revoke a grant/u);
    assert.match(skillText, /served at a URL is started by an operator in Console, never by an agent/u);
    assert.match(skillText, /readiness/u);

    // The request is the current schema: source, persona, every limit and the verbatim areasOfFocus.
    assert.match(skillText, new RegExp(PLAYTEST_LAUNCH_REQUEST_SCHEMA, "u"));
    for (const persona of PLAYTEST_PERSONAS) assert.match(skillText, new RegExp(persona, "u"));
    for (const limit of WORKSPACE_PLAYTESTING_LIMITS) {
        assert.match(skillText, new RegExp(limit, "u"), `skill missing limit: ${limit}`);
    }
    assert.match(skillText, /areasOfFocus/u);

    assert.match(skillText, /Never fabricate or relax a grant, origin,[\s\S]{0,100}build SHA/u);

    // Same-request idempotency/recovery rules.
    assert.match(skillText, /[Ss]ame-request idempotency|[Ss]ame.{0,10}request idempotency/u);
    assert.match(skillText, /re-submit the exact stored payload/u);

    // Operator authorization gate: this task is not authorization.
    assert.match(
        skillText,
        /explicit exact operator (?:approval|authorization)/iu,
        "skill must require explicit exact operator approval/authorization"
    );
    assert.match(skillText, /merely because this task asked for code/u);

    // Analysis remains separate and is dispatched through Console by operator.
    assert.match(skillText, /Analysis stays separate/u);
    assert.match(skillText, /`playtest-analyst` independently/u);

    // Existing required strings still appear.
    assert.match(skillText, /## Workspace and grant authorization gate/u);
    assert.match(skillText, /workspace enablement alone is not run approval/iu);
    assert.match(skillText, /### Negative trigger examples/u);
    assert.match(skillText, /"fix this code so the build passes"/u);
    assert.match(skillText, /"analyze this existing trace"/u);
    assert.match(skillText, /"score the difficulty curve"/u);
    assert.match(skillText, /"file a GitHub issue for this bug"/u);
    assert.match(skillText, /## Explicit evidence\/report format/u);
    assert.match(skillText, /Workspace & build authorization/u);
    assert.match(skillText, /Authoritative trace & evidence locators/u);
    assert.match(skillText, /Observed anomalies & failures/u);
});

test("game-playtesting skill treats a game at a URL as having no known build", () => {
    const skillText = readText(".rulesync/skills/game-playtesting/SKILL.md");
    assert.match(skillText, /Build unknown \/ Commit not applicable/u);
    assert.match(skillText, /never inherit this AutoDev checkout's HEAD/u, "skill must forbid inheriting this AutoDev checkout's HEAD");
    assert.match(skillText, /The request carries no other fields/u);
});

test("both playtester documents gate a run on the readiness of its source", () => {
    for (const text of [rolePrompt("playtester"), readText(".rulesync/skills/game-playtesting/SKILL.md")]) {
        assert.match(text, /readiness\.status = ready, a grant, and launchSources\[<source>\]\.status = ready/u);
    }
});
