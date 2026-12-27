import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
    chmodSync,
    closeSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { tryAcquireDirectoryLease } from "../src/files/directory-lease.ts";
import {
    MAX_PROJECT_RESOLUTION_PATHS,
    OBSERVED_PROJECT_CATALOG_SCHEMA,
    ObservedProjectCatalogBusyError,
    readObservedProjectCatalog,
    recordProjectObservation,
    resolveProjectIdentities,
    resolveProjectIdentity
} from "../src/workspaces/project-catalog.ts";
import { identifyProject, physicalProjectDirectoryIdentity } from "../src/workspaces/project-identity.ts";
import { projectIdFromRemoteUrl, readRepositoryRemoteIds, readRepositoryWorkspaceId } from "../src/workspaces/repository-identity.ts";

function fixtureRoot(): string {
    return mkdtempSync(path.join(tmpdir(), "autodev-observed-projects-"));
}

function catalogOptions(root: string) {
    const configDirectory = path.join(root, "autodev-config");
    return {
        home: path.join(root, "home"),
        environment: {
            HOME: path.join(root, "home"),
            AUTODEV_CONFIG_DIR: configDirectory
        }
    };
}

test("project observations refuse directories writable by other users", () => {
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "world-writable-project");
        mkdirSync(checkout);
        chmodSync(checkout, 0o777);
        const options = catalogOptions(root);

        assert.throws(() => recordProjectObservation(checkout, options), /user-controlled directory/u);
        assert.equal(readObservedProjectCatalog(options).status, "unavailable");
    } finally {
        const checkout = path.join(root, "world-writable-project");
        try {
            chmodSync(checkout, 0o700);
        } catch {
            // The setup may have failed before the directory was created.
        }
        rmSync(root, { recursive: true, force: true });
    }
});

function gitFor(root: string, checkout: string, ...arguments_: string[]): void {
    execFileSync("git", ["-C", checkout, ...arguments_], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: path.join(root, "missing-global-config"),
            GIT_TERMINAL_PROMPT: "0"
        }
    });
}

