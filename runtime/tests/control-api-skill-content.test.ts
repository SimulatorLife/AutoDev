import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { resetOperationHistoryForTests } from "../src/control-api/operation-audit.ts";
import { readPromptDetail } from "../src/control-api/prompt-catalog.ts";
import { readSkillContent } from "../src/control-api/skill-catalog.ts";
import { userSkillDirectories } from "../src/platform/user-level-skills.ts";
import { reloadExecutionContract } from "../src/shared/execution-contract.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

const SKILL_NAME = "release-checklist";
const SKILL_PATH = `.rulesync/skills/${SKILL_NAME}/SKILL.md`;
const ORIGINAL_SOURCE = `---
name: release-checklist
targets: []
description: Steps for cutting a release.
---

# Release checklist

Check the release.
`;
const REPOSITORY_SOURCE = ORIGINAL_SOURCE.replace("targets: []\n", "");

function harness(t: TestContext, options: { readonly installed?: boolean; readonly projectCopy?: string; readonly repositoryScoped?: boolean } = {}) {
    // The fixture root belongs to the test context: it is gone when the test
    // finishes, whether the test passed, failed or returned early.
    const root = temporaryDirectory(t, "autodev-skill-content-");
    const repositoryRoot = path.join(root, "repo");
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const skillPath = path.join(repositoryRoot, SKILL_PATH);
    mkdirSync(path.dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, options.repositoryScoped ? REPOSITORY_SOURCE : ORIGINAL_SOURCE, "utf8");

    // The installer links user-level skills into every canonical user directory.
    if (options.installed !== false) {
        for (const directory of userSkillDirectories(home)) {
            const installed = path.join(directory, SKILL_NAME);
            mkdirSync(path.dirname(installed), { recursive: true });
            symlinkSync(path.dirname(skillPath), installed, "dir");
        }
    }
    // A repository-scoped skill is generated into the repository's own skills directory.
    if (options.projectCopy !== undefined) {
        const projected = path.join(repositoryRoot, ".agents", "skills", SKILL_NAME, "SKILL.md");
        mkdirSync(path.dirname(projected), { recursive: true });
        writeFileSync(projected, options.projectCopy, "utf8");
    }
    cpSync(path.resolve(import.meta.dirname, "../../rulesync.jsonc"), path.join(repositoryRoot, "rulesync.jsonc"));
    symlinkSync(path.resolve(import.meta.dirname, "../../node_modules"), path.join(repositoryRoot, "node_modules"), "dir");

    const contractPath = path.join(root, "execution-contract.json");
    writeFileSync(
        contractPath,
        `${JSON.stringify(
            {
                roles: {
                    orchestrator: { kind: "primary", skills: [] },
                    worker: { kind: "subagent", skills: [SKILL_NAME] }
                },
                providers: {}
            },
            null,
            2
        )}\n`,
        "utf8"
    );

    const previousContract = process.env.CODEX_EXECUTION_CONTRACT_FILE;
    const previousHome = process.env.HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_EXECUTION_CONTRACT_FILE = contractPath;
    process.env.HOME = home;
    process.env.CODEX_HOME = codexHome;
    reloadExecutionContract();

    const environment = (): NodeJS.ProcessEnv => ({
        ...process.env,
        HOME: home,
        CODEX_HOME: codexHome
    });

    return {
        repositoryRoot,
        home,
        codexHome,
        skillPath,
        readSkill: () => readSkillContent(SKILL_NAME, repositoryRoot, environment()),
        readPrompt: (name: string) => readPromptDetail(name, repositoryRoot, environment()),
        restore: () => {
            if (previousContract === undefined) delete process.env.CODEX_EXECUTION_CONTRACT_FILE;
            else process.env.CODEX_EXECUTION_CONTRACT_FILE = previousContract;
            if (previousHome === undefined) delete process.env.HOME;
            else process.env.HOME = previousHome;
            if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
            else process.env.CODEX_HOME = previousCodexHome;
            reloadExecutionContract();
        }
    };
}

test("the canonical skill reader returns the RuleSync source without changing it", (t) => {
    const h = harness(t);
    try {
        const result = h.readSkill();
        assert.equal(result.status, "found");
        if (result.status !== "found") return;
        assert.equal(result.content.schema, "autodev-control-skill-content-v2");
        assert.equal(result.content.path, SKILL_PATH);
        assert.equal(result.content.content, ORIGINAL_SOURCE);
        assert.equal(readFileSync(h.skillPath, "utf8"), ORIGINAL_SOURCE);
    } finally {
        h.restore();
    }
});

