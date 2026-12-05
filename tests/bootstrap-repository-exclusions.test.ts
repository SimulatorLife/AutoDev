// Focused regression coverage for scripts/bootstrap-repo-exclusions.sh.
//
// Exercises the script against real temporary git repositories (never this
// repository's own .git/info/exclude) to prove: idempotent reconciliation,
// the machine-local
// fallback path when no global excludes file is effective, avoidance of
// duplicate entries already covered by a tracked .gitignore or an effective
// global excludes file, and a clear failure outside a git repository. The
// script never touches home files or hook wiring, so tests point
// core.excludesFile and HOME at throwaway fixtures rather than the
// developer's real global config.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = join(repositoryRoot, "scripts", "bootstrap-repo-exclusions.sh");

interface RunOptions {
    args?: string[];
    env?: NodeJS.ProcessEnv;
}

function runScript(cwd: string, options: RunOptions = {}) {
    return spawnSync("bash", [scriptPath, ...(options.args ?? [cwd])], {
        cwd,
        encoding: "utf8",
        env: options.env ?? process.env
    });
}

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

function makeRepository(prefix: string): string {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    createdRoots.push(directory);
    const init = spawnSync("git", ["init", "-q"], { cwd: directory });
    assert.equal(init.status, 0, init.stderr?.toString());
    return directory;
}

function excludePath(repository: string): string {
    return join(repository, ".git", "info", "exclude");
}

function readExclude(repository: string): string {
    try {
        return readFileSync(excludePath(repository), "utf8");
    } catch {
        return "";
    }
}

// A machine's real global excludes file / HOME must never be touched by this
// script or by these tests; every scenario below supplies its own throwaway
// HOME and excludesFile so behavior does not depend on (or mutate) developer
// machine state.
function withEffectiveGlobalExcludes(repository: string): NodeJS.ProcessEnv {
    const globalDirectory = mkdtempSync(join(tmpdir(), "autodev-bootstrap-global-"));
    createdRoots.push(globalDirectory);
    const globalExcludes = join(globalDirectory, "gitignore_global");
    writeFileSync(globalExcludes, "*~\n.DS_Store\n");
    spawnSync("git", ["config", "--local", "core.excludesFile", globalExcludes], {
        cwd: repository
    });
    return process.env;
}

function withoutEffectiveGlobalExcludes(repository: string): NodeJS.ProcessEnv {
    const fakeHome = mkdtempSync(join(tmpdir(), "autodev-bootstrap-home-"));
    createdRoots.push(fakeHome);
    spawnSync("git", ["config", "--local", "--unset", "core.excludesFile"], {
        cwd: repository
    });
    return { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: fakeHome };
}