function initializeRepository(root: string, checkout: string): void {
    mkdirSync(checkout, { recursive: true });
    gitFor(root, checkout, "init", "--quiet", "--initial-branch=main");
    gitFor(
        root,
        checkout,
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

test("project observations require an independently admissible canonical project root", () => {
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "project");
        mkdirSync(checkout);
        const options = catalogOptions(root);
        let checkedRoot: string | undefined;

        assert.throws(
            () =>
                recordProjectObservation(checkout, options, {
                    isCanonicalProjectRootAdmissible(projectRoot) {
                        checkedRoot = projectRoot;
                        return false;
                    }
                }),
            /Canonical project root is not admissible/u
        );
        assert.equal(checkedRoot, realpathSync(checkout));
        assert.equal(readObservedProjectCatalog(options).status, "unavailable");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an expected local selection replaced before observation never writes the replacement project", () => {
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "selected");
        mkdirSync(checkout);
        const selected = realpathSync(checkout);
        const options = catalogOptions(root);
        const project = resolveProjectIdentity(selected, options);
        const identity = physicalProjectDirectoryIdentity(selected);
        let wasChecked = false;
        assert.throws(
            () =>
                recordProjectObservation(selected, options, {
                    expectedSelection: { directory: selected, identity, project },
                    isCanonicalProjectRootAdmissible() {
                        wasChecked = true;
                        renameSync(selected, path.join(realpathSync(root), "moved-selected"));
                        mkdirSync(selected);
                        return true;
                    }
                }),
            /admitted physical project selection changed/u
        );
        assert.equal(wasChecked, true);
        assert.equal(readObservedProjectCatalog(options).status, "unavailable");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("linked worktrees share project identity and retain checkout branch and remote metadata separately", () => {
    const root = fixtureRoot();
    try {
        const primary = path.join(root, "primary");
        const linked = path.join(root, "linked");
        const unrelated = path.join(root, "unrelated");
        initializeRepository(root, primary);
        gitFor(root, primary, "remote", "add", "origin", "https://github.com/acme/shared.git");
        gitFor(root, primary, "worktree", "add", "--quiet", "--detach", linked);
        initializeRepository(root, unrelated);
        gitFor(root, unrelated, "remote", "add", "origin", "https://github.com/acme/shared.git");

        const options = catalogOptions(root);
        const primaryObservation = recordProjectObservation(primary, options);
        const linkedObservation = recordProjectObservation(linked, options);
        const unrelatedObservation = recordProjectObservation(unrelated, options);

        assert.equal(primaryObservation.project.projectId, linkedObservation.project.projectId);
        assert.notEqual(primaryObservation.project.checkoutId, linkedObservation.project.checkoutId);
        assert.equal(primaryObservation.project.checkoutRoot, realpathSync(primary));
        assert.equal(linkedObservation.project.checkoutRoot, realpathSync(linked));
        assert.equal(primaryObservation.project.currentBranch, "main");
        assert.equal(primaryObservation.project.detached, false);
        assert.equal(linkedObservation.project.currentBranch, null);
        assert.equal(linkedObservation.project.detached, true);
        assert.equal(primaryObservation.project.remoteRepositoryId, "acme/shared");
        assert.equal(linkedObservation.project.remoteRepositoryId, "acme/shared");
        assert.equal(unrelatedObservation.project.remoteRepositoryId, "acme/shared");
        assert.notEqual(primaryObservation.project.projectId, unrelatedObservation.project.projectId);
        assert.deepEqual(
            new Set(Object.keys(primaryObservation.project)),
            new Set([
                "checkoutId",
                "checkoutIdentity",
                "checkoutRoot",
                "currentBranch",
                "detached",
                "kind",
                "projectId",
                "projectIdentity",
                "projectRoot",
                "remoteRepositoryId"
            ])
        );
        assert.equal(statSync(primaryObservation.catalogPath).mode & 0o777, 0o600);

        const catalog = readObservedProjectCatalog(options);
        assert.equal(catalog.status, "valid");
        if (catalog.status === "valid") assert.equal(catalog.projects.length, 3);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("multi-remote attribution follows actual local upstream evidence and preserves checkout identity", () => {
    const root = fixtureRoot();
    try {
        const primary = path.join(root, "primary");
        const linked = path.join(root, "linked");
        const detached = path.join(root, "detached");
        initializeRepository(root, primary);
        gitFor(root, primary, "remote", "add", "origin", "https://github.com/upstream/parent.git");
        gitFor(root, primary, "remote", "add", "canonical", "https://github.com/owner/project.git");
        assert.equal(readRepositoryWorkspaceId(primary), null, "multiple untracked aliases do not imply origin");
        gitFor(root, primary, "config", "branch.main.remote", "canonical");
        gitFor(root, primary, "config", "branch.main.merge", "refs/heads/main");
        gitFor(root, primary, "worktree", "add", "--quiet", "-b", "feature", linked);
        gitFor(root, primary, "config", "branch.feature.remote", "origin");
        gitFor(root, primary, "config", "branch.feature.merge", "refs/heads/feature");
        gitFor(root, primary, "worktree", "add", "--quiet", "--detach", detached);
        const options = catalogOptions(root);
        const main = recordProjectObservation(primary, options);
        const feature = recordProjectObservation(linked, options);
        const headless = recordProjectObservation(detached, options);
        assert.equal(main.project.remoteRepositoryId, "owner/project");
        assert.equal(feature.project.remoteRepositoryId, "upstream/parent");
        assert.equal(headless.project.remoteRepositoryId, "owner/project");
        assert.equal(main.project.projectId, feature.project.projectId);
        assert.equal(main.project.projectId, headless.project.projectId);
        assert.equal(new Set([main.project.checkoutId, feature.project.checkoutId, headless.project.checkoutId]).size, 3);
        assert.deepEqual(new Set(readRepositoryRemoteIds(primary)), new Set(["owner/project", "upstream/parent"]));
        assert.equal(readRepositoryWorkspaceId(primary, ["upstream/parent"]), null, "tracking outside the allowed aliases is not relabeled");

        // Simulate the previously misattributed durable snapshot. A UI read
        // must correct the current label only after verifying the same
        // physical checkout, and cannot rewrite the saved observation.
        writeFileSync(
            main.catalogPath,
            JSON.stringify({
                schema: OBSERVED_PROJECT_CATALOG_SCHEMA,
                project: { ...main.project, remoteRepositoryId: "upstream/parent" }
            })
        );
        const oldSnapshot = readFileSync(main.catalogPath);
        const readback = readObservedProjectCatalog(options);
        assert.equal(readback.status, "valid");
        assert.equal(readback.projects.find((project) => project.checkoutId === main.project.checkoutId)?.remoteRepositoryId, "owner/project");
        assert.deepEqual(readFileSync(main.catalogPath), oldSnapshot);

        gitFor(root, primary, "config", "--add", "branch.main.remote", "origin");
        assert.equal(readRepositoryWorkspaceId(primary), null, "contradictory upstream evidence does not pick a remote");
        assert.equal(identifyProject(primary).projectId, main.project.projectId);
        gitFor(root, primary, "config", "--unset-all", "branch.main.remote");
        gitFor(root, primary, "config", "--unset", "branch.main.merge");
        assert.equal(readRepositoryWorkspaceId(primary), null);
        gitFor(root, primary, "remote", "remove", "origin");
        assert.equal(readRepositoryWorkspaceId(primary), "owner/project");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("remote aliases do not expose local path segments or mistake another host for GitHub", () => {
    assert.equal(projectIdFromRemoteUrl("/private/fixture/local.git"), null);
    assert.equal(projectIdFromRemoteUrl("file:///private/fixture/local.git"), null);
    assert.equal(projectIdFromRemoteUrl("https://token@example.invalid/owner/repo.git?private=secret"), "owner/repo");
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "repository");
        initializeRepository(root, checkout);
        gitFor(root, checkout, "remote", "add", "origin", "https://gitlab.example.invalid/owner/repo.git");
        assert.deepEqual(readRepositoryRemoteIds(checkout), ["owner/repo"]);
        assert.deepEqual(readRepositoryRemoteIds(checkout, "github.com"), []);
        gitFor(root, checkout, "remote", "add", "fork", "https://github.com/owner/repo.git");
        assert.equal(readRepositoryWorkspaceId(checkout), null, "same alias at two hosts is still ambiguous");
        assert.deepEqual(readRepositoryRemoteIds(checkout, "github.com"), ["owner/repo"]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("catalog reads refresh the current branch without mutating the stored snapshot", () => {
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "checkout");
        initializeRepository(root, checkout);
        const options = catalogOptions(root);
        const observation = recordProjectObservation(checkout, options);
        const snapshot = readFileSync(observation.catalogPath);
        const snapshotStat = statSync(observation.catalogPath);
        const catalogDirectory = path.dirname(observation.catalogPath);

        gitFor(root, checkout, "branch", "next");
        gitFor(root, checkout, "checkout", "--quiet", "next");

        const catalog = readObservedProjectCatalog(options);
        assert.equal(catalog.status, "valid");
        if (catalog.status === "valid") {
            const current = catalog.projects.find((project) => project.checkoutId === observation.project.checkoutId);
            assert.equal(current?.currentBranch, "next");
            assert.equal(current?.detached, false);
        }

        // The refresh is a read. The stored snapshot keeps the branch the
        // checkout was recorded on, its bytes and its timestamp are what they
        // were, and the catalogue holds exactly the checkout it held before.
        assert.deepEqual(readFileSync(observation.catalogPath), snapshot);
        assert.equal(statSync(observation.catalogPath).mtimeMs, snapshotStat.mtimeMs);
        assert.deepEqual(
            readdirSync(catalogDirectory).filter((name) => name.endsWith(".json")),
            [observation.project.checkoutId + ".json"]
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the resolver reads the recorded catalogue without refreshing Git state and without enrolling", () => {
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "checkout");
        const unobserved = path.join(root, "unobserved");
        initializeRepository(root, checkout);
        mkdirSync(unobserved, { recursive: true });
        const options = catalogOptions(root);
        const observation = recordProjectObservation(checkout, options);
        const snapshot = readFileSync(observation.catalogPath);
        const snapshotStat = statSync(observation.catalogPath);
        const catalogDirectory = path.dirname(observation.catalogPath);

        gitFor(root, checkout, "branch", "next");
        gitFor(root, checkout, "checkout", "--quiet", "next");

        // The resolver answers with the selection's own current facts rather
        // than with the branch the checkout was recorded on, so the recorded
        // snapshot's stale branch is not what a caller is told.
        const resolved = resolveProjectIdentity(checkout, options);
        assert.equal(resolved.kind, "git");
        assert.equal(resolved.currentBranch, "next");
        assert.equal(resolved.checkoutId, observation.project.checkoutId);

        // A selection nobody recorded is identified, and identifying it does
        // not enrol it.
        const unobservedIdentity = resolveProjectIdentity(unobserved, options);
        assert.equal(unobservedIdentity.kind, "directory");
        assert.equal(unobservedIdentity.checkoutRoot, realpathSync(unobserved));
        assert.deepEqual(resolveProjectIdentities([checkout, unobserved], options), [resolved, unobservedIdentity]);
        const excessiveSelections: string[] = [];
        for (let index = 0; index <= MAX_PROJECT_RESOLUTION_PATHS; index += 1) excessiveSelections.push(checkout);
        assert.throws(() => resolveProjectIdentities(excessiveSelections, options), /resolution limit/u);

        // Nothing was written by either resolution: the recorded snapshot is
        // byte-for-byte what it was, and the catalogue still holds exactly
        // the one checkout it held before.
        assert.deepEqual(readFileSync(observation.catalogPath), snapshot);
        assert.equal(statSync(observation.catalogPath).mtimeMs, snapshotStat.mtimeMs);
        assert.deepEqual(
            readdirSync(catalogDirectory).filter((name) => name.endsWith(".json")),
            [observation.project.checkoutId + ".json"]
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the resolver reads the validated catalogue rather than the branch-refreshing read", () => {
    // The two catalogue reads differ in cost rather than in answer: a
    // resolver never surfaces a recorded checkout's branch, so only the code
    // shows which read it uses. This is the guard against the resolver
    // reading every recorded checkout's Git state again to resolve one
    // selected path.
    const source = readFileSync(new URL("../src/workspaces/project-catalog.ts", import.meta.url), "utf8");
    const start = source.indexOf("export function resolveProjectIdentity");
    assert.notEqual(start, -1, "the resolver must exist");
    const nextExport = source.indexOf("\nexport ", start + 1);
    const singleResolver = source.slice(start, nextExport === -1 ? source.length : nextExport);
    assert.match(singleResolver, /resolveProjectIdentities\(\[checkoutPath\],\s*options\)/u, "single-path resolution uses the same batch owner");
    const batchStart = source.indexOf("export function resolveProjectIdentities");
    assert.notEqual(batchStart, -1, "the shared batch resolver must exist");
    const nextFunction = source.indexOf("\nfunction ", batchStart + 1);
    const resolver = source.slice(batchStart, nextFunction === -1 ? source.length : nextFunction);

    assert.match(
        resolver,
        /readProjectCatalog\(options,\s*false\)/u,
        "the resolver must read the validated catalogue without refreshing recorded Git state"
    );
    assert.equal(resolver.matchAll(/readProjectCatalog\(/gu).toArray().length, 1, "one canonical catalog read per bounded selection set");
    assert.doesNotMatch(resolver, /readObservedProjectCatalog/u, "the resolver must not use the branch-refreshing read");
});

test("remote-less non-Git projects with the same basename stay distinct across a same-filesystem rename", () => {
    const root = fixtureRoot();
    try {
        const first = path.join(root, "first-parent", "notes");
        const second = path.join(root, "second-parent", "notes");
        mkdirSync(first, { recursive: true });
        mkdirSync(second, { recursive: true });
        const options = catalogOptions(root);

        const firstObservation = recordProjectObservation(first, options);
        const secondObservation = recordProjectObservation(second, options);
        assert.equal(firstObservation.project.kind, "directory");
        assert.equal(firstObservation.project.remoteRepositoryId, null);
        assert.notEqual(firstObservation.project.projectId, secondObservation.project.projectId);
        assert.notEqual(firstObservation.project.checkoutId, secondObservation.project.checkoutId);

        const renamed = path.join(root, "first-parent", "renamed-notes");
        renameSync(first, renamed);
        const movedObservation = recordProjectObservation(renamed, options);

        assert.equal(movedObservation.project.projectId, firstObservation.project.projectId);
        assert.equal(movedObservation.project.checkoutId, firstObservation.project.checkoutId);
        assert.equal(movedObservation.project.projectRoot, realpathSync(renamed));
        assert.equal(movedObservation.project.checkoutRoot, realpathSync(renamed));
        assert.equal(readObservedProjectCatalog(options).status, "valid");
        const snapshotNames = readdirSync(path.dirname(movedObservation.catalogPath)).filter((name) => name.endsWith(".json"));
        assert.deepEqual(
            new Set(snapshotNames),
            new Set([firstObservation.project.checkoutId + ".json", secondObservation.project.checkoutId + ".json"])
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a nested selection below an observed non-Git project reuses its identity without walking to an outer Git checkout", () => {
    const root = fixtureRoot();
    try {
        const projectRoot = path.join(root, "native-project");
        const nested = path.join(projectRoot, "src", "feature");
        mkdirSync(nested, { recursive: true });
        const options = catalogOptions(root);
        const original = recordProjectObservation(projectRoot, options);

        initializeRepository(root, root);
        const nestedObservation = recordProjectObservation(nested, options);

        assert.equal(nestedObservation.project.projectId, original.project.projectId);
        assert.equal(nestedObservation.project.checkoutId, original.project.checkoutId);
        assert.equal(nestedObservation.project.checkoutRoot, realpathSync(projectRoot));
        assert.equal(nestedObservation.changed, false);
        const catalog = readObservedProjectCatalog(options);
        assert.equal(catalog.status, "valid");
        if (catalog.status === "valid") assert.equal(catalog.projects.length, 1);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("read-only resolution preserves an observed non-Git project for nested selections without enrollment", () => {
    const root = fixtureRoot();
    try {
        const projectRoot = path.join(root, "native-project");
        const nested = path.join(projectRoot, "src", "feature");
        mkdirSync(nested, { recursive: true });
        const options = catalogOptions(root);
        const original = recordProjectObservation(projectRoot, options);

        initializeRepository(root, root);
        const resolved = resolveProjectIdentity(nested, options);

        assert.equal(resolved.projectId, original.project.projectId);
        assert.equal(resolved.checkoutId, original.project.checkoutId);
        assert.equal(resolved.kind, "directory");
        assert.equal(resolved.checkoutRoot, realpathSync(projectRoot));
        const catalog = readObservedProjectCatalog(options);
        assert.equal(catalog.status, "valid");
        if (catalog.status === "valid") assert.equal(catalog.projects.length, 1);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an independent nested Git checkout is not absorbed by an earlier non-Git project", () => {
    const root = fixtureRoot();
    try {
        const projectRoot = path.join(root, "native-project");
        const repository = path.join(projectRoot, "nested-repository");
        const selection = path.join(repository, "src");
        mkdirSync(selection, { recursive: true });
        const options = catalogOptions(root);
        const outer = recordProjectObservation(projectRoot, options);

        initializeRepository(root, repository);
        const provisional = resolveProjectIdentity(selection, options);
        assert.equal(provisional.kind, "git");
        assert.equal(provisional.checkoutRoot, realpathSync(repository));
        assert.notEqual(provisional.projectId, outer.project.projectId);
        const observed = recordProjectObservation(selection, options);
        assert.equal(observed.project.projectId, provisional.projectId);
        assert.equal(observed.changed, true);
        assert.equal(resolveProjectIdentity(projectRoot, options).projectId, outer.project.projectId);
        const catalog = readObservedProjectCatalog(options);
        assert.equal(catalog.status, "valid");
        assert.deepEqual(new Set(catalog.projects.map((project) => project.projectId)), new Set([outer.project.projectId, provisional.projectId]));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an unresolved nested Git marker never attributes selection to the observed outer directory", () => {
    const root = fixtureRoot();
    try {
        const projectRoot = path.join(root, "native-project");
        const nested = path.join(projectRoot, "nested");
        mkdirSync(nested, { recursive: true });
        const options = catalogOptions(root);
        const outer = recordProjectObservation(projectRoot, options);
        writeFileSync(path.join(nested, ".git"), "gitdir: /nonexistent-boundary-fixture\n");
        assert.throws(() => resolveProjectIdentity(nested, options), /Git checkout metadata could not be resolved safely/u);
        assert.throws(() => recordProjectObservation(nested, options), /Git checkout metadata could not be resolved safely/u);
        assert.deepEqual(
            readObservedProjectCatalog(options).projects.map((project) => project.projectId),
            [outer.project.projectId]
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("read-only resolution identifies unobserved physical directories and Git checkouts without enrollment", () => {
    const root = fixtureRoot();
    try {
        const directory = path.join(root, "plain-directory");
        const repository = path.join(root, "repository");
        mkdirSync(directory);
        initializeRepository(root, repository);
        const options = catalogOptions(root);

        const directoryIdentity = resolveProjectIdentity(directory, options);
        const repositoryIdentity = resolveProjectIdentity(repository, options);

        assert.equal(directoryIdentity.kind, "directory");
        assert.equal(directoryIdentity.checkoutRoot, realpathSync(directory));
        assert.equal(repositoryIdentity.kind, "git");
        assert.equal(repositoryIdentity.currentBranch, "main");
        assert.notEqual(directoryIdentity.projectId, repositoryIdentity.projectId);
        assert.equal(readObservedProjectCatalog(options).status, "unavailable");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

async function observeInProcess(
    checkoutPath: string,
    options: ReturnType<typeof catalogOptions>
): Promise<{
    projectId: string;
    checkoutId: string;
    catalogPath: string;
}> {
    const { stdout } = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL("project-catalog-writer.ts", import.meta.url)),
        JSON.stringify({ checkoutPath, options })
    ]);
    return JSON.parse(stdout) as { projectId: string; checkoutId: string; catalogPath: string };
}

test("concurrent observations of distinct checkouts persist one snapshot per checkout", async () => {
    const root = fixtureRoot();
    try {
        const checkouts = ["one", "two", "three"].map((name) => path.join(root, name, "same-name"));
        for (const checkout of checkouts) mkdirSync(checkout, { recursive: true });
        const options = catalogOptions(root);

        const observations = await Promise.all(checkouts.map((checkoutPath) => observeInProcess(checkoutPath, options)));

        assert.equal(new Set(observations.map(({ checkoutId }) => checkoutId)).size, checkouts.length);
        assert.equal(new Set(observations.map(({ projectId }) => projectId)).size, checkouts.length);
        const catalog = readObservedProjectCatalog(options);
        assert.equal(catalog.status, "valid");
        if (catalog.status === "valid") assert.equal(catalog.projects.length, checkouts.length);
        assert.equal(new Set(observations.map(({ catalogPath }) => catalogPath)).size, checkouts.length);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("observed-project writer refuses busy ownership before publishing", () => {
    const root = fixtureRoot();
    try {
        const first = path.join(root, "first");
        const second = path.join(root, "second");
        mkdirSync(first);
        mkdirSync(second);
        const options = catalogOptions(root);
        const stored = recordProjectObservation(first, options);
        const directory = path.dirname(stored.catalogPath);
        const lease = tryAcquireDirectoryLease(directory, "exclusive");
        assert.notEqual(lease, null);
        try {
            assert.throws(() => recordProjectObservation(second, options), ObservedProjectCatalogBusyError);
            const catalog = readObservedProjectCatalog(options);
            assert.equal(catalog.status, "valid");
            assert.equal(catalog.projects.length, 1);
        } finally {
            closeSync(lease!);
        }
        assert.equal(recordProjectObservation(second, options).changed, true);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("concurrent observed-project writers cannot consume the same final capacity slot", async () => {
    const root = fixtureRoot();
    try {
        const options = catalogOptions(root);
        const checkouts = Array.from({ length: 513 }, (_, index) => path.join(root, `checkout-${index}`));
        for (const checkout of checkouts) mkdirSync(checkout);
        const first = recordProjectObservation(checkouts[0]!, options);
        const directory = path.dirname(first.catalogPath);
        // Seed the actual reader's final remaining slot with canonical snapshots
        // of real local directories, avoiding an unrelated quadratic setup.
        for (const checkout of checkouts.slice(1, 511)) {
            const project = identifyProject(checkout);
            writeFileSync(path.join(directory, `${project.checkoutId}.json`), JSON.stringify({ schema: OBSERVED_PROJECT_CATALOG_SCHEMA, project }), {
                mode: 0o600
            });
        }
        const before = readObservedProjectCatalog(options);
        assert.equal(before.status, "valid");
        assert.equal(before.projects.length, 511);
        const results = await Promise.allSettled(checkouts.slice(511).map((checkout) => observeInProcess(checkout, options)));
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        const refused = results.find((result) => result.status === "rejected");
        assert.match(String(refused?.reason), /capacity/u);
        const after = readObservedProjectCatalog(options);
        assert.equal(after.status, "valid");
        assert.equal(after.projects.length, 512);
        assert.equal(recordProjectObservation(checkouts[0]!, options).changed, false);
        const moved = path.join(root, "moved-first");
        renameSync(checkouts[0]!, moved);
        const updated = recordProjectObservation(moved, options);
        assert.equal(updated.changed, true);
        assert.equal(updated.project.checkoutId, first.project.checkoutId);
        assert.equal(readObservedProjectCatalog(options).projects.length, 512);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("observed-project writer preserves the reader's raw entry capacity", () => {
    const root = fixtureRoot();
    try {
        const first = path.join(root, "first");
        const second = path.join(root, "second");
        mkdirSync(first);
        mkdirSync(second);
        const options = catalogOptions(root);
        const stored = recordProjectObservation(first, options);
        const directory = path.dirname(stored.catalogPath);
        const existingCount = readdirSync(directory).length;
        for (let index = existingCount; index < 1024; index += 1) {
            writeFileSync(path.join(directory, `non-snapshot-${index}`), "");
        }
        assert.equal(readObservedProjectCatalog(options).status, "valid");
        assert.throws(() => recordProjectObservation(second, options), /capacity/u);
        assert.equal(readObservedProjectCatalog(options).status, "valid");
        assert.equal(recordProjectObservation(first, options).changed, false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("symlinked catalog directories and snapshot files are rejected", () => {
    const root = fixtureRoot();
    try {
        const configDirectory = path.join(root, "autodev-config");
        const redirected = path.join(root, "redirected-catalog");
        mkdirSync(configDirectory, { recursive: true });
        mkdirSync(redirected, { recursive: true });
        symlinkSync(redirected, path.join(configDirectory, "observed-projects"));
        const options = catalogOptions(root);

        assert.equal(readObservedProjectCatalog(options).status, "invalid");
        assert.throws(() => recordProjectObservation(root, options));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }

    const snapshotRoot = fixtureRoot();
    try {
        const checkout = path.join(snapshotRoot, "checkout");
        mkdirSync(checkout);
        const options = catalogOptions(snapshotRoot);
        const observation = recordProjectObservation(checkout, options);
        const target = path.join(snapshotRoot, "snapshot-target");
        writeFileSync(target, JSON.stringify({ schema: OBSERVED_PROJECT_CATALOG_SCHEMA }));
        rmSync(observation.catalogPath);
        symlinkSync(target, observation.catalogPath);

        assert.equal(readObservedProjectCatalog(options).status, "invalid");
        assert.throws(() => recordProjectObservation(checkout, options));
    } finally {
        rmSync(snapshotRoot, { recursive: true, force: true });
    }
});

test("malformed, entitlement-bearing, and oversized snapshots fail closed", () => {
    const root = fixtureRoot();
    try {
        const checkout = path.join(root, "checkout");
        mkdirSync(checkout);
        const options = catalogOptions(root);
        const observation = recordProjectObservation(checkout, options);

        const snapshot = JSON.parse(readFileSync(observation.catalogPath, "utf8")) as {
            schema: string;
            project: Record<string, unknown>;
        };
        writeFileSync(observation.catalogPath, "{");
        assert.equal(readObservedProjectCatalog(options).status, "invalid");

        snapshot.schema = OBSERVED_PROJECT_CATALOG_SCHEMA;
        snapshot.project.pushGrant = true;
        writeFileSync(observation.catalogPath, JSON.stringify(snapshot));
        assert.equal(readObservedProjectCatalog(options).status, "invalid");

        writeFileSync(observation.catalogPath, "x".repeat(33 * 1024));
        assert.equal(readObservedProjectCatalog(options).status, "invalid");
        assert.throws(() => recordProjectObservation(checkout, options));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
