import assert from "node:assert/strict";
import test from "node:test";

import type { ScopedSkillDefinition } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SkillDetailView } from "../src/features/skills/SkillDetailView.ts";
import { SkillsView, type SkillTelemetry } from "../src/features/skills/SkillsView.ts";
import { skillsFromControlApi, skillTelemetryFromControlApi } from "../src/lib/server/views.ts";

/**
Where a skill lives is a fact about the machine, and the page has to say it.

The catalogue holds every skill the project defines, but Codex only reaches
the copy that is installed somewhere it looks: the project, the operator's
own directory, the machine's shared directory, or the skills Codex ships
with. Three of the sixteen catalogue skills were installed nowhere at all,
and the page listed them beside live ones as though any role could invoke
them.

A skill installed inside a repository belongs to that repository's workspace
alone, so its roles are assigned inside that workspace and the assignment
has to say which one.
*/

const REPO_SKILL: ScopedSkillDefinition = {
    name: "opentelemetry",
    description: "Instrument the runtime.",
    path: ".rulesync/skills/opentelemetry/SKILL.md",
    scope: "repo",
    scopeLocation: "/repo/.agents/skills/opentelemetry",
    workspace: "SimulatorLife/AutoDev"
};

const USER_SKILL: ScopedSkillDefinition = {
    name: "code-review",
    description: "Review a diff.",
    path: ".rulesync/skills/code-review/SKILL.md",
    scope: "user",
    scopeLocation: "/home/operator/.agents/skills/code-review",
    workspace: null
};

const ADMIN_SKILL: ScopedSkillDefinition = {
    name: "house-rules",
    description: "The machine's shared skills.",
    path: ".rulesync/skills/house-rules/SKILL.md",
    scope: "admin",
    scopeLocation: "/etc/codex/skills/house-rules",
    workspace: null
};

const SYSTEM_SKILL: ScopedSkillDefinition = {
    name: "skill-creator",
    description: "The skills Codex ships with.",
    path: ".rulesync/skills/skill-creator/SKILL.md",
    scope: "system",
    scopeLocation: "/home/operator/.codex/skills/.system/skill-creator",
    workspace: null
};

const UNINSTALLED_SKILL: ScopedSkillDefinition = {
    name: "playtest-analysis",
    description: "Installed nowhere.",
    path: ".rulesync/skills/playtest-analysis/SKILL.md",
    scope: null,
    scopeLocation: null,
    workspace: null
};

const NO_TELEMETRY: SkillTelemetry = { observed: false, bySkill: new Map() };

function renderSkills(skills: readonly ScopedSkillDefinition[], telemetry: SkillTelemetry = NO_TELEMETRY): string {
    return renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills,
            eligibility: skills.map((skill) => ({
                skill: skill.name,
                roles: skill.scope === null ? [] : ["worker"],
                roleAssignment: "explicit" as const
            })),
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["worker"],
            executionContractRevision: "a".repeat(64),
            telemetry
        })
    );
}

test("the scope column names where each skill is installed", () => {
    const markup = renderSkills([REPO_SKILL, USER_SKILL, ADMIN_SKILL, SYSTEM_SKILL, UNINSTALLED_SKILL]);
    assert.match(markup, />Repo</u);
    assert.match(markup, />User</u);
    assert.match(markup, />Admin</u);
    assert.match(markup, />System</u);
    // A skill that is in the catalogue and installed nowhere is not a live skill,
    // and the page has to say so rather than leaving the cell empty.
    assert.match(markup, /Not installed/);
    assert.match(markup, /data-skill-scope="not-installed"/);
});

test("a repo-scoped skill shows the workspace it belongs to", () => {
    const markup = renderSkills([REPO_SKILL]);
    assert.match(markup, /SimulatorLife\/AutoDev/);
    assert.match(markup, /data-skill-scope="repo"/);
    // The workspace is a fact about the install, not a setting: the row names it
    // and offers no control over it. There is no assignment control on this
    // catalogue, so there is nothing that would apply roles inside one.
    assert.doesNotMatch(markup, /Roles apply inside/u);
    assert.doesNotMatch(markup, /data-skill-assignment-workspace/u);
});

test("a row names the install and leaves its exact paths to the skill's own page", () => {
    const markup = renderSkills([USER_SKILL, REPO_SKILL]);
    assert.doesNotMatch(markup, /SKILL\.md<|home\/operator/u);
    assert.match(markup, /href="\/skills\/code-review"/u);
});

