import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { SkillScopeFacts } from "@simulatorlife/autodev-core";

import { resolveRoleSkills, resolveSkillRoleAssignment } from "../src/skills/role-assignment.ts";

const WORKSPACE = "owner/repo";
const SKILL = "local-skill";
const ALL_ROLES = ["explorer", "orchestrator", "worker"];
const UNAVAILABLE = { roles: [], roleAssignment: "unavailable" };

function installSkill(repositoryRoot: string, content = `---\nname: ${SKILL}\ndescription: Local.\n---\nBody.\n`): SkillScopeFacts {
    const location = path.join(repositoryRoot, ".agents", "skills", SKILL);
    mkdirSync(location, { recursive: true });
    writeFileSync(path.join(location, "SKILL.md"), content);
    return { scope: "repo", location, workspace: WORKSPACE };
}

function contract(options: { global?: unknown; workspace?: unknown } = {}): Record<string, unknown> {
    return {
        roles: { worker: { skills: options.global ?? [] }, orchestrator: { skills: [] }, explorer: {} },
        ...(options.workspace !== undefined && { workspaces: { [WORKSPACE]: { roles: { explorer: { skills: options.workspace } } } } })
    };
}

test("a repository's own skill is open to every declared role until a role list names it", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-skill-roles-"));
    const base = { skill: SKILL, scope: installSkill(root.path), repositoryRoot: root.path };
    assert.deepEqual(resolveSkillRoleAssignment({ ...base, contract: contract() }), { roles: ALL_ROLES, roleAssignment: "default" });
    assert.deepEqual(resolveSkillRoleAssignment({ ...base, contract: contract({ workspace: [SKILL] }) }), {
        roles: ["explorer"],
        roleAssignment: "explicit"
    });
    assert.deepEqual(resolveSkillRoleAssignment({ ...base, contract: contract({ global: [SKILL], workspace: [SKILL] }) }), {
        roles: ["explorer", "worker"],
        roleAssignment: "explicit"
    });
    // A workspace list adds to the global one, so an empty one takes nothing away.
    const emptyInWorkspace = { ...contract({ global: [SKILL] }), workspaces: { [WORKSPACE]: { roles: { worker: { skills: [] } } } } };
    assert.deepEqual(resolveSkillRoleAssignment({ ...base, contract: emptyInWorkspace }), { roles: ["worker"], roleAssignment: "explicit" });
    // Another workspace's list says nothing about this one.
    const elsewhere = { ...base.scope, workspace: "owner/other" };
    assert.equal(resolveSkillRoleAssignment({ ...base, scope: elsewhere, contract: contract({ workspace: [SKILL] }) }).roleAssignment, "default");
});

test("only repository skills are open by default", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-skill-roles-"));
    const { location } = installSkill(root.path);
    const base = { skill: SKILL, repositoryRoot: root.path, contract: contract() };
    for (const scope of ["user", "admin", "system"] as const) {
        assert.deepEqual(resolveSkillRoleAssignment({ ...base, scope: { scope, location, workspace: null } }), {
            roles: [],
            roleAssignment: "explicit"
        });
    }
    assert.deepEqual(resolveSkillRoleAssignment({ ...base, scope: undefined }), UNAVAILABLE);
});

test("a repository skill that cannot be verified is unavailable, not open", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-skill-roles-"));
    const base = { skill: SKILL, repositoryRoot: root.path, contract: contract() };
    for (const content of ["no frontmatter", "---\nname: another-skill\n---\n", `---\nname: ${SKILL}\n---\n${"x".repeat(1024 * 1024)}`]) {
        assert.deepEqual(resolveSkillRoleAssignment({ ...base, scope: installSkill(root.path, content) }), UNAVAILABLE);
    }
    using other = mkdtempDisposableSync(path.join(tmpdir(), "autodev-skill-roles-other-"));
    const outside = installSkill(other.path);
    const linked = path.join(root.path, "linked");
    symlinkSync(outside.location, linked);
    assert.deepEqual(resolveSkillRoleAssignment({ ...base, scope: { ...outside, location: linked } }), UNAVAILABLE);
});

test("a malformed skill list grants nothing by default", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-skill-roles-"));
    const base = { skill: SKILL, scope: installSkill(root.path), repositoryRoot: root.path };
    for (const malformed of [contract({ workspace: "all" }), contract({ global: [1] }), { ...contract(), workspaces: [] }, {}]) {
        assert.deepEqual(resolveSkillRoleAssignment({ ...base, contract: malformed }), UNAVAILABLE);
    }
});

test("a role's skills are the ones its lists name and the ones its repository leaves open", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-role-skills-"));
    const home = path.join(root.path, "home");
    const repositoryRoot = path.join(root.path, "repo");
    const install = (base: string, name: string): string => {
        const directory = path.join(base, ".agents", "skills", name);
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\n---\n`);
        return directory;
    };
    mkdirSync(path.join(repositoryRoot, ".git"), { recursive: true });
    writeFileSync(path.join(repositoryRoot, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/${WORKSPACE}.git\n`);
    writeFileSync(path.join(repositoryRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    const shared = install(home, "shared");
    install(home, "not-granted");
    const own = install(repositoryRoot, "shared");
    install(repositoryRoot, "open");
    install(repositoryRoot, "for-explorer");
    // A directory without a skill in it offers none.
    mkdirSync(path.join(repositoryRoot, ".agents", "skills", "empty"));
    const policy = {
        roles: { worker: { skills: ["shared", "missing"] }, explorer: {} },
        workspaces: { [WORKSPACE]: { roles: { explorer: { skills: ["for-explorer"] } } } }
    };
    const skills = (role: string, repository: string | null) =>
        resolveRoleSkills({ contract: policy, role, roots: { home, codexHome: path.join(home, ".codex"), repositoryRoot: repository } }).map(
            ({ name, assignment, installed }) => [name, assignment, installed?.location ?? null]
        );

    assert.deepEqual(skills("worker", repositoryRoot), [
        ["missing", "explicit", null],
        ["open", "default", path.join(repositoryRoot, ".agents", "skills", "open")],
        ["shared", "explicit", own]
    ]);
    // The repository's own list for the role is followed, and another role's list keeps this one out.
    assert.deepEqual(
        skills("explorer", repositoryRoot).map(([name, assignment]) => [name, assignment]),
        [
            ["for-explorer", "explicit"],
            ["open", "default"]
        ]
    );
    assert.deepEqual(skills("worker", null), [
        ["missing", "explicit", null],
        ["shared", "explicit", shared]
    ]);
    // An undeclared role is offered nothing.
    assert.deepEqual(skills("constructor", repositoryRoot), []);
});
