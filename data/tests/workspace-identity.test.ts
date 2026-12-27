import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveWorkspaceIdentity } from "../src/workspaces/workspace-identity.ts";

const unavailableCatalog = {
    status: "unavailable" as const,
    workspaces: [],
    revision: null
};

function workspaceEntry(id: string, localPath: string) {
    return {
        id,
        baseBranch: "main",
        enabled: true,
        agentRoles: null,
        kind: "local" as const,
        localPath
    };
}

test("a registered repository path resolves from the workspace catalog before its remote", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-identity-"));
    try {
        mkdirSync(path.join(root, ".git"));
        mkdirSync(path.join(root, "src"), { recursive: true });
        writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/remote.git\n');

        const identity = resolveWorkspaceIdentity(path.join(root, "src"), {
            workspaceCatalog: {
                status: "valid",
                workspaces: [workspaceEntry("registered/catalog", root)],
                revision: null
            }
        });

        assert.deepEqual(identity, { workspaceId: "registered/catalog", repositoryRoot: realpathSync(root) });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an unavailable catalog still resolves a repository's Git remote identity", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-remote-"));
    try {
        mkdirSync(path.join(root, ".git"));
        const nested = path.join(root, "src", "runtime");
        mkdirSync(nested, { recursive: true });
        writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/telemetry-fixture.git\n');

        assert.deepEqual(resolveWorkspaceIdentity(nested, { workspaceCatalog: unavailableCatalog }), {
            workspaceId: "acme/telemetry-fixture",
            repositoryRoot: realpathSync(root)
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("nested local registrations resolve to the deepest containing workspace", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-nested-workspace-"));
    try {
        const outer = path.join(root, "projects");
        const inner = path.join(outer, "game");
        const nested = path.join(inner, "src");
        mkdirSync(nested, { recursive: true });

        const identity = resolveWorkspaceIdentity(nested, {
            workspaceCatalog: {
                status: "valid",
                workspaces: [workspaceEntry("local/outer", outer), workspaceEntry("local/game", inner)],
                revision: null
            }
        });

        assert.equal(identity.workspaceId, "local/game");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("deepest registered path inside a Git checkout wins before its remote identity", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-git-nested-workspace-"));
    try {
        const gitDirectory = path.join(root, ".git");
        const project = path.join(root, "packages", "game");
        const nested = path.join(project, "src");
        mkdirSync(gitDirectory, { recursive: true });
        mkdirSync(nested, { recursive: true });
        writeFileSync(path.join(gitDirectory, "config"), '[remote "origin"]\nurl = https://github.com/acme/remote.git\n');

        const identity = resolveWorkspaceIdentity(nested, {
            workspaceCatalog: {
                status: "valid",
                workspaces: [workspaceEntry("local/repository", root), workspaceEntry("local/game", project)],
                revision: null
            }
        });

        assert.deepEqual(identity, { workspaceId: "local/game", repositoryRoot: realpathSync(root) });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

function linkedCheckout(common: string, name: string, checkout: string, isRelative: boolean): string {
    const metadata = path.join(common, "worktrees", name);
    mkdirSync(metadata, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(path.join(checkout, ".git"), `gitdir: ${isRelative ? path.relative(checkout, metadata) : metadata}\n`);
    writeFileSync(path.join(metadata, "commondir"), `${isRelative ? "../.." : common}\n`);
    writeFileSync(
        path.join(metadata, "gitdir"),
        `${isRelative ? path.relative(metadata, path.join(checkout, ".git")) : path.join(checkout, ".git")}\n`
    );
    return metadata;
}

test("linked checkouts share verified common repository identity but retain the actual checkout root", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-common-project-"));
    try {
        const primary = path.join(root, "project");
        const common = path.join(primary, ".git");
        mkdirSync(common, { recursive: true });
        writeFileSync(path.join(common, "config"), '[remote "origin"]\n\turl = https://github.com/acme/remote.git\n');
        const nested = path.join(primary, ".claude", "worktrees", "branch");
        const outside = path.join(root, "outside", "branch");
        linkedCheckout(common, "nested", nested, true);
        linkedCheckout(common, "outside", outside, false);
        const workspaceCatalog = {
            status: "valid" as const,
            workspaces: [workspaceEntry("registered/project", primary)],
            revision: null
        };
        for (const checkout of [nested, outside]) {
            const subdirectory = path.join(checkout, "src", "lib");
            mkdirSync(subdirectory, { recursive: true });
            assert.deepEqual(resolveWorkspaceIdentity(subdirectory, { workspaceCatalog }), {
                workspaceId: "registered/project",
                repositoryRoot: realpathSync(checkout)
            });
            assert.deepEqual(resolveWorkspaceIdentity(subdirectory, { workspaceCatalog: unavailableCatalog }), {
                workspaceId: "acme/remote",
                repositoryRoot: realpathSync(checkout)
            });
        }
        // A remote-less repository still has a verified common project.
        writeFileSync(path.join(common, "config"), "");
        assert.equal(resolveWorkspaceIdentity(outside, { workspaceCatalog }).workspaceId, "registered/project");
        assert.equal(resolveWorkspaceIdentity(outside, { workspaceCatalog: unavailableCatalog }).workspaceId, null);
        // Conflicting catalog roots cannot confer a guessed common identity.
        assert.equal(
            resolveWorkspaceIdentity(outside, {
                workspaceCatalog: {
                    ...workspaceCatalog,
                    workspaces: [...workspaceCatalog.workspaces, workspaceEntry("registered/other", nested)]
                }
            }).workspaceId,
            null
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("malicious linked checkout markers cannot redirect repository identity to foreign Git metadata", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-foreign-worktree-"));
    try {
        const primary = path.join(root, "project");
        const common = path.join(primary, ".git");
        const foreign = path.join(root, "foreign", ".git");
        mkdirSync(common, { recursive: true });
        mkdirSync(foreign, { recursive: true });
        writeFileSync(path.join(common, "config"), '[remote "origin"]\n\turl = https://github.com/acme/real.git\n');
        writeFileSync(path.join(foreign, "config"), '[remote "origin"]\n\turl = https://github.com/acme/foreign.git\n');
        const genuine = path.join(root, "genuine");
        const metadata = linkedCheckout(common, "genuine", genuine, false);
        const forged = path.join(root, "forged");
        mkdirSync(forged);
        const marker = path.join(forged, ".git");
        const options = { workspaceCatalog: unavailableCatalog };
        writeFileSync(marker, `gitdir: ${metadata}\n`);
        assert.equal(resolveWorkspaceIdentity(forged, options).workspaceId, null);
        writeFileSync(marker, `gitdir: ${foreign}\n`);
        assert.equal(resolveWorkspaceIdentity(forged, options).workspaceId, null);
        writeFileSync(path.join(metadata, "commondir"), `${foreign}\n`);
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
        writeFileSync(path.join(metadata, "commondir"), "../..\n");
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, "acme/real");
        writeFileSync(path.join(metadata, "gitdir"), `${path.join(root, "not-the-checkout", ".git")}\n`);
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
        writeFileSync(path.join(metadata, "gitdir"), `${path.join(genuine, ".git")}\n`);
        writeFileSync(path.join(genuine, ".git"), `gitdir: ${metadata}\ngitdir: ${foreign}\n`);
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
        writeFileSync(path.join(genuine, ".git"), `gitdir: ${metadata}\n`);
        rmSync(path.join(metadata, "commondir"));
        symlinkSync(path.join(foreign, "config"), path.join(metadata, "commondir"));
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
        rmSync(path.join(metadata, "commondir"));
        writeFileSync(path.join(metadata, "commondir"), "../..\n");
        rmSync(path.join(genuine, ".git"));
        symlinkSync(common, path.join(genuine, ".git"), "junction");
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
        rmSync(path.join(genuine, ".git"));
        writeFileSync(path.join(genuine, ".git"), `gitdir: ${"x".repeat(4096)}\n`);
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
        writeFileSync(path.join(genuine, ".git"), `gitdir: ${path.join(root, "missing-git-directory")}\n`);
        assert.equal(resolveWorkspaceIdentity(genuine, options).workspaceId, null);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("real Git linked detached worktrees match canonical catalog projects rather than branch paths", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-git-common-"));
    try {
        const primary = path.join(root, "primary");
        mkdirSync(primary);
        const git = (...arguments_: string[]) =>
            execFileSync("git", ["-C", primary, ...arguments_], {
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "no-global-config") }
            });
        git("init", "--quiet", "--initial-branch=main");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
        git("remote", "add", "origin", "https://github.com/acme/project.git");
        const worktree = path.join(root, "outside");
        git("worktree", "add", "--quiet", "--detach", worktree);
        const nested = path.join(worktree, "src");
        mkdirSync(nested);
        const identity = resolveWorkspaceIdentity(nested, {
            workspaceCatalog: {
                status: "valid",
                workspaces: [workspaceEntry("registered/project", primary)],
                revision: null
            }
        });
        assert.deepEqual(identity, { workspaceId: "registered/project", repositoryRoot: realpathSync(worktree) });
        assert.equal(resolveWorkspaceIdentity(nested, { workspaceCatalog: unavailableCatalog }).workspaceId, "acme/project");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("verified Git submodules retain their own identity while external separate gitdir without proof stays unobserved", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-submodule-identity-"));
    try {
        const upstream = path.join(root, "sub-upstream");
        const primary = path.join(root, "primary");
        const separate = path.join(root, "separate");
        const externalMetadata = path.join(root, "separate.git");
        for (const directory of [upstream, primary, separate]) mkdirSync(directory);
        const git = (checkout: string, ...arguments_: string[]) =>
            execFileSync("git", ["-C", checkout, ...arguments_], {
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "no-global-config") }
            });
        for (const directory of [upstream, primary]) {
            git(directory, "init", "--quiet", "--initial-branch=main");
            git(
                directory,
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "fixture"
            );
        }
        git(primary, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", upstream, "nested/module");
        const module = path.join(primary, "nested", "module");
        git(module, "remote", "set-url", "origin", "https://github.com/acme/actual-module.git");
        git(primary, "remote", "add", "origin", "https://github.com/acme/primary.git");
        const options = {
            workspaceCatalog: {
                status: "valid" as const,
                workspaces: [workspaceEntry("registered/primary", primary)],
                revision: null
            }
        };
        assert.deepEqual(resolveWorkspaceIdentity(module, options), { workspaceId: "acme/actual-module", repositoryRoot: realpathSync(module) });

        git(separate, "init", "--quiet", "--initial-branch=main", `--separate-git-dir=${externalMetadata}`);
        git(separate, "remote", "add", "origin", "https://github.com/acme/separate.git");
        assert.equal(resolveWorkspaceIdentity(separate, { workspaceCatalog: unavailableCatalog }).workspaceId, null);
        assert.deepEqual(
            resolveWorkspaceIdentity(separate, {
                workspaceCatalog: {
                    status: "valid",
                    workspaces: [workspaceEntry("registered/separate", separate)],
                    revision: null
                }
            }),
            { workspaceId: "registered/separate", repositoryRoot: realpathSync(separate) }
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a nested independent or malformed Git boundary is not attributed to an enclosing catalog by path alone", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-independent-boundary-"));
    try {
        const nested = path.join(root, "nested");
        mkdirSync(path.join(root, ".git"));
        mkdirSync(path.join(nested, ".git"), { recursive: true });
        const options = {
            workspaceCatalog: {
                status: "valid" as const,
                workspaces: [workspaceEntry("registered/outer", root)],
                revision: null
            }
        };
        assert.deepEqual(resolveWorkspaceIdentity(nested, options), { workspaceId: null, repositoryRoot: realpathSync(nested) });
        rmSync(path.join(nested, ".git"), { recursive: true });
        writeFileSync(path.join(nested, ".git"), "gitdir: ../.git\n");
        assert.deepEqual(resolveWorkspaceIdentity(nested, options), { workspaceId: null, repositoryRoot: realpathSync(nested) });
        rmSync(path.join(nested, ".git"));
        symlinkSync(path.join(root, "missing"), path.join(nested, ".git"), "junction");
        assert.deepEqual(resolveWorkspaceIdentity(nested, options), { workspaceId: null, repositoryRoot: realpathSync(nested) });
        rmSync(path.join(nested, ".git"));
        assert.equal(resolveWorkspaceIdentity(nested, options).workspaceId, "registered/outer");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("repository metadata reads refuse redirected, shared and oversized configuration files", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-bounded-git-metadata-"));
    try {
        const primary = path.join(root, "project");
        const gitDirectory = path.join(primary, ".git");
        mkdirSync(gitDirectory, { recursive: true });
        const foreignConfig = path.join(root, "foreign-config");
        const content = '[remote "origin"]\nurl = https://github.com/acme/foreign.git\n';
        writeFileSync(foreignConfig, content);
        const config = path.join(gitDirectory, "config");
        const options = { workspaceCatalog: unavailableCatalog };
        symlinkSync(foreignConfig, config);
        assert.equal(resolveWorkspaceIdentity(primary, options).workspaceId, null);
        rmSync(config);
        linkSync(foreignConfig, config);
        assert.equal(resolveWorkspaceIdentity(primary, options).workspaceId, null);
        rmSync(config);
        writeFileSync(config, content + "x".repeat(1024 * 1024));
        assert.equal(resolveWorkspaceIdentity(primary, options).workspaceId, null);
        writeFileSync(config, content);
        assert.equal(resolveWorkspaceIdentity(primary, options).workspaceId, "acme/foreign");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