test("two skills with one name stay two rows", () => {
    const markup = renderSkills([USER_SKILL, { ...USER_SKILL, path: "packages/tools/skills/code-review/SKILL.md", scope: "admin" }]);
    assert.equal(markup.match(/href="\/skills\/code-review"/gu)?.length, 2);
    assert.match(markup, />User</u);
    assert.match(markup, />Admin</u);
});

test("the scope is a fact the Console does not offer a control for", () => {
    const markup = renderSkills([REPO_SKILL]);
    // The scope column carries no control: there is nothing an operator could
    // change about where a skill is installed.
    assert.doesNotMatch(markup, /data-skill-scope[^>]*>[^<]*<(?:button|input|select)/u);
    assert.match(markup, /where the skill is installed, read from this machine/i);
});

test("a skill installed nowhere cannot be invoked by anybody", () => {
    const markup = renderSkills([UNINSTALLED_SKILL]);
    assert.match(markup, /Unreachable/);
    assert.match(markup, /no agent role can invoke it/);
    // It is not a configured skill either: the count beside the row counts the
    // skills that are installed, not the entries in the catalogue.
    assert.match(markup, /Configured<\/dt>[\s\S]*?>0</u);
    assert.match(markup, /of 1 in the catalog/);
});

test("the control API mapping carries the scope facts through", () => {
    const skills = skillsFromControlApi({
        schema: "autodev-control-skills-v2",
        source: ".rulesync/skills+execution-contract",
        readOnly: true,
        executionContractObserved: true,
        valid: true,
        executionContractRevision: "a".repeat(64),
        assignmentRoles: ["worker"],
        telemetryObserved: true,
        skills: [
            {
                name: "opentelemetry",
                description: "Instrument the runtime.",
                path: ".rulesync/skills/opentelemetry/SKILL.md",
                roles: ["worker"],
                roleAssignment: "explicit",
                scope: "repo",
                scopeLocation: "/repo/.agents/skills/opentelemetry",
                workspace: "SimulatorLife/AutoDev",
                observedUse: 1,
                observedError: 2
            },
            {
                name: "playtest-analysis",
                description: "Installed nowhere.",
                path: ".rulesync/skills/playtest-analysis/SKILL.md",
                roles: [],
                roleAssignment: "explicit",
                scope: null,
                scopeLocation: null,
                workspace: null,
                observedUse: null,
                observedError: null
            }
        ],
        unresolvedAssignments: [],
        issues: []
    });
    assert.deepEqual(skills[0], {
        name: "opentelemetry",
        description: "Instrument the runtime.",
        path: ".rulesync/skills/opentelemetry/SKILL.md",
        scope: "repo",
        scopeLocation: "/repo/.agents/skills/opentelemetry",
        workspace: "SimulatorLife/AutoDev"
    });
    assert.deepEqual(skills[1], {
        name: "playtest-analysis",
        description: "Installed nowhere.",
        path: ".rulesync/skills/playtest-analysis/SKILL.md",
        scope: null,
        scopeLocation: null,
        workspace: null
    });
});

test("the observed counts are reported, and an unobserved skill is not a zero", () => {
    const telemetry = {
        observed: true,
        bySkill: new Map([
            ["opentelemetry", { observedUse: 1, observedError: 2 }],
            ["code-review", { observedUse: 0, observedError: 0 }],
            ["playtest-analysis", { observedUse: null, observedError: null }]
        ])
    };
    const markup = renderSkills([REPO_SKILL, USER_SKILL, UNINSTALLED_SKILL], telemetry);
    assert.match(markup, /data-skill-runtime-observed="true"/);
    // "0 used" is an observation; "Not observed" is the absence of one.
    assert.match(markup, /1 used · 2 failed/);
    assert.match(markup, /0 used · 0 failed/);
    assert.doesNotMatch(markup, /exposed ·/u);
    assert.match(markup, /Not observed/);
    // The cards sum what was observed, and they do not count a skill that was
    // never seen as a skill that was seen and never used.
    assert.doesNotMatch(markup, /Observed Exposure/u);
    assert.match(markup, /Usage Evidence<\/dt>[\s\S]*?>1</u);
    // A skill whose reads failed is a fact of its own: it is not folded into
    // the uses, so a broken skill cannot read as an unused one.
    assert.match(markup, /Observed Failures<\/dt>[\s\S]*?>2</u);
});

