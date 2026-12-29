import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadWorkspaceCatalog, readWorkspaceCatalogFile, WorkspaceCatalogError } from "../src/config/workspace-catalog.ts";
import {
    ClickHouseTelemetryClient,
    ConfigRepository,
    parseRuleSyncCommand,
    parseRuleSyncFrontmatter,
    parseRuleSyncMcpTargetInventory,
    readPermissionPolicyFile,
    RuleSyncCommandValidationError,
    RuleSyncRepository,
    RuleSyncSkillSourceUnavailableError,
    RuleSyncSkillValidationError
} from "../src/index.ts";

function git(repositoryRoot: string, arguments_: readonly string[]): void {
    execFileSync("git", ["-C", repositoryRoot, ...arguments_], {
        stdio: "ignore"
    });
}

test("the canonical parser answers what a command's source says", () => {
    // The parser is what reads a command's front matter, and it is exported
    // because a reader that has not written the source yet still has to ask the
    // same question of the same text. A second front-matter reader in that
    // reader would be a second answer to the same question.
    const parsed = parseRuleSyncCommand("dry", "---\ntargets: [codexcli]\ndescription: Review source.\n---\n\n# Audit\n\nUse a dry run.\n");
    assert.equal(parsed.name, "dry");
    assert.equal(parsed.prompt, "# Audit\n\nUse a dry run.");
    assert.equal(parsed.description, "Review source.");
    assert.deepEqual(parsed.targets, ["codexcli"]);

    assert.throws(() => parseRuleSyncCommand("dry", "# Audit\n\nNo frontmatter.\n"), RuleSyncCommandValidationError);
});

test("the shared RuleSync frontmatter decoder uses YAML semantics", () => {
    const result = parseRuleSyncFrontmatter(
        '---\r\nname: audit\r\n"targets":\r\n  - copilot\r\ndescription: >-\r\n  Review\r\n  changes.\r\n---\r\nBody.\r\n'
    );
    assert.equal(result.kind, "valid");
    if (result.kind !== "valid") assert.fail("expected valid metadata");
    assert.deepEqual(result.metadata.targets, ["copilot"]);
    assert.equal(result.metadata.description, "Review changes.");
    assert.equal(result.body, "Body.\r\n");
    for (const [source, kind] of [
        ["No frontmatter.", "missing"],
        ["---\nname: [\n---\n", "invalid_yaml"],
        ["---\n- audit\n---\n", "not_mapping"],
        ["---\ntargets: []\ntargets: [copilot]\n---\n", "invalid_yaml"]
    ] as const) {
        assert.equal(parseRuleSyncFrontmatter(source).kind, kind);
    }
    for (const targets of ["null", "copilot", "[1]"]) {
        assert.throws(() => parseRuleSyncCommand("audit", `---\ntargets: ${targets}\n---\nBody.\n`), RuleSyncCommandValidationError);
    }
});

test("RuleSyncRepository loads canonical RuleSync sources", () => {
    const repository = new RuleSyncRepository();
    const commands = repository.loadCommands();
    assert.equal(commands.valid, true);
    assert.ok(commands.commands.length > 0);
    const dryCommand = commands.commands.find((command) => command.name === "dry");
    assert.ok(dryCommand);
    assert.ok(dryCommand.description?.length);
    assert.deepEqual(dryCommand.targets, ["*"]);
    assert.ok(dryCommand.prompt.length > 0);

    const hooks = repository.loadHooksState("codexcli");
    assert.equal(hooks.valid, true);
    assert.ok(hooks.events.length > 0);
    assert.ok(hooks.events.some((hook) => hook.event === "sessionStart"));

    const skills = repository.loadSkills();
    assert.equal(skills.valid, true);
    assert.ok(skills.skills.length > 0);
    assert.ok(skills.skills.some((s) => s.name === "orchestration"));
    assert.ok(
        skills.skills.every(
            (skill) => skill.path === `.rulesync/skills/${skill.name}/SKILL.md` && skill.description !== `RuleSync skill ${skill.name}`
        )
    );

    const mcps = repository.loadMcpState();
    assert.equal(mcps.valid, true);
    assert.ok(mcps.servers.some((server) => server.name === "lsp"));
    assert.equal(
        mcps.servers.some((server) => server.name === "autodev_spawn"),
        false
    );
    const context7 = mcps.servers.find((server) => server.name === "context7");
    assert.deepEqual(context7?.targetOverrides, [
        { target: "antigravity-cli", enabled: false },
        { target: "claudecode", enabled: false },
        { target: "claudedesktop", enabled: false },
        { target: "codexcli", enabled: false, defaultToolsApprovalMode: "approve" },
        { target: "copilotcli", enabled: false }
    ]);
});

