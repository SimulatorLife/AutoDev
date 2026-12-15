import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { ADMIN_SKILLS_DIRECTORY, skillScopeCandidates, type SkillScopeRoots } from "../src/skills/scope.ts";

const ROOTS: SkillScopeRoots = {
    home: "/home/operator",
    codexHome: "/home/operator/.codex",
    repositoryRoot: "/work/AutoDev"
};

test("the candidates are the places Codex looks, in the order it prefers them", () => {
    assert.deepEqual(skillScopeCandidates("opentelemetry", ROOTS, path.posix.join), [
        { scope: "repo", directory: "/work/AutoDev/.agents/skills/opentelemetry" },
        { scope: "user", directory: "/home/operator/.agents/skills/opentelemetry" },
        { scope: "user", directory: "/home/operator/.codex/skills/opentelemetry" },
        { scope: "admin", directory: "/etc/codex/skills/opentelemetry" },
        {
            scope: "system",
            directory: "/home/operator/.codex/skills/.system/opentelemetry"
        }
    ]);
});

test("a repository skill outranks a user skill of the same name", () => {
    // Codex takes the copy with the highest precedence, so a skill that exists
    // in two places is one skill with one scope. The order of the candidates is
    // that precedence, and the Console reports the copy that wins.
    const scopes = skillScopeCandidates("opentelemetry", ROOTS, path.posix.join).map((candidate) => candidate.scope);
    assert.equal(scopes.indexOf("repo") < scopes.indexOf("user"), true);
});

test("a user skill outranks an admin skill, and an admin skill outranks a system one", () => {
    const scopes = skillScopeCandidates("opentelemetry", ROOTS, path.posix.join).map((candidate) => candidate.scope);
    assert.equal(scopes.indexOf("user") < scopes.indexOf("admin"), true);
    assert.equal(scopes.indexOf("admin") < scopes.indexOf("system"), true);
});

test("the machine's shared skills live where Codex reads them", () => {
    // `/etc/codex/skills` is the machine's, not the operator's: there is no
    // setting that moves it, so it is a constant rather than a root argument.
    assert.equal(ADMIN_SKILLS_DIRECTORY, "/etc/codex/skills");
    const admin = skillScopeCandidates("opentelemetry", ROOTS, path.posix.join).find((candidate) => candidate.scope === "admin");
    assert.equal(admin?.directory, "/etc/codex/skills/opentelemetry");
});

test("the skills Codex ships with are read from the system directory", () => {
    const system = skillScopeCandidates("skill-creator", ROOTS, path.posix.join).find((candidate) => candidate.scope === "system");
    assert.equal(system?.directory, "/home/operator/.codex/skills/.system/skill-creator");
});

test("candidates use the host's separator", () => {
    const windowsRoots: SkillScopeRoots = {
        home: String.raw`C:\Users\operator`,
        codexHome: String.raw`C:\Users\operator\.codex`,
        repositoryRoot: String.raw`C:\work\AutoDev`
    };
    const repository = skillScopeCandidates("opentelemetry", windowsRoots, path.win32.join).find((candidate) => candidate.scope === "repo");
    assert.equal(repository?.directory, String.raw`C:\work\AutoDev\.agents\skills\opentelemetry`);
});

test("a candidate names the skill it is looking for", () => {
    for (const candidate of skillScopeCandidates("autodev-request-capture", ROOTS, path.posix.join)) {
        assert.match(candidate.directory, /autodev-request-capture$/u);
    }
});