test("the runtime telemetry is reported as observed only when it was", () => {
    const markup = renderSkills([REPO_SKILL], {
        observed: false,
        bySkill: new Map([["opentelemetry", { observedUse: null, observedError: null }]])
    });
    assert.match(markup, /data-skill-runtime-observed="false"/);
    assert.match(markup, /Usage Evidence<\/dt>[\s\S]*?>Not observed</u);
    assert.match(markup, /Observed Failures<\/dt>[\s\S]*?>Not observed</u);
});

test("observed skill use renders its count while an unobserved failure card stays Not observed", () => {
    const markup = renderSkills([REPO_SKILL], {
        observed: true,
        bySkill: new Map([["opentelemetry", { observedUse: 3, observedError: null }]])
    });
    assert.match(markup, /data-skill-runtime-observed="true"/);
    assert.match(markup, /Usage Evidence<\/dt>[\s\S]*?>3</u);
    assert.match(markup, /Observed Failures<\/dt>[\s\S]*?>Not observed</u);
});

test("the telemetry mapping keeps a null apart from a zero", () => {
    const telemetry = skillTelemetryFromControlApi({
        schema: "autodev-control-skills-v2",
        source: ".rulesync/skills+execution-contract",
        readOnly: true,
        executionContractObserved: true,
        valid: true,
        executionContractRevision: "a".repeat(64),
        assignmentRoles: ["worker"],
        telemetryObserved: true,
        skills: [
            {
                name: "seen-never-used",
                description: "Seen, never used.",
                path: ".rulesync/skills/seen-never-used/SKILL.md",
                roles: ["worker"],
                roleAssignment: "explicit",
                scope: "user",
                scopeLocation: "/home/operator/.agents/skills/seen-never-used",
                workspace: null,
                observedUse: 0,
                observedError: 0
            },
            {
                name: "never-seen",
                description: "Never seen.",
                path: ".rulesync/skills/never-seen/SKILL.md",
                roles: [],
                roleAssignment: "explicit",
                scope: "user",
                scopeLocation: "/home/operator/.agents/skills/never-seen",
                workspace: null,
                observedUse: null,
                observedError: null
            }
        ],
        unresolvedAssignments: [],
        issues: []
    });
    assert.equal(telemetry.observed, true);
    assert.deepEqual(telemetry.bySkill.get("seen-never-used"), {
        observedUse: 0,
        observedError: 0
    });
    assert.deepEqual(telemetry.bySkill.get("never-seen"), {
        observedUse: null,
        observedError: null
    });
});

const DETAIL_SOURCE = {
    schema: "autodev-control-skill-content-v2" as const,
    name: "opentelemetry",
    path: ".rulesync/skills/opentelemetry/SKILL.md",
    content: "# OpenTelemetry\n",
    revision: "b".repeat(64),
    reconciliation: {
        status: {
            convergence: "converged" as const,
            desiredGeneration: "a".repeat(64),
            observedGeneration: "a".repeat(64),
            lastApplyAt: "2026-10-25T00:00:00.000Z",
            lastObservationAt: "2026-10-25T00:00:00.000Z",
            lastError: null,
            explanation: "Runtime reconciliation fixture."
        },
        history: []
    },
    diff: {
        summary: "Assignment observation fixture.",
        identifier: "a".repeat(64)
    }
};

test("the detail page says where the skill is installed", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillDetailView, {
            source: DETAIL_SOURCE,
            scopedSkill: REPO_SKILL
        })
    );
    assert.match(markup, /data-section="skill-installation"/u);
    assert.match(markup, /data-skill-scope="repo"/u);
    assert.match(markup, />Scope</u);
    assert.match(markup, />Repo</u);
    assert.match(markup, /SimulatorLife\/AutoDev/);
});

test("the detail page says a skill installed nowhere cannot be invoked", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillDetailView, {
            source: DETAIL_SOURCE,
            scopedSkill: UNINSTALLED_SKILL
        })
    );
    assert.match(markup, /Not installed/);
    assert.match(markup, /no agent role can invoke it/);
});

test("the detail page says the scope was not observed when the catalogue could not be read", () => {
    const markup = renderToStaticMarkup(React.createElement(SkillDetailView, { source: DETAIL_SOURCE }));
    assert.match(markup, /Not observed/);
    assert.match(markup, /data-skill-scope="not-observed"/u);
});