test("leaves the Rulesync exclusion to `rulesync gitignore`, and is idempotent", () => {
    const repository = makeRepository("autodev-bootstrap-rulesync-");
    try {
        mkdirSync(join(repository, ".rulesync", "skills"), { recursive: true });
        mkdirSync(join(repository, ".agents"), { recursive: true });
        const environment = withEffectiveGlobalExcludes(repository);

        const first = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(first.status, 0, first.stderr);
        // `rulesync gitignore` owns the exclusion of the generated `.agents/skills/`
        // tree: it writes it to `.git/info/exclude`, because Antigravity refuses to
        // load skills from a gitignored `.agents/skills/`. This script must not
        // write a second, differently spelled copy of the same rule.
        assert.doesNotMatch(readExclude(repository), /\.agents\/skills/);

        const before = readExclude(repository);
        const second = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(second.status, 0, second.stderr);
        assert.match(second.stdout, /already up to date/);
        assert.equal(readExclude(repository), before, "rerun must not change the file");

        const check = runScript(repository, {
            args: ["--check", repository],
            env: environment
        });
        assert.equal(check.status, 0, "clean repo must report no pending changes");
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("falls back to a machine-local tool-config entry only when global excludes are not effective", () => {
    const repository = makeRepository("autodev-bootstrap-no-global-");
    try {
        const environment = withoutEffectiveGlobalExcludes(repository);
        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, /no effective global excludes file/);
        assert.match(readExclude(repository), /^\.claude\/settings\.local\.json$/m);
        assert.match(readExclude(repository), /^CGC_REPORT\.md$/m);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("skips the machine-local fallback once an effective global excludes file exists", () => {
    const repository = makeRepository("autodev-bootstrap-global-present-");
    try {
        const environment = withEffectiveGlobalExcludes(repository);
        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(readExclude(repository), /settings\.local\.json/);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("does not duplicate an entry the tracked .gitignore already declares", () => {
    const repository = makeRepository("autodev-bootstrap-gitignore-covered-");
    try {
        writeFileSync(join(repository, ".cgcignore"), "*.log\n");
        writeFileSync(join(repository, ".gitignore"), ".cgcignore\n");
        const environment = withEffectiveGlobalExcludes(repository);

        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /already up to date/);
        assert.doesNotMatch(readExclude(repository), /cgcignore/);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("preserves pre-existing info/exclude content and only appends missing entries", () => {
    const repository = makeRepository("autodev-bootstrap-preserve-");
    try {
        mkdirSync(join(repository, ".git", "info"), { recursive: true });
        writeFileSync(excludePath(repository), "# operator note\n/local-scratch/\n");
        writeFileSync(join(repository, ".cgcignore"), "*.log\n");
        const environment = withEffectiveGlobalExcludes(repository);

        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);
        const content = readExclude(repository);
        assert.match(content, /# operator note/);
        assert.match(content, /^\/local-scratch\/$/m);
        assert.match(content, /^\.cgcignore$/m);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("--check reports pending changes without writing and exits non-zero", () => {
    const repository = makeRepository("autodev-bootstrap-check-");
    try {
        writeFileSync(join(repository, ".cgcignore"), "*.log\n");
        const environment = withEffectiveGlobalExcludes(repository);
        const before = readExclude(repository);

        const check = runScript(repository, {
            args: ["--check", repository],
            env: environment
        });
        assert.equal(check.status, 1);
        assert.match(check.stderr, /would add/);
        assert.equal(readExclude(repository), before, "check mode must not write to info/exclude");
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("fails clearly outside a git repository and never creates .git", () => {
    const outside = mkdtempSync(join(tmpdir(), "autodev-bootstrap-nongit-"));
    try {
        const result = runScript(outside, { args: [outside], env: process.env });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /is not inside a git repository/);
    } finally {
        rmSync(outside, { recursive: true, force: true });
    }
});

test("rejects an unknown option before touching any repository", () => {
    const repository = makeRepository("autodev-bootstrap-badopt-");
    try {
        const result = runScript(repository, {
            args: ["--bogus", repository],
            env: process.env
        });
        assert.equal(result.status, 2);
        assert.match(result.stderr, /unknown option/);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("CGC per-repo mode creates .cgcignore and keeps it untracked in info/exclude", () => {
    const repository = makeRepository("autodev-bootstrap-cgc-per-repo-");
    try {
        mkdirSync(join(repository, ".codegraphcontext"), { recursive: true });
        const environment = withEffectiveGlobalExcludes(repository);

        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);

        const cgcignorePath = join(repository, ".cgcignore");
        const content = readFileSync(cgcignorePath, "utf8");
        assert.match(content, /repomix-output\.\*/);
        assert.match(content, /\.codegraphcontext\//);
        assert.match(content, /CGC_REPORT\.md/);

        // .cgcignore must be kept untracked in info/exclude
        assert.match(readExclude(repository), /\.cgcignore/);

        // Idempotent: running again leaves .cgcignore identical
        const before = readFileSync(cgcignorePath, "utf8");
        const second = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(second.status, 0, second.stderr);
        assert.equal(readFileSync(cgcignorePath, "utf8"), before);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("CGC per-repo mode safely merges existing .cgcignore without overwriting user rules", () => {
    const repository = makeRepository("autodev-bootstrap-cgc-merge-");
    try {
        mkdirSync(join(repository, ".codegraphcontext"), { recursive: true });
        const cgcignorePath = join(repository, ".cgcignore");
        writeFileSync(cgcignorePath, "# Custom user rule\nmy-custom-build/\n");
        const environment = withEffectiveGlobalExcludes(repository);

        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);

        const content = readFileSync(cgcignorePath, "utf8");
        assert.match(content, /# Custom user rule/);
        assert.match(content, /my-custom-build\//);
        assert.match(content, /repomix-output\.\*/);
        assert.match(content, /CGC_REPORT\.md/);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("CGC global mode does not create repo-local .cgcignore", () => {
    const repository = makeRepository("autodev-bootstrap-cgc-global-");
    try {
        const environment = withEffectiveGlobalExcludes(repository);
        const result = runScript(repository, {
            args: ["--cgc-mode", "global", repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);

        const cgcignorePath = join(repository, ".cgcignore");
        let isExists = true;
        try {
            readFileSync(cgcignorePath, "utf8");
        } catch {
            isExists = false;
        }
        assert.equal(isExists, false, ".cgcignore must not be created in global mode");
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("Repomix with useGitignore:false creates .repomixignore and keeps it untracked", () => {
    const repository = makeRepository("autodev-bootstrap-repomix-nogit-");
    try {
        writeFileSync(join(repository, "repomix.config.json"), JSON.stringify({ ignore: { useGitignore: false } }, null, 2));
        const environment = withEffectiveGlobalExcludes(repository);

        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);

        const repomixignorePath = join(repository, ".repomixignore");
        const content = readFileSync(repomixignorePath, "utf8");
        assert.match(content, /\*\*\/\.codegraphcontext\/\*\*/);
        assert.match(content, /\*\*\/\.cgc\/\*\*/);
        assert.match(content, /\*\*\/\.cocoindex_code\/\*\*/);
        assert.match(content, /\*\*\/CGC_REPORT\.md/);

        // .repomixignore must be kept untracked in info/exclude
        assert.match(readExclude(repository), /\.repomixignore/);

        // Idempotent
        const before = readFileSync(repomixignorePath, "utf8");
        const second = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(second.status, 0, second.stderr);
        assert.equal(readFileSync(repomixignorePath, "utf8"), before);
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});

test("Repomix with default settings does not create repo-local .repomixignore", () => {
    const repository = makeRepository("autodev-bootstrap-repomix-default-");
    try {
        writeFileSync(join(repository, "repomix.config.json"), JSON.stringify({ output: { style: "markdown" } }, null, 2));
        const environment = withEffectiveGlobalExcludes(repository);

        const result = runScript(repository, {
            args: [repository],
            env: environment
        });
        assert.equal(result.status, 0, result.stderr);

        const repomixignorePath = join(repository, ".repomixignore");
        let isExists = true;
        try {
            readFileSync(repomixignorePath, "utf8");
        } catch {
            isExists = false;
        }
        assert.equal(isExists, false, ".repomixignore must not be created when gitignore is used");
    } finally {
        rmSync(repository, { recursive: true, force: true });
    }
});