test("RuleSyncRepository reads bounded Git command history and compares it with the working tree", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-history-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        const commandPath = path.join(commandsDirectory, "audit.md");
        const first = "---\ntargets: [codexcli]\ndescription: Audit source.\n---\n\n# Audit\n\nReview the source.\n";
        const second = first.replace("Review the source.", "Review the canonical source.");
        const workingTree = second.replace("Review the canonical source.", "Review the current canonical source.");
        await writeFile(commandPath, first);
        git(repositoryRoot, ["init", "-q"]);
        git(repositoryRoot, ["config", "user.name", "AutoDev Tests"]);
        git(repositoryRoot, ["config", "user.email", "autodev-tests@example.invalid"]);
        git(repositoryRoot, ["add", ".rulesync/commands/audit.md"]);
        git(repositoryRoot, ["commit", "-q", "-m", "Initial command"]);

        await writeFile(commandPath, second);
        git(repositoryRoot, ["add", ".rulesync/commands/audit.md"]);
        git(repositoryRoot, ["commit", "-q", "-m", "Update command"]);
        await writeFile(commandPath, workingTree);

        const repository = new RuleSyncRepository(repositoryRoot);
        const history = repository.loadCommandHistory("audit");
        assert.ok(history);
        assert.equal(history.status, "available");
        assert.equal(history.hasMore, false);
        assert.equal(history.versions.length, 2);
        assert.equal(history.versions[0]?.versionHash.length, 40);
        assert.ok(Number.isFinite(Date.parse(history.versions[0]?.updatedAt ?? "")));

        const previous = history.versions[1];
        assert.ok(previous);
        const version = repository.loadCommandVersion("audit", previous.versionHash);
        assert.equal(version.status, "found");
        assert.equal(version.status === "found" ? version.version.content : "", first);
        assert.match(version.status === "found" ? version.version.diff : "", /-Review the source\./u);
        assert.match(version.status === "found" ? version.version.diff : "", /\+Review the current canonical source\./u);
        // A revision nobody committed is an unknown version, not an unreadable
        // source: the repository answered, and its answer was "no such commit".
        assert.deepEqual(repository.loadCommandVersion("audit", "0".repeat(40)), {
            status: "not-found"
        });
        assert.equal(repository.loadCommandHistory("../audit"), null);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository bounds command history and reports older revisions", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-history-bound-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        const commandPath = path.join(commandsDirectory, "audit.md");
        git(repositoryRoot, ["init", "-q"]);
        git(repositoryRoot, ["config", "user.name", "AutoDev Tests"]);
        git(repositoryRoot, ["config", "user.email", "autodev-tests@example.invalid"]);

        for (let revision = 0; revision < 21; revision += 1) {
            await writeFile(
                commandPath,
                `---\ntargets: [codexcli]\ndescription: Audit revision ${revision}.\n---\n\n# Audit\n\nRevision ${revision}.\n`
            );
            git(repositoryRoot, ["add", ".rulesync/commands/audit.md"]);
            git(repositoryRoot, ["commit", "-q", "-m", `Command revision ${revision}`]);
        }

        const history = new RuleSyncRepository(repositoryRoot).loadCommandHistory("audit");
        assert.ok(history);
        assert.equal(history.status, "available");
        assert.equal(history.versions.length, 20);
        assert.equal(history.hasMore, true);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository pages a command's committed history and opens a revision from an older page", async () => {
    // The history is one ordered list, so a page is a window onto it: the first
    // page answers "what are the newest revisions", the second "what comes
    // after them", and the last says there is nothing after it. A revision an
    // operator reached by paging back is older than the newest page, so it has
    // to be openable even though no single page lists it and the first.
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-history-page-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        const commandPath = path.join(commandsDirectory, "audit.md");
        git(repositoryRoot, ["init", "-q"]);
        git(repositoryRoot, ["config", "user.name", "AutoDev Tests"]);
        git(repositoryRoot, ["config", "user.email", "autodev-tests@example.invalid"]);

        const revisions: string[] = [];
        for (let revision = 0; revision < 25; revision += 1) {
            await writeFile(
                commandPath,
                `---\ntargets: [codexcli]\ndescription: Audit revision ${revision}.\n---\n\n# Audit\n\nRevision ${revision}.\n`
            );
            git(repositoryRoot, ["add", ".rulesync/commands/audit.md"]);
            git(repositoryRoot, ["commit", "-q", "-m", `Command revision ${revision}`]);
            revisions.push(
                execFileSync("git", ["-C", repositoryRoot, "rev-parse", "HEAD"], {
                    encoding: "utf8"
                }).trim()
            );
        }

        const repository = new RuleSyncRepository(repositoryRoot);
        const newest = repository.loadCommandHistory("audit");
        assert.ok(newest);
        assert.equal(newest.status, "available");
        assert.equal(newest.versions.length, 20);
        assert.equal(newest.hasMore, true);
        assert.equal(newest.versions[0]?.versionHash, revisions[24]);

        const older = repository.loadCommandHistory("audit", {
            offset: 20,
            limit: 20
        });
        assert.ok(older);
        assert.equal(older.status, "available");
        assert.equal(older.versions.length, 5);
        assert.equal(older.hasMore, false);
        assert.equal(older.versions[0]?.versionHash, revisions[4]);

        // The oldest revision is on the second page only, and it still opens.
        const oldest = revisions[0];
        assert.ok(oldest);
        const version = repository.loadCommandVersion("audit", oldest);
        assert.equal(version.status, "found");
        assert.equal(version.status === "found" ? version.version.versionHash : "", oldest);
        assert.match(version.status === "found" ? version.version.content : "", /Revision 0\./u);

        // A page that is not a window onto the history is refused rather than
        // clamped: a clamped page would answer a different question.
        assert.throws(() => repository.loadCommandHistory("audit", { offset: -1, limit: 20 }), RuleSyncCommandValidationError);
        assert.throws(() => repository.loadCommandHistory("audit", { offset: 0, limit: 0 }), RuleSyncCommandValidationError);
        assert.throws(() => repository.loadCommandHistory("audit", { offset: 0, limit: 101 }), RuleSyncCommandValidationError);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository does not offer a commit that never changed the command as a version of it", async () => {
    // A commit hash is well formed and the file exists at that commit, but the
    // commit never touched the command -- so it is not a version of the
    // command, and offering it would show an operator a "revision" that never
    // changed the prompt.
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-untouched-commit-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        const commandPath = path.join(commandsDirectory, "audit.md");
        git(repositoryRoot, ["init", "-q"]);
        git(repositoryRoot, ["config", "user.name", "AutoDev Tests"]);
        git(repositoryRoot, ["config", "user.email", "autodev-tests@example.invalid"]);
        await writeFile(commandPath, "---\ndescription: Audit source.\n---\n\n# Audit\n\nRevision 0.\n");
        git(repositoryRoot, ["add", ".rulesync/commands/audit.md"]);
        git(repositoryRoot, ["commit", "-q", "-m", "Command revision 0"]);
        await writeFile(path.join(repositoryRoot, "README.md"), "# Repo\n");
        git(repositoryRoot, ["add", "README.md"]);
        git(repositoryRoot, ["commit", "-q", "-m", "An unrelated commit"]);
        const unrelated = execFileSync("git", ["-C", repositoryRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

        const repository = new RuleSyncRepository(repositoryRoot);
        // A commit that never touched the command is not a version of it. The
        // repository answered, so this is an unknown version and not an unreadable
        // source.
        assert.deepEqual(repository.loadCommandVersion("audit", unrelated), {
            status: "not-found"
        });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository distinguishes unavailable Git history from an empty command history", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-no-git-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        await writeFile(path.join(commandsDirectory, "audit.md"), "---\ndescription: Audit source.\n---\n\n# Audit\n");
        const repository = new RuleSyncRepository(repositoryRoot);
        assert.deepEqual(repository.loadCommandHistory("audit"), {
            status: "unavailable",
            versions: [],
            hasMore: false
        });
        // The command is there and the repository is not a Git work tree, so the
        // committed version cannot be read. That is not the same as the revision
        // not existing: the read could not be made.
        const unreadable = repository.loadCommandVersion("audit", "a".repeat(40));
        assert.equal(unreadable.status, "unreadable");
        assert.match(unreadable.status === "unreadable" ? unreadable.reason : "", /Git work tree/u);
        git(repositoryRoot, ["init", "-q"]);
        assert.deepEqual(repository.loadCommandHistory("audit"), {
            status: "available",
            versions: [],
            hasMore: false
        });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository reports a committed repository whose command file has no history yet as available and empty", async () => {
    // The third "no history" shape, and the one that does not go through the
    // unavailable probe at all: `git log -- <path>` succeeds with no output
    // because the repository has commits but never had this file. It must not be
    // reported as unavailable -- nothing is broken -- and it must not be
    // reported as a version either. Pinned because it shares its outcome
    // ("available", no versions) with the empty-repository case while arriving by
    // a different path, so a refactor that collapsed the two would still pass the
    // other two tests.
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-untracked-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        await writeFile(path.join(commandsDirectory, "audit.md"), "---\ndescription: Audit source.\n---\n\n# Audit\n");
        git(repositoryRoot, ["init", "-q"]);
        git(repositoryRoot, ["config", "user.name", "AutoDev Tests"]);
        git(repositoryRoot, ["config", "user.email", "autodev-tests@example.invalid"]);
        // One commit, but it does not include the command file.
        await writeFile(path.join(repositoryRoot, "README.md"), "# Repo\n");
        git(repositoryRoot, ["add", "README.md"]);
        git(repositoryRoot, ["commit", "-q", "-m", "Initial commit"]);

        const repository = new RuleSyncRepository(repositoryRoot);
        assert.deepEqual(repository.loadCommandHistory("audit"), {
            status: "available",
            versions: [],
            hasMore: false
        });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository reads a canonical command and exposes no write surface", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-read-"));
    try {
        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        const commandPath = path.join(commandsDirectory, "audit.md");
        const original = "---\ntargets: [codexcli]\ndescription: Inspect the repository.\n---\n\n# Audit\n\nReview the source.\n";
        await writeFile(commandPath, original);

        const repository = new RuleSyncRepository(repositoryRoot);
        const catalogue = repository.loadCommands();
        assert.equal(catalogue.valid, true);
        const command = catalogue.commands[0];
        assert.ok(command);
        assert.equal(command.name, "audit");
        assert.equal(command.description, "Inspect the repository.");
        assert.deepEqual(command.targets, ["codexcli"]);
        assert.equal(command.content, original);
        assert.equal(command.revision, createHash("sha256").update(original, "utf8").digest("hex"));

        const read = repository.loadCommand("audit");
        assert.equal(read.status, "found");

        // The canonical command is read, never written. A repository that could
        // rewrite it could rewrite the prompt every role is given.
        const surface = repository as unknown as Record<string, unknown>;
        for (const writer of ["updateCommand", "updateSkillSource", "createSkill", "updateHookEvent"]) {
            assert.equal(surface[writer], undefined);
        }
        assert.equal(await readFile(commandPath, "utf8"), original);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository refuses a symlinked canonical command root", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-root-"));
    const externalRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-external-"));
    try {
        const externalCommands = path.join(externalRoot, ".rulesync", "commands");
        await mkdir(externalCommands, { recursive: true });
        const content = "---\ntargets: [codexcli]\ndescription: External command.\n---\n\nReview.\n";
        await writeFile(path.join(externalCommands, "audit.md"), content);
        await symlink(path.join(externalRoot, ".rulesync"), path.join(repositoryRoot, ".rulesync"), "dir");

        const repository = new RuleSyncRepository(repositoryRoot);
        const catalogue = repository.loadCommands();
        assert.equal(catalogue.valid, false);
        // The command outside the workspace is not offered as the workspace's own.
        assert.equal(catalogue.commands.length, 0);
        assert.notEqual(repository.loadCommand("audit").status, "found");
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
        await rm(externalRoot, { recursive: true, force: true });
    }
});

