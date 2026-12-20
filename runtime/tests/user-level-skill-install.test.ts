import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { checkUserLevelSkillLinks } from "../src/platform/install-check.ts";
import { replaceSkillSymlinks, staleUserSkillLinks } from "../src/platform/install-materializer.ts";
import { doesSkillLinkMatch, linkSkillSource } from "../src/platform/runtime-files.ts";
import { userSkillDirectories } from "../src/platform/user-level-skills.ts";

const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-user-level-skills-"));
    createdRoots.push(root);
    return root;
}

function createSkill(skillsRoot: string, name: string, userLevel: boolean): string {
    const directory = path.join(skillsRoot, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
        path.join(directory, "SKILL.md"),
        `---
name: ${name}
description: Fixture skill.
${userLevel ? "targets: []\n" : ""}---
# ${name}
`,
        "utf8"
    );
    return directory;
}

function captureLines(run: () => void): string[] {
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        lines.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    try {
        run();
    } finally {
        process.stdout.write = original;
    }
    return lines.map((line) => line.trim()).filter((line) => line.length > 0);
}

test("materialization links user-level skills into every directory and removes only stale canonical links", () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const skillsRoot = path.join(root, "repo", ".rulesync", "skills");
    const active = createSkill(skillsRoot, "active", true);
    const retired = createSkill(skillsRoot, "retired", false);
    const directories = userSkillDirectories(home);

    for (const directory of directories) {
        mkdirSync(directory, { recursive: true });
        symlinkSync(retired, path.join(directory, "retired"), "dir");
    }

    const claudeSkills = directories[1]!;
    const ownedDirectory = path.join(claudeSkills, "operator-skill");
    mkdirSync(ownedDirectory);
    writeFileSync(path.join(ownedDirectory, "SKILL.md"), "# operator-owned\n", "utf8");

    const ownedLinkSource = path.join(root, "operator-link-source");
    mkdirSync(ownedLinkSource);
    writeFileSync(path.join(ownedLinkSource, "SKILL.md"), "# operator-owned link\n", "utf8");
    const ownedLink = path.join(claudeSkills, "operator-linked-skill");
    symlinkSync(ownedLinkSource, ownedLink, "dir");

    assert.deepEqual(staleUserSkillLinks(skillsRoot, directories, ["active"]), [
        path.join(directories[0]!, "retired"),
        path.join(directories[1]!, "retired")
    ]);

    replaceSkillSymlinks(codexHome, skillsRoot, directories);

    for (const directory of directories) {
        assert.equal(doesSkillLinkMatch(active, path.join(directory, "active")), true);
        assert.equal(existsSync(path.join(directory, "retired")), false);
    }
    assert.equal(readFileSync(path.join(ownedDirectory, "SKILL.md"), "utf8"), "# operator-owned\\n");
    assert.equal(existsSync(ownedLink), true);
    assert.equal(readFileSync(path.join(ownedLink, "SKILL.md"), "utf8"), "# operator-owned link\\n");
});

test("materialization refuses to replace a non-symlink Claude skill directory", () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const skillsRoot = path.join(root, "repo", ".rulesync", "skills");
    const active = createSkill(skillsRoot, "active", true);
    const directories = userSkillDirectories(home);
    const ownedDirectory = path.join(directories[1]!, "active");
    mkdirSync(ownedDirectory, { recursive: true });
    const ownedDocument = path.join(ownedDirectory, "SKILL.md");
    writeFileSync(ownedDocument, "# operator-owned\\n", "utf8");

    assert.throws(() => replaceSkillSymlinks(path.join(home, ".codex"), skillsRoot, directories), /refusing to replace directory/u);
    assert.equal(readFileSync(ownedDocument, "utf8"), "# operator-owned\\n");
    assert.equal(doesSkillLinkMatch(active, path.join(directories[0]!, "active")), true);
});

test("install check reports a missing Claude skill link as drift", () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const skillsRoot = path.join(root, "repo", ".rulesync", "skills");
    const active = createSkill(skillsRoot, "active", true);
    const directories = userSkillDirectories(home);
    linkSkillSource(active, path.join(directories[0]!, "active"));

    const failures = { value: 0 };
    const lines = captureLines(() => checkUserLevelSkillLinks(skillsRoot, directories, failures));

    assert.equal(failures.value, 1);
    assert.deepEqual(
        lines.filter((line) => line.startsWith("missing-or-drifted skill link")),
        [`missing-or-drifted skill link ${path.join(directories[1]!, "active")}`]
    );
});