test("the skill reader reports the Runtime's observation of the canonical source", (t) => {
    resetOperationHistoryForTests();
    const installed = harness(t);
    try {
        const result = installed.readSkill();
        assert.equal(result.status, "found");
        if (result.status !== "found") return;
        const status = result.content.reconciliation.status;
        // The Runtime reads the canonical source itself, so it has observed this very source.
        assert.equal(status.convergence, "converged");
        assert.equal(status.desiredGeneration, result.content.revision);
        assert.equal(status.observedGeneration, result.content.revision);
    } finally {
        installed.restore();
    }

    const missing = harness(t, { installed: false });
    try {
        const result = missing.readSkill();
        assert.equal(result.status, "found");
        if (result.status !== "found") return;
        const status = result.content.reconciliation.status;
        // Without the installed link the Runtime reports an unknown observation.
        assert.equal(status.convergence, "not-observed");
        assert.equal(status.desiredGeneration, result.content.revision);
        assert.equal(status.observedGeneration, null);
    } finally {
        missing.restore();
    }
});

test("a user-level skill is observed only when every user directory has its canonical link", (t) => {
    resetOperationHistoryForTests();
    const h = harness(t);
    try {
        const claudeLink = path.join(userSkillDirectories(h.home)[1]!, SKILL_NAME);
        rmSync(claudeLink);
        const result = h.readSkill();
        assert.equal(result.status, "found");
        if (result.status !== "found") return;
        assert.equal(result.content.reconciliation.status.convergence, "not-observed");
        assert.equal(result.content.reconciliation.status.observedGeneration, null);
    } finally {
        h.restore();
    }
});

test("a repository-scoped skill is observed when its generated copy carries the canonical body", (t) => {
    resetOperationHistoryForTests();
    const convergence = (projectCopy: string) => {
        const h = harness(t, { installed: false, projectCopy, repositoryScoped: true });
        try {
            const result = h.readSkill();
            assert.equal(result.status, "found");
            return result.status === "found" ? result.content.reconciliation.status : undefined;
        } finally {
            h.restore();
        }
    };
    // RuleSync rewrites the frontmatter; the body is what the agent reads.
    const generated = convergence(`---
name: release-checklist
description: >-
  Steps for cutting a release.
---
# Release checklist

Check the release.
`);
    assert.equal(generated?.convergence, "converged");
    assert.notEqual(generated?.observedGeneration, null);

    const stale = convergence(`---
name: release-checklist
description: Steps.
---
# Release checklist

An older body.
`);
    assert.notEqual(stale?.convergence, "converged");
    assert.equal(stale?.observedGeneration, null);
});

test("a prompt is observed live from its projection's body", (t) => {
    resetOperationHistoryForTests();
    const h = harness(t);
    try {
        const command = path.join(h.repositoryRoot, ".rulesync", "commands", "ship-notes.md");
        mkdirSync(path.dirname(command), { recursive: true });
        writeFileSync(
            command,
            `---
targets: ["*"]
description: Write the release notes.
---

Write the release notes.`,
            "utf8"
        );
        const projection = path.join(h.codexHome, "prompts", "ship-notes.md");
        mkdirSync(path.dirname(projection), { recursive: true });
        // The installer's projection: rewritten frontmatter, the same body.
        writeFileSync(
            projection,
            `---
description: >-
  Write the release notes.
---
Write the release notes.
`,
            "utf8"
        );

        const read = () => {
            const result = h.readPrompt("ship-notes");
            assert.equal(result.status, "found");
            if (result.status !== "found") {
                throw new Error("the ship-notes prompt is missing, so its reconciliation cannot be read");
            }
            return { revision: result.detail.revision, status: result.detail.reconciliation.status };
        };
        const projected = read();
        assert.equal(projected?.status.convergence, "converged");
        assert.equal(projected?.status.observedGeneration, projected?.revision);
        assert.equal(typeof projected?.status.lastApplyAt, "string");
        assert.equal(typeof projected?.status.lastObservationAt, "string");

        writeFileSync(projection, "---\ndescription: Old.\n---\nAn older prompt.\n", "utf8");
        const stale = read();
        assert.notEqual(stale?.status.convergence, "converged");
        assert.equal(stale?.status.observedGeneration, null);
    } finally {
        h.restore();
    }
});