test("RuleSync command catalog distinguishes an absent, empty, and invalid source", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-commands-state-"));
    try {
        const repository = new RuleSyncRepository(repositoryRoot);
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: null,
            issues: [],
            commands: []
        });

        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: true,
            issues: [],
            commands: []
        });

        const commandPath = path.join(commandsDirectory, "audit.md");
        await writeFile(commandPath, "No command frontmatter.");
        // The parser names the command; that string is what an operator searches
        // for, so it is carried through instead of a generic walk failure.
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: false,
            issues: [
                {
                    location: ".rulesync/commands/audit.md",
                    message: 'Command "audit" must have valid YAML frontmatter.'
                }
            ],
            commands: []
        });

        await writeFile(
            commandPath,
            "---\ntargets: [codexcli, claudecode]\ndescription: Review canonical sources.\n---\n\n# Audit\n\nCheck the source tree.\n"
        );
        const state = repository.loadCommands();
        assert.equal(state.valid, true);
        assert.deepEqual(state.commands, [
            {
                name: "audit",
                path: ".rulesync/commands/audit.md",
                kind: "command",
                content: "---\ntargets: [codexcli, claudecode]\ndescription: Review canonical sources.\n---\n\n# Audit\n\nCheck the source tree.\n",
                prompt: "# Audit\n\nCheck the source tree.",
                revision: createHash("sha256")
                    .update(
                        "---\ntargets: [codexcli, claudecode]\ndescription: Review canonical sources.\n---\n\n# Audit\n\nCheck the source tree.\n",
                        "utf8"
                    )
                    .digest("hex"),
                description: "Review canonical sources.",
                targets: ["codexcli", "claudecode"]
            }
        ]);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository tells an absent command from one it could not read", async () => {
    // The detail read answers three different questions -- is the prompt there,
    // is it not there, or could it not be read -- and a caller that collapses
    // the last two tells an operator their prompt is gone when the file is
    // there and unreadable. The catalogue already tells them apart; the detail
    // read has to as well.
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-read-"));
    try {
        const repository = new RuleSyncRepository(repositoryRoot);
        // An absent commands directory holds no command, so the prompt is not
        // there: a measured absence, not a failed read.
        assert.deepEqual(repository.loadCommand("audit"), { status: "not-found" });

        const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
        await mkdir(commandsDirectory, { recursive: true });
        // The directory is there and holds no such command.
        assert.deepEqual(repository.loadCommand("audit"), { status: "not-found" });

        const commandPath = path.join(commandsDirectory, "audit.md");
        await writeFile(commandPath, "No command frontmatter.");
        // The file is there and could not be parsed. The catalogue says the same
        // thing about it, and names the command, so the detail names it too.
        const unreadable = repository.loadCommand("audit");
        assert.equal(unreadable.status, "unreadable");
        assert.match(unreadable.status === "unreadable" ? unreadable.reason : "", /must have valid YAML frontmatter/u);

        await writeFile(commandPath, "---\ntargets: [codexcli]\ndescription: Review canonical sources.\n---\n\n# Audit\n\nCheck the source tree.\n");
        const found = repository.loadCommand("audit");
        assert.equal(found.status, "found");
        assert.equal(found.status === "found" ? found.command.name : "", "audit");
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync catalogs reject a symlinked canonical .rulesync root", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-root-"));
    const externalRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-external-"));
    try {
        await mkdir(path.join(externalRoot, ".rulesync", "commands"), {
            recursive: true
        });
        await mkdir(path.join(externalRoot, ".rulesync", "skills", "audit"), {
            recursive: true
        });
        await writeFile(
            path.join(externalRoot, ".rulesync", "commands", "audit.md"),
            "---\ntargets: [codexcli]\ndescription: External command.\n---\n\nReview.\n"
        );
        await writeFile(
            path.join(externalRoot, ".rulesync", "skills", "audit", "SKILL.md"),
            "---\nname: audit\ndescription: External skill.\n---\n\nReview.\n"
        );
        await symlink(path.join(externalRoot, ".rulesync"), path.join(repositoryRoot, ".rulesync"), "dir");

        const repository = new RuleSyncRepository(repositoryRoot);
        // Asserting `valid === false` alone is what let this defect exist: the flag
        // said "the catalog is broken" without saying that the *canonical root* is a
        // symlink, which is a different repair from a bad file inside a real one.
        assert.deepEqual(repository.loadCommands().issues, [
            {
                location: ".rulesync",
                message: '".rulesync" is a symbolic link, and canonical RuleSync sources are read from the repository itself.'
            }
        ]);
        assert.equal(repository.loadCommands().valid, false);
        assert.deepEqual(repository.loadSkills().issues, [
            {
                location: ".rulesync",
                message: '".rulesync" is a symbolic link, and canonical RuleSync sources are read from the repository itself.'
            }
        ]);
        assert.equal(repository.loadSkills().valid, false);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
        await rm(externalRoot, { recursive: true, force: true });
    }
});

test("RuleSync catalogs name the canonical directory fault, not just an invalid flag", async () => {
    const holder = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-canonical-"));
    const repositoryRoot = path.join(holder, "repository-root");
    try {
        // A repository root that is a regular file cannot contain `.rulesync`, so
        // resolving the canonical directory fails with ENOTDIR. That is neither
        // "absent" nor "an invalid catalog", and used to be reported as the latter.
        await writeFile(repositoryRoot, "This repository root is a file.");
        const fileRootState = new RuleSyncRepository(repositoryRoot).loadCommands();
        assert.equal(fileRootState.valid, false);
        assert.equal(fileRootState.commands.length, 0);
        // The resolver resolves symlinks before it joins `.rulesync`, so the test
        // asserts what the operator is shown rather than rebuilding that path here.
        assert.equal(fileRootState.issues.length, 1);
        assert.match(String(fileRootState.issues[0]?.location), /[/\\]\.rulesync$/u);
        assert.match(String(fileRootState.issues[0]?.message), /could not be read: a path component is not a directory\.$/u);

        const repository = new RuleSyncRepository(holder);
        await mkdir(path.join(holder, ".rulesync"), { recursive: true });

        // ".rulesync" present but not a directory.
        await rm(path.join(holder, ".rulesync"), { recursive: true });
        await writeFile(path.join(holder, ".rulesync"), "Not a directory.");
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync",
                    message: '".rulesync" exists but is not a directory.'
                }
            ],
            skills: []
        });

        // The child being a regular file is a different path and a different
        // message from the root above.
        await rm(path.join(holder, ".rulesync"));
        await mkdir(path.join(holder, ".rulesync"), { recursive: true });
        await writeFile(path.join(holder, ".rulesync", "commands"), "x");
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: false,
            issues: [
                {
                    location: ".rulesync/commands",
                    message: '".rulesync/commands" exists but is not a directory.'
                }
            ],
            commands: []
        });

        // A child symlink names the child, so an operator is not sent to fix the
        // root when the root is fine.
        await rm(path.join(holder, ".rulesync", "commands"));
        await mkdir(path.join(holder, "external", "commands"), {
            recursive: true
        });
        await symlink(path.join(holder, "external", "commands"), path.join(holder, ".rulesync", "commands"), "dir");
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: false,
            issues: [
                {
                    location: ".rulesync/commands",
                    message: '".rulesync/commands" is a symbolic link, and canonical RuleSync sources are read from the repository itself.'
                }
            ],
            commands: []
        });

        // A repository root that does not exist is not observed and carries no
        // fault: nothing about its contents was observed to be wrong.
        const absentRepository = new RuleSyncRepository(path.join(holder, "absent"));
        assert.deepEqual(absentRepository.loadCommands(), {
            source: ".rulesync/commands",
            valid: null,
            issues: [],
            commands: []
        });
    } finally {
        await rm(holder, { recursive: true, force: true });
    }
});

test("RuleSync command entries that are not regular files name themselves", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-command-entry-"));
    const commandsDirectory = path.join(repositoryRoot, ".rulesync", "commands");
    try {
        await mkdir(commandsDirectory, { recursive: true });
        const repository = new RuleSyncRepository(repositoryRoot);

        // A directory named like a command is not a command with a bad header.
        await mkdir(path.join(commandsDirectory, "notes.md"));
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: false,
            issues: [
                {
                    location: ".rulesync/commands/notes.md",
                    message: '".rulesync/commands/notes.md" exists but is not a regular file.'
                }
            ],
            commands: []
        });
        await rm(path.join(commandsDirectory, "notes.md"), { recursive: true });

        const command = "---\ntargets: [codexcli]\ndescription: Audit command.\n---\n\nReview.\n";
        await writeFile(path.join(repositoryRoot, "outside.md"), command);
        await symlink(path.join(repositoryRoot, "outside.md"), path.join(commandsDirectory, "linked.md"));
        assert.deepEqual(repository.loadCommands(), {
            source: ".rulesync/commands",
            valid: false,
            issues: [
                {
                    location: ".rulesync/commands/linked.md",
                    message: '".rulesync/commands/linked.md" is a symbolic link, and canonical commands are read from the repository itself.'
                }
            ],
            commands: []
        });
        assert.equal(repository.loadCommands().valid, false);

        // Entries that are not commands are not faults and do not stop the walk.
        await rm(path.join(commandsDirectory, "linked.md"));
        await writeFile(path.join(commandsDirectory, "notes.txt"), "Ignore me.");
        await writeFile(path.join(commandsDirectory, "audit.md"), command);
        const state = repository.loadCommands();
        assert.equal(state.valid, true);
        assert.deepEqual(state.issues, []);
        assert.deepEqual(
            state.commands.map((item) => item.name),
            ["audit"]
        );
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync skill frontmatter faults name the field that is wrong", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-skill-frontmatter-"));
    const skillsDirectory = path.join(repositoryRoot, ".rulesync", "skills");
    try {
        await mkdir(path.join(skillsDirectory, "audit"), { recursive: true });
        const skillPath = path.join(skillsDirectory, "audit", "SKILL.md");
        const repository = new RuleSyncRepository(repositoryRoot);

        // A name that disagrees with its directory means the skill cannot be
        // addressed by the name it declares, which is a different repair from a
        // missing description and was previously the same bare flag.
        await writeFile(skillPath, "---\nname: Release\ndescription: Cut a release.\n---\n\nSteps.\n");
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync/skills/audit/SKILL.md",
                    message:
                        'The skill frontmatter declares "Release", but the directory is "audit". A skill must be addressable by the name it declares.'
                }
            ],
            skills: []
        });

        // A missing description, an empty one, and frontmatter that is not a
        // mapping are three faults that otherwise all render as a blank cell.
        await writeFile(skillPath, "---\nname: audit\n---\n\nSteps.\n");
        assert.equal(repository.loadSkills().issues[0]?.message, "The skill frontmatter must declare a description string.");

        await writeFile(skillPath, '---\nname: audit\ndescription: "  "\n---\n\nSteps.\n');
        assert.equal(repository.loadSkills().issues[0]?.message, "The skill frontmatter declares an empty description.");

        await writeFile(skillPath, "---\n- audit\n- release\n---\n\nSteps.\n");
        assert.equal(repository.loadSkills().issues[0]?.message, "The skill frontmatter must be a mapping of fields.");

        await writeFile(skillPath, "---\nname: audit\ndescription: Review.\ntargets: copilot\n---\n");
        assert.equal(repository.loadSkills().issues[0]?.message, "The skill frontmatter targets must be a string array.");

        // Frontmatter that is not YAML names the file, like every other fault here.
        await writeFile(skillPath, "---\nname: [audit\n---\n\nSteps.\n");
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync/skills/audit/SKILL.md",
                    message: '".rulesync/skills/audit/SKILL.md" frontmatter is not valid YAML.'
                }
            ],
            skills: []
        });

        // A directory name the loader cannot address is named as such rather than
        // skipped, which would report a shorter catalog than the directory holds.
        await rm(path.join(skillsDirectory, "audit"), { recursive: true });
        await mkdir(path.join(skillsDirectory, "Not A Name"), { recursive: true });
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync/skills/Not A Name",
                    message: '"Not A Name" is not a usable skill directory name: expected lowercase letters, digits, and hyphens.'
                }
            ],
            skills: []
        });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync skill catalog distinguishes an absent, empty, and invalid source", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-skills-state-"));
    try {
        const repository = new RuleSyncRepository(repositoryRoot);
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: null,
            issues: [],
            skills: []
        });

        const skillsDirectory = path.join(repositoryRoot, ".rulesync", "skills");
        await mkdir(skillsDirectory, { recursive: true });
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: true,
            issues: [],
            skills: []
        });

        const skillDirectory = path.join(skillsDirectory, "audit");
        await mkdir(skillDirectory);
        const skillPath = path.join(skillDirectory, "SKILL.md");
        await writeFile(skillPath, "Not a RuleSync skill document.");
        // A SKILL.md with no frontmatter is a different repair from a symlinked
        // directory or a name mismatch, and the page could not tell them apart.
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync/skills/audit/SKILL.md",
                    message: '".rulesync/skills/audit/SKILL.md" must have YAML frontmatter.'
                }
            ],
            skills: []
        });

        await writeFile(skillPath, "---\nname: audit\ndescription: Check the source catalog.\n---\n\nInspect source state.\n");
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: true,
            issues: [],
            skills: [
                {
                    name: "audit",
                    description: "Check the source catalog.",
                    path: ".rulesync/skills/audit/SKILL.md"
                }
            ]
        });

        const externalSkillPath = path.join(repositoryRoot, "external-SKILL.md");
        await writeFile(externalSkillPath, "---\nname: audit\ndescription: External content.\n---\n");
        await rm(skillPath);
        await symlink(externalSkillPath, skillPath);
        // A symlinked SKILL.md and a symlinked skill directory are different faults
        // at different paths, and the page reported both as one flag.
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync/skills/audit/SKILL.md",
                    message: '".rulesync/skills/audit/SKILL.md" is not a regular file in the skill directory.'
                }
            ],
            skills: []
        });

        await rm(skillPath);
        await rm(skillDirectory, { recursive: true });
        await symlink(externalSkillPath, skillDirectory, "dir");
        assert.deepEqual(repository.loadSkills(), {
            source: ".rulesync/skills",
            valid: false,
            issues: [
                {
                    location: ".rulesync/skills/audit",
                    message: '".rulesync/skills/audit" is a symbolic link, and canonical skills are read from the repository itself.'
                }
            ],
            skills: []
        });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository reads the exact canonical skill source", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-source-"));
    try {
        const skillDirectory = path.join(repositoryRoot, ".rulesync", "skills", "audit");
        await mkdir(skillDirectory, { recursive: true });
        const skillPath = path.join(skillDirectory, "SKILL.md");
        const original = '---\nname: audit\ndescription: "An exact description."\ncustom: [one, two]\n---\n\n# Audit\n\nPreserve  exact markdown.\n';
        await writeFile(skillPath, original);
        const repository = new RuleSyncRepository(repositoryRoot);
        const detail = repository.readSkillSource("audit");
        assert.equal(detail.content, original);
        assert.equal(detail.path, ".rulesync/skills/audit/SKILL.md");
        assert.equal(detail.revision, createHash("sha256").update(original, "utf8").digest("hex"));
        assert.equal(repository.loadSkills().skills[0]?.description, "An exact description.");
        assert.equal(await readFile(skillPath, "utf8"), original);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync skill source reads refuse symlinked source files", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-source-safe-"));
    try {
        const skillsDirectory = path.join(repositoryRoot, ".rulesync", "skills");
        const skillDirectory = path.join(skillsDirectory, "audit");
        await mkdir(skillDirectory, { recursive: true });
        const source = "---\nname: audit\ndescription: Valid description.\n---\nBody.\n";
        const outside = path.join(repositoryRoot, "outside.md");
        const skillPath = path.join(skillDirectory, "SKILL.md");
        await writeFile(outside, source);
        await symlink(outside, skillPath);
        const repository = new RuleSyncRepository(repositoryRoot);
        assert.throws(
            () => repository.readSkillSource("audit"),
            (error: unknown) => error instanceof Error && !(error instanceof RuleSyncSkillValidationError)
        );
        assert.equal(await readFile(outside, "utf8"), source);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync skill source reads preserve an unobserved catalog as unavailable", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-source-unobserved-"));
    try {
        const repository = new RuleSyncRepository(repositoryRoot);
        assert.throws(() => repository.readSkillSource("audit"), RuleSyncSkillSourceUnavailableError);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync skill catalog rejects oversized sources before reading their contents", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-source-oversized-"));
    try {
        const skillDirectory = path.join(repositoryRoot, ".rulesync", "skills", "audit");
        await mkdir(skillDirectory, { recursive: true });
        await writeFile(path.join(skillDirectory, "SKILL.md"), `---\nname: audit\ndescription: Too large.\n---\n${"x".repeat(48_001)}`);
        const state = new RuleSyncRepository(repositoryRoot).loadSkills();
        assert.equal(state.valid, false);
        assert.match(state.issues[0]?.message ?? "", /48000-byte source limit/u);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync skill catalog ignores real .curated cache directories while still rejecting symlinked .curated", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-curated-"));
    const externalRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-curated-external-"));
    try {
        const skillsDirectory = path.join(repositoryRoot, ".rulesync", "skills");
        const curatedSkillDirectory = path.join(skillsDirectory, ".curated", "react-best-practices");
        const canonicalSkillDirectory = path.join(skillsDirectory, "audit");
        await mkdir(curatedSkillDirectory, { recursive: true });
        await mkdir(canonicalSkillDirectory, { recursive: true });
        await writeFile(
            path.join(curatedSkillDirectory, "SKILL.md"),
            "---\nname: vercel-react-best-practices\ndescription: External curated skill.\n---\nBody.\n"
        );
        await writeFile(path.join(canonicalSkillDirectory, "SKILL.md"), "---\nname: audit\ndescription: Local canonical skill.\n---\nBody.\n");

        const repository = new RuleSyncRepository(repositoryRoot);
        const loaded = repository.loadSkills();
        assert.equal(loaded.valid, true);
        assert.deepEqual(
            loaded.skills.map((skill) => skill.name),
            ["audit"]
        );

        await rm(path.join(skillsDirectory, ".curated"), {
            recursive: true,
            force: true
        });
        await symlink(externalRoot, path.join(skillsDirectory, ".curated"));
        const symlinked = repository.loadSkills();
        assert.equal(symlinked.valid, false);
        assert.match(symlinked.issues[0]?.message ?? "", /symbolic link/u);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
        await rm(externalRoot, { recursive: true, force: true });
    }
});

test("RuleSync MCP state parses canonical JSONC and target overrides without exposing config", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-mcp-"));
    const sourcePath = path.join(repositoryRoot, ".rulesync", "mcp.jsonc");
    const repository = new RuleSyncRepository(repositoryRoot);
    try {
        assert.deepEqual(repository.loadMcpState(), {
            source: ".rulesync/mcp.jsonc",
            valid: null,
            issues: [],
            servers: []
        });

        await mkdir(path.dirname(sourcePath), { recursive: true });
        await writeFile(
            sourcePath,
            `{
        // Credential values and credential references (env values, bearer_token_env_var)
        // are never returned by this read model; launch descriptors like command, url,
        // and env key names are.
        "mcpServers": {
          "local": { "command": "node", "env": { "TOKEN": "secret" }, },
          "remote": { "url": "https://mcp.example.test", "bearer_token_env_var": "MCP_TOKEN" },
          "default-disabled": { "command": "node", "disabled": true },
        },
        "codexcli": {
          "mcpServers": {
            "remote": null,
            "local": { "command": "node", "args": ["local"], },
            "codex-only": { "command": "node", "disabled": false, },
            "target-disabled": { "command": "node", "disabled": true, },
          },
        },
        "copilotcli": { "mcpServers": { "local": null, }, },
      }`,
            "utf8"
        );

        assert.deepEqual(repository.loadMcpState(), {
            source: ".rulesync/mcp.jsonc",
            valid: true,
            issues: [],
            servers: [
                {
                    name: "codex-only",
                    enabled: null,
                    transport: "stdio",
                    targetOverrides: [{ target: "codexcli", enabled: true }]
                },
                {
                    name: "default-disabled",
                    enabled: false,
                    transport: "stdio",
                    command: "node",
                    targetOverrides: []
                },
                {
                    name: "local",
                    enabled: true,
                    transport: "stdio",
                    command: "node",
                    envKeys: ["TOKEN"],
                    targetOverrides: [
                        { target: "codexcli", enabled: true },
                        { target: "copilotcli", enabled: false }
                    ]
                },
                {
                    name: "remote",
                    enabled: true,
                    transport: "http",
                    url: "https://mcp.example.test",
                    targetOverrides: [{ target: "codexcli", enabled: false }]
                },
                {
                    name: "target-disabled",
                    enabled: null,
                    transport: "stdio",
                    targetOverrides: [{ target: "codexcli", enabled: false }]
                }
            ]
        });

        await writeFile(
            sourcePath,
            `{"mcpServers":{"bad":{"command":"node"}},"codexcli":{"mcpServers":{"bad":{"command":"node","disabled":"yes"}}}}`,
            "utf8"
        );
        assert.deepEqual(repository.loadMcpState(), {
            source: ".rulesync/mcp.jsonc",
            valid: false,
            // The base declaration of `bad` is fine; it is the per-target override
            // that cannot be applied, so the reason names the target too.
            issues: [
                {
                    location: "codexcli.mcpServers.bad",
                    message: 'The override for "bad" under "codexcli" is not a usable MCP server declaration.'
                }
            ],
            servers: []
        });

        await writeFile(sourcePath, `{"mcpServers": []}`, "utf8");
        assert.deepEqual(repository.loadMcpState(), {
            source: ".rulesync/mcp.jsonc",
            valid: false,
            issues: [
                {
                    location: "mcpServers",
                    message: 'The MCP source must have an "mcpServers" object.'
                }
            ],
            servers: []
        });
        await writeFile(sourcePath, "{", "utf8");
        const truncated = repository.loadMcpState();
        assert.equal(truncated.valid, false);
        assert.deepEqual(truncated.servers, []);
        // A truncated document is reported by line, like every other RuleSync
        // source, so an operator is sent to the fault rather than to the file.
        assert.match(
            truncated.issues[0]?.location ?? "",
            /^line \d+$/u,
            `expected a line number, got ${JSON.stringify(truncated.issues[0]?.location)}`
        );
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync MCP target inventory resolves wholesale overrides, null exclusions, disabled flags, gateway backends, and validation errors", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-mcp-target-inventory-"));
    const sourcePath = path.join(repositoryRoot, ".rulesync", "mcp.jsonc");
    const repository = new RuleSyncRepository(repositoryRoot);
    try {
        assert.deepEqual(repository.loadMcpTargetInventory("codexcli"), {
            source: ".rulesync/mcp.jsonc",
            target: "codexcli",
            valid: null,
            issues: [],
            servers: [],
            excludedServers: [],
            unregisteredGatewayBackends: []
        });

        await mkdir(path.dirname(sourcePath), { recursive: true });
        await writeFile(
            sourcePath,
            `{
              "mcpServers": {
                "shared-only": { "command": "node", "args": ["shared.js"], "cwd": "/shared" },
                "replaced": { "command": "node", "args": ["old.js"], "cwd": "/old", "env": { "OLD": "1" } },
                "excluded": { "command": "node", "args": ["drop.js"] },
                "disabled-backend": { "command": "bash", "args": ["-lc", "adapter remote"], "disabled": true }
              },
              "gatewayBackends": {
                "disabled-backend": { "url": "https://remote.example/mcp", "bearer_token_env_var": "REMOTE_TOKEN" },
                "orphan-backend": { "url": "https://orphan.example/mcp" }
              },
              "codexcli": {
                "mcpServers": {
                  "replaced": { "command": "python3", "args": ["new.py"] },
                  "excluded": null,
                  "target-only": { "command": "node", "args": ["codex.js"], "disabled": false }
                }
              }
            }`,
            "utf8"
        );

        const codexInventory = repository.loadMcpTargetInventory("codexcli");
        assert.equal(codexInventory.valid, true);
        assert.deepEqual(codexInventory.issues, []);
        assert.deepEqual(codexInventory.excludedServers, ["excluded"]);
        assert.deepEqual(codexInventory.unregisteredGatewayBackends, ["orphan-backend"]);
        assert.deepEqual(codexInventory.servers, [
            {
                name: "disabled-backend",
                origin: "shared",
                registration: { command: "bash", args: ["-lc", "adapter remote"], disabled: true },
                disabled: true,
                gatewayBackend: { url: "https://remote.example/mcp", bearer_token_env_var: "REMOTE_TOKEN" }
            },
            {
                name: "replaced",
                origin: "target",
                // Wholesale replacement: shared `cwd` and `env` are NOT carried over.
                registration: { command: "python3", args: ["new.py"] },
                disabled: false,
                gatewayBackend: null
            },
            {
                name: "shared-only",
                origin: "shared",
                registration: { command: "node", args: ["shared.js"], cwd: "/shared" },
                disabled: false,
                gatewayBackend: null
            },
            {
                name: "target-only",
                origin: "target",
                registration: { command: "node", args: ["codex.js"], disabled: false },
                disabled: false,
                gatewayBackend: null
            }
        ]);

        // Malformed target sections, non-object maps, invalid overrides, and reserved target names all fail closed.
        for (const [label, jsonc, target, expectedLocation] of [
            ["truncated jsonc", "{", "codexcli", /^line \d+$/u],
            ["non-object mcpServers", '{"mcpServers": []}', "codexcli", /^mcpServers$/u],
            ["non-object gatewayBackends", '{"mcpServers": {}, "gatewayBackends": "bad"}', "codexcli", /^gatewayBackends$/u],
            ["invalid gatewayBackends entry", '{"mcpServers": {}, "gatewayBackends": {"ctx": "bad"}}', "codexcli", /^gatewayBackends\.ctx$/u],
            ["non-object target section", '{"mcpServers": {}, "claudedesktop": "bad"}', "claudedesktop", /^claudedesktop$/u],
            [
                "non-object target mcpServers",
                '{"mcpServers": {}, "claudedesktop": {"mcpServers": []}}',
                "claudedesktop",
                /^claudedesktop\.mcpServers$/u
            ],
            [
                "non-object target override",
                '{"mcpServers": {"fs": {"command": "node"}}, "codexcli": {"mcpServers": {"fs": 123}}}',
                "codexcli",
                /^codexcli\.mcpServers\.fs$/u
            ],
            [
                "invalid disabled type in override",
                '{"mcpServers": {"fs": {"command": "node"}}, "codexcli": {"mcpServers": {"fs": {"command": "node", "disabled": "yes"}}}}',
                "codexcli",
                /^codexcli\.mcpServers\.fs$/u
            ],
            ["reserved target name", '{"mcpServers": {}}', "mcpServers", /^mcpServers$/u]
        ] as const) {
            const parsed = parseRuleSyncMcpTargetInventory(jsonc, target);
            assert.equal(parsed.valid, false, label);
            assert.deepEqual(parsed.servers, [], label);
            assert.match(parsed.issues[0]?.location ?? "", expectedLocation, label);
        }
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync hook state is the declaration the target actually receives", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-hooks-target-"));
    const sourcePath = path.join(repositoryRoot, ".rulesync", "hooks.jsonc");
    const repository = new RuleSyncRepository(repositoryRoot);
    try {
        await mkdir(path.dirname(sourcePath), { recursive: true });
        await writeFile(
            sourcePath,
            `{
        // The shared declaration is what every target inherits.
        "hooks": {
          "sessionStart": [{
            "type": "command",
            "command": "node shared-session-start.ts"
          }],
          "preToolUse": [{
            "type": "command",
            "matcher": "shared-matcher",
            "command": "node shared-pre-tool-use.ts"
          }]
        },
        "codexcli": {
          "hooks": {
            "preToolUse": [{
              "type": "command",
              "command": "node codex-pre-tool-use.ts"
            }],
            "sessionEnd": [{
              "type": "command",
              "command": "node codex-session-end.ts"
            }]
          }
        }
      }`,
            "utf8"
        );

        const codex = repository.loadHooksState("codexcli");
        assert.equal(codex.valid, true);
        assert.deepEqual(codex.issues, []);
        assert.deepEqual(
            codex.events.map((event) => event.event),
            ["sessionStart", "preToolUse", "sessionEnd"]
        );
        const preToolUse = codex.events.find((event) => event.event === "preToolUse");
        // RuleSync merges the target's own declaration over the shared one, one
        // event at a time, and a target's own declaration of an event replaces the
        // shared one rather than adding to it. Reading the union of the two lists
        // would report an action the Runtime never installs.
        assert.deepEqual(preToolUse?.actions, [{ type: "command", command: "node codex-pre-tool-use.ts" }]);
        assert.equal(preToolUse?.origin, "target");
        assert.equal(codex.events.find((event) => event.event === "sessionStart")?.origin, "shared");
        assert.equal(codex.events.find((event) => event.event === "sessionEnd")?.origin, "target");

        // Another target inherits the shared declaration and none of the Codex
        // one, so the same document reads differently for it.
        const other = repository.loadHooksState("claudecode");
        assert.deepEqual(
            other.events.map((event) => event.event),
            ["sessionStart", "preToolUse"]
        );
        assert.equal(other.events.find((event) => event.event === "preToolUse")?.origin, "shared");

        // The revision and the source text travel with the state, read from the
        // document itself, so the events and the source they were read with
        // describe the same bytes.
        const state = repository.loadHooksState("codexcli");
        assert.equal(state.source, ".rulesync/hooks.jsonc");
        assert.equal(state.valid, true);
        assert.equal(state.content, await readFile(sourcePath, "utf8"));
        assert.equal(
            state.revision,
            createHash("sha256")
                .update(await readFile(sourcePath, "utf8"), "utf8")
                .digest("hex")
        );
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync hook state reports where each event is declared and exposes no write surface", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-hooks-read-"));
    const sourcePath = path.join(repositoryRoot, ".rulesync", "hooks.jsonc");
    const repository = new RuleSyncRepository(repositoryRoot);
    try {
        await mkdir(path.dirname(sourcePath), { recursive: true });
        await writeFile(
            sourcePath,
            `{
        // A comment the read must not lose.
        "hooks": {
          "sessionStart": [{
            "type": "command",
            "command": "node shared-session-start.ts"
          }]
        },
        "codexcli": {
          "hooks": {
            "sessionEnd": [{
              "type": "command",
              "command": "node codex-session-end.ts"
            }]
          }
        }
      }`,
            "utf8"
        );

        const state = repository.loadHooksState("codexcli");
        assert.equal(state.valid, true);
        assert.deepEqual(state.issues, []);
        assert.ok(state.revision);
        // The source text and the revision name the same bytes the events came
        // from, so the two views of the declaration cannot disagree.
        assert.equal(
            state.revision,
            createHash("sha256")
                .update(state.content ?? "", "utf8")
                .digest("hex")
        );

        // The event every target inherits is declared in the shared block, and the
        // event only this target declares is declared in the target's own block.
        const shared = state.events.find((event) => event.event === "sessionStart");
        assert.equal(shared?.origin, "shared");
        assert.equal(shared?.actions[0]?.command, "node shared-session-start.ts");
        const own = state.events.find((event) => event.event === "sessionEnd");
        assert.equal(own?.origin, "target");
        assert.equal(own?.actions[0]?.command, "node codex-session-end.ts");

        // The canonical hook declaration is read, never written: a target that
        // could rewrite it would be able to run its own command in every session.
        const surface = repository as unknown as Record<string, unknown>;
        assert.equal(surface.updateHookEvent, undefined);
        const source = await readFile(sourcePath, "utf8");
        assert.match(source, /A comment the read must not lose\./u);
        assert.match(source, /node codex-session-end\.ts/u);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSync hook state distinguishes absent, valid JSONC, and invalid source", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-hooks-"));
    const sourcePath = path.join(repositoryRoot, ".rulesync", "hooks.jsonc");
    const repository = new RuleSyncRepository(repositoryRoot);
    try {
        const absent = repository.loadHooksState("codexcli");
        assert.equal(absent.valid, null);
        assert.deepEqual(absent.issues, [], "an unobserved source has no faults to report and must not invent any");

        await mkdir(path.dirname(sourcePath), { recursive: true });
        await writeFile(
            sourcePath,
            `{
        // JSONC comments and trailing commas are valid RuleSync source.
        "hooks": {
          "sessionStart": [{
            "type": "command",
            "command": "node hook.ts",
          }],
        },
      }`,
            "utf8"
        );
        const valid = repository.loadHooksState("codexcli");
        assert.equal(valid.valid, true);
        assert.deepEqual(valid.issues, []);
        assert.equal(valid.events[0]?.actions[0]?.command, "node hook.ts");

        // Every one of these faults was located by the loader before it answered
        // `valid: false`. Reporting only the flag left the operator to re-find a
        // position the system had already computed.
        await writeFile(sourcePath, `{"hooks":{"sessionStart":[{"type":"command"}]}}`, "utf8");
        const missingCommand = repository.loadHooksState("codexcli");
        assert.equal(missingCommand.valid, false);
        assert.deepEqual(missingCommand.events, []);
        assert.deepEqual(missingCommand.issues, [
            {
                location: "sessionStart action 1",
                message: 'Action 1 of "sessionStart" is not a command hook with a non-empty command string.'
            }
        ]);

        // The index is the point: the first action is fine, the second is not, and
        // both faults would otherwise be reported as "an action under sessionStart".
        await writeFile(sourcePath, `{"hooks":{"sessionStart":[{"type":"command","command":"ok"},{"type":"command","command":"   "}]}}`, "utf8");
        const secondAction = repository.loadHooksState("codexcli");
        assert.deepEqual(secondAction.issues, [
            {
                location: "sessionStart action 2",
                message: 'Action 2 of "sessionStart" is not a command hook with a non-empty command string.'
            }
        ]);

        await writeFile(sourcePath, `{"hooks":{"SessionStartt":[]}}`, "utf8");
        const unknownEvent = repository.loadHooksState("codexcli");
        assert.deepEqual(unknownEvent.issues, [
            {
                location: "SessionStartt",
                message: '"SessionStartt" is not a hook event the Codex runtime runs.'
            }
        ]);

        await writeFile(sourcePath, `{"hooks":{"sessionStart":"nope"}}`, "utf8");
        const actionsNotAnArray = repository.loadHooksState("codexcli");
        assert.equal(actionsNotAnArray.valid, false);
        assert.deepEqual(actionsNotAnArray.issues, [
            {
                location: "sessionStart",
                message: 'The actions for "sessionStart" must be an array.'
            }
        ]);

        await writeFile(sourcePath, `{"other":true}`, "utf8");
        assert.deepEqual(repository.loadHooksState("codexcli").issues, [
            {
                location: "hooks",
                message: 'The hook source must have a "hooks" object.'
            }
        ]);

        await writeFile(sourcePath, `[1,2,3]`, "utf8");
        assert.deepEqual(repository.loadHooksState("codexcli").issues, [
            {
                location: ".rulesync/hooks.jsonc",
                message: "The hook source must be a JSON object."
            }
        ]);

        // A syntax fault reports a line an operator can navigate to, not a character
        // offset they would have to convert themselves.
        await writeFile(sourcePath, `{\n  "hooks": {\n    "sessionStart": [,]\n  }\n}`, "utf8");
        const syntax = repository.loadHooksState("codexcli");
        assert.equal(syntax.valid, false);
        assert.ok(syntax.issues.length > 0, "a syntax fault must say something");
        assert.match(syntax.issues[0]?.location ?? "", /^line \d+$/u, `expected a line number, got ${JSON.stringify(syntax.issues[0]?.location)}`);
        assert.ok((syntax.issues[0]?.message.length ?? 0) > 0, "a reported line with no explanation is not actionable");

        await writeFile(sourcePath, "{", "utf8");
        assert.equal(repository.loadHooksState("codexcli").valid, false);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("ConfigRepository reads agent role identifiers and workspaces with consumer precedence", async () => {
    const repository = new ConfigRepository();
    const agentRoles = repository.loadAgentRoles();
    assert.ok(agentRoles.length > 0);
    assert.ok(agentRoles.includes("orchestrator"));

    const defaultCatalog = repository.readWorkspaceCatalog();
    assert.equal(defaultCatalog.status, "valid");
    assert.deepEqual(defaultCatalog.workspaces, []);

    const isolatedAutodevHome = await mkdtemp(path.join(tmpdir(), "autodev-consumer-workspaces-"));
    try {
        await mkdir(path.join(isolatedAutodevHome, "config"), { recursive: true });
        await writeFile(
            path.join(isolatedAutodevHome, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    { id: "alice/web-app", baseBranch: "main", enabled: true, agentRoles: null },
                    { id: "acme-org/api-service", baseBranch: "develop", enabled: true, agentRoles: ["worker"], kind: "github" },
                    { id: "local/notes", baseBranch: "main", enabled: true, agentRoles: null, kind: "local", visibility: "local" }
                ]
            }),
            "utf8"
        );
        const scoped = new ConfigRepository(repository.repositoryRoot, {
            environment: { AUTODEV_HOME: isolatedAutodevHome }
        });
        const scopedCatalog = scoped.readWorkspaceCatalog();
        assert.equal(scopedCatalog.status, "valid");
        assert.deepEqual(
            scopedCatalog.workspaces.map((w) => w.id),
            ["alice/web-app", "acme-org/api-service", "local/notes"]
        );
    } finally {
        await rm(isolatedAutodevHome, { recursive: true, force: true });
    }

    const policy = readPermissionPolicyFile(repository.permissionPolicyPath());
    assert.equal(policy.status, "valid");
    if (policy.status !== "valid") {
        return;
    }

    assert.ok(policy.policy.approvalPolicy);
    assert.equal(typeof policy.policy.webSearch, "boolean");
});

test("ConfigRepository does not derive Agent roles from a malformed contract section", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-config-agent-roles-"));
    const configDirectory = path.join(repositoryRoot, "config");
    await mkdir(configDirectory, { recursive: true });
    const contractPath = path.join(configDirectory, "execution-contract.json");
    const repository = new ConfigRepository(repositoryRoot);
    try {
        for (const roles of [null, [], "playtester"]) {
            await writeFile(contractPath, JSON.stringify({ roles }), "utf8");
            assert.deepEqual(repository.loadAgentRoles(), []);
        }
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("ConfigRepository distinguishes missing and invalid workspace sources from an empty catalog", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-config-workspaces-"));
    const repository = new ConfigRepository(repositoryRoot);
    try {
        assert.deepEqual(repository.readWorkspaceCatalog(), {
            status: "unavailable",
            workspaces: [],
            revision: null
        });

        const configDirectory = path.join(repositoryRoot, "config");
        await mkdir(configDirectory, { recursive: true });
        const catalogPath = path.join(configDirectory, "workspaces.json");
        await writeFile(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [] }), "utf8");
        // The revision is the handle a write is compared against: the sha256 of
        // the catalog's exact bytes.
        assert.deepEqual(repository.readWorkspaceCatalog(), {
            status: "valid",
            workspaces: [],
            revision: createHash("sha256")
                .update(await readFile(catalogPath))
                .digest("hex")
        });

        await writeFile(
            catalogPath,
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [{ id: "SimulatorLife/AutoDev" }]
            }),
            "utf8"
        );
        assert.deepEqual(repository.readWorkspaceCatalog(), {
            status: "invalid",
            workspaces: [],
            revision: createHash("sha256")
                .update(await readFile(catalogPath))
                .digest("hex")
        });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("ConfigRepository and the catalog owner agree about the same file", async () => {
    // The repository used to carry its own copy of the catalog's rules, and
    // the CI's script carried another. Two readers of one file that can
    // disagree are two answers to one question, so the repository now asks the
    // owner. This is the guard on that: whatever the repository says about a
    // catalog, the owner says the same.
    const canonicalPath = fileURLToPath(new URL("../../config/workspaces.json", import.meta.url));
    const repository = new ConfigRepository();
    const read = repository.readWorkspaceCatalog();
    assert.equal(read.status, "valid");
    const catalog = loadWorkspaceCatalog(canonicalPath);
    assert.deepEqual(
        read.workspaces.map((workspace) => ({
            id: workspace.id,
            baseBranch: workspace.baseBranch,
            enabled: workspace.enabled,
            agentRoles: workspace.agentRoles
        })),
        catalog.list.map((workspace) => ({
            id: workspace.id,
            baseBranch: workspace.baseBranch,
            enabled: workspace.enabled,
            agentRoles: workspace.agentRoles
        }))
    );

    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-config-workspaces-agree-"));
    try {
        const configDirectory = path.join(repositoryRoot, "config");
        await mkdir(configDirectory, { recursive: true });
        const catalogPath = path.join(configDirectory, "workspaces.json");
        await writeFile(
            catalogPath,
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [{ id: "SimulatorLife/AutoDev" }]
            }),
            "utf8"
        );
        const brokenRepository = new ConfigRepository(repositoryRoot);
        assert.equal(brokenRepository.readWorkspaceCatalog().status, "invalid");
        assert.equal(readWorkspaceCatalogFile(catalogPath).status, "invalid");
        assert.throws(() => loadWorkspaceCatalog(catalogPath), WorkspaceCatalogError);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

const SERVICE_PARAM_PATTERN = /ServiceName = \{service:String\}/;
const SPAN_ATTR_PATTERN = /SpanAttributes\['gen_ai.system'\] = \{f_0:String\}/;

test("ClickHouseTelemetryClient constructs safe parameterized queries", () => {
    const client = new ClickHouseTelemetryClient();
    const pq = client.buildTraceQuery({
        serviceName: "autodev-router",
        startTime: "2026-09-30 00:00:00",
        endTime: "2026-09-30 23:59:59",
        filters: { "gen_ai.system": "openai" }
    });
    assert.match(pq.query, SERVICE_PARAM_PATTERN);
    assert.match(pq.query, SPAN_ATTR_PATTERN);
    assert.equal(pq.params.service, "autodev-router");
    assert.equal(pq.params.f_0, "openai");
});

test("RuleSyncRepository loads a canonical skill from the repository's own source", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-promotion-"));
    try {
        const skillDirectory = path.join(repositoryRoot, ".rulesync", "skills", "verified-memory-workflow");
        await mkdir(skillDirectory, { recursive: true });
        await writeFile(
            path.join(skillDirectory, "SKILL.md"),
            "---\nname: verified-memory-workflow\ndescription: Validate current evidence before changing memory.\n---\n\n## Steps\n\n1. Re-check the repository evidence.\n",
            "utf8"
        );
        const repository = new RuleSyncRepository(repositoryRoot);
        const catalogue = repository.loadSkills();
        assert.equal(catalogue.valid, true);
        const promoted = catalogue.skills.find((skill) => skill.name === "verified-memory-workflow");
        assert.equal(promoted?.description, "Validate current evidence before changing memory.");
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository refuses a symlinked canonical skills directory", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-promotion-safe-"));
    const externalRoot = await mkdtemp(path.join(tmpdir(), "autodev-skill-external-"));
    try {
        const externalSkill = path.join(externalRoot, "safe-skill");
        await mkdir(externalSkill, { recursive: true });
        await writeFile(
            path.join(externalSkill, "SKILL.md"),
            "---\nname: safe-skill\ndescription: A safe skill.\n---\nDo the documented safe steps.\n",
            "utf8"
        );
        await mkdir(path.join(repositoryRoot, ".rulesync"), { recursive: true });
        await symlink(externalRoot, path.join(repositoryRoot, ".rulesync", "skills"));
        const repository = new RuleSyncRepository(repositoryRoot);
        const catalogue = repository.loadSkills();
        assert.equal(catalogue.valid, false);
        // The skill outside the workspace is not offered as the workspace's own.
        assert.equal(catalogue.skills.length, 0);
        assert.throws(() => repository.readSkillSource("safe-skill"));
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
        await rm(externalRoot, { recursive: true, force: true });
    }
});

test("RuleSync MCP state names the declaration or override it could not apply", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-mcp-issues-"));
    const sourcePath = path.join(repositoryRoot, ".rulesync", "mcp.jsonc");
    const repository = new RuleSyncRepository(repositoryRoot);
    const load = async (content: string) => {
        await mkdir(path.dirname(sourcePath), { recursive: true });
        await writeFile(sourcePath, content, "utf8");
        return repository.loadMcpState();
    };

    try {
        // A base declaration that is not an MCP server object. The name is the
        // thing an operator can act on, and the loader had it in hand.
        const badDisabled = await load(`{"mcpServers":{"lsp":{"disabled":"yes"}}}`);
        assert.equal(badDisabled.valid, false);
        assert.deepEqual(badDisabled.servers, []);
        assert.deepEqual(badDisabled.issues, [
            {
                location: "mcpServers.lsp",
                message: '"lsp" is not a usable MCP server declaration.'
            }
        ]);

        // A server name no target can address. Distinct from a malformed
        // declaration: the declaration is fine and the name is the fault.
        const emptyName = await load(`{"mcpServers":{"":{"command":"x"}}}`);
        assert.equal(emptyName.valid, false);
        assert.deepEqual(emptyName.issues, [
            {
                location: "mcpServers",
                message: "The MCP source has an empty server name, which no target can address."
            }
        ]);

        // A target's override block that is not an object. The base file is valid,
        // so reporting only the file would point at the wrong edit.
        const badOverrides = await load(`{"mcpServers":{},"codexcli":{"mcpServers":"none"}}`);
        assert.equal(badOverrides.valid, false);
        assert.deepEqual(badOverrides.issues, [
            {
                location: "codexcli.mcpServers.mcpServers",
                message: 'The overrides for "codexcli" must be an object of servers.'
            }
        ]);

        // An override naming a server that is not a usable declaration. Both halves
        // of the location are reported because they are different edits in the same
        // file: the base `mcpServers` entry and the per-target one.
        const badOverrideServer = await load(`{"mcpServers":{"lsp":{"command":"x"}},"codexcli":{"mcpServers":{"lsp":{"disabled":1}}}}`);
        assert.equal(badOverrideServer.valid, false);
        assert.deepEqual(badOverrideServer.issues, [
            {
                location: "codexcli.mcpServers.lsp",
                message: 'The override for "lsp" under "codexcli" is not a usable MCP server declaration.'
            }
        ]);

        const noBlock = await load(`{"servers":{}}`);
        assert.deepEqual(noBlock.issues, [
            {
                location: "mcpServers",
                message: 'The MCP source must have an "mcpServers" object.'
            }
        ]);

        const notAnObject = await load(`[1,2,3]`);
        assert.deepEqual(notAnObject.issues, [
            {
                location: ".rulesync/mcp.jsonc",
                message: "The MCP source must be a JSON object."
            }
        ]);

        // A syntax fault reports a line, matching the hook loader, because the two
        // are read by the same operator editing the same directory.
        const syntax = await load(`{\n  "mcpServers": {\n    "lsp": [,]\n  }\n}`);
        assert.equal(syntax.valid, false);
        assert.match(syntax.issues[0]?.location ?? "", /^line \d+$/u, `expected a line number, got ${JSON.stringify(syntax.issues[0]?.location)}`);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("curated skills are read from the tracked rulesync.jsonc declaration, not the materialized tree", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-curated-"));
    try {
        const repository = new RuleSyncRepository(repositoryRoot);
        // A repository without a Rulesync configuration declares no curated
        // skill; that is a read declaration, not an unread one.
        assert.deepEqual(repository.loadCuratedSkills(), { source: "rulesync.jsonc", valid: true, issues: [], names: [] });

        // The names come from the declaration even though nothing was
        // materialized into `.rulesync/skills/.curated/`.
        await writeFile(
            path.join(repositoryRoot, "rulesync.jsonc"),
            `{
  // Comments and trailing commas are JSONC.
  "sources": [
    { "source": "pbakaus/impeccable", "skills": ["impeccable"] },
    { "source": "acpx", "transport": "npm", "skills": ["acpx", "impeccable"], },
  ],
}
`
        );
        assert.deepEqual(repository.loadCuratedSkills(), {
            source: "rulesync.jsonc",
            valid: true,
            issues: [],
            names: ["acpx", "impeccable"]
        });

        // A source without a named selection cannot be enumerated from the
        // declaration, so the set is unknown rather than silently empty.
        await writeFile(path.join(repositoryRoot, "rulesync.jsonc"), '{ "sources": [{ "source": "google/skills" }] }');
        assert.deepEqual(repository.loadCuratedSkills(), {
            source: "rulesync.jsonc",
            valid: false,
            issues: [
                {
                    location: "rulesync.jsonc sources[0]",
                    message: "A curated source must select its skills by name in a non-empty `skills` array."
                }
            ],
            names: []
        });

        await writeFile(path.join(repositoryRoot, "rulesync.jsonc"), '{ "sources": [{ "source": "x", "skills": ["Not A Name"] }] }');
        assert.equal(repository.loadCuratedSkills().valid, false);
        assert.match(String(repository.loadCuratedSkills().issues[0]?.message), /"Not A Name" is not a usable skill name/u);

        await writeFile(path.join(repositoryRoot, "rulesync.jsonc"), '{ "sources": [');
        const unparsable = repository.loadCuratedSkills();
        assert.equal(unparsable.valid, false);
        assert.match(String(unparsable.issues[0]?.location), /^rulesync\.jsonc line 1$/u);
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});

test("RuleSyncRepository validates, updates, removes, and rejects MCP launch fields directly", async () => {
    const repositoryRoot = await mkdtemp(path.join(tmpdir(), "autodev-rulesync-mcp-launch-"));
    try {
        await mkdir(path.join(repositoryRoot, ".rulesync"), { recursive: true });
        const sourcePath = path.join(repositoryRoot, ".rulesync", "mcp.jsonc");
        const initial = `{
  "mcpServers": {
    "docs": { "command": "bash", "args": ["-lc", "echo docs"] }
  },
  "gatewayBackends": {
    "docs": {
      "url": "https://example.test/mcp",
      "bearer_token_env_var": "DOC_TOKEN",
      "headers": { "X-Api": "secret" }
    }
  },
  "codexcli": {
    "mcpServers": {}
  }
}
`;
        await writeFile(sourcePath, initial, "utf8");

        const repository = new RuleSyncRepository(repositoryRoot);
        const initialRevision = createHash("sha256").update(initial, "utf8").digest("hex");

        await assert.rejects(
            () =>
                repository.updateMcpLaunch({
                    name: "docs",
                    target: "codexcli",
                    expectedRevision: initialRevision,
                    launch: { url: "" }
                }),
            /value that is not a launch key/u
        );
        await assert.rejects(
            () =>
                repository.updateMcpLaunch({
                    name: "docs",
                    target: "codexcli",
                    expectedRevision: initialRevision,
                    launch: { httpHeaders: { Bad: 42 as unknown as string } }
                }),
            /value that is not a launch key/u
        );
        await assert.rejects(
            () =>
                repository.updateMcpLaunch({
                    name: "docs",
                    target: "codexcli",
                    expectedRevision: initialRevision,
                    launch: { command: "npx" }
                }),
            /cannot declare a process of its own/u
        );

        const updated = await repository.updateMcpLaunch({
            name: "docs",
            target: "codexcli",
            expectedRevision: initialRevision,
            launch: {
                url: "https://updated.test/mcp",
                bearerTokenEnvVar: null,
                httpHeaders: { "X-Next": "val" }
            }
        });
        assert.deepEqual(updated.launch, {
            name: "docs",
            url: "https://updated.test/mcp",
            httpHeaders: { "X-Next": "val" }
        });
        const written = JSON.parse(await readFile(sourcePath, "utf8")) as {
            gatewayBackends: { docs: Record<string, unknown> };
        };
        assert.equal(written.gatewayBackends.docs.bearer_token_env_var, undefined);
        assert.deepEqual(written.gatewayBackends.docs.headers, { "X-Next": "val" });
    } finally {
        await rm(repositoryRoot, { recursive: true, force: true });
    }
});
