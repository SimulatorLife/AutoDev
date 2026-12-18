import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";

import rootPackage from "../../package.json" with { type: "json" };

const { MAX_GITHUB_RELEASE_BODY_LENGTH } = (await import(new URL("../../release-notes.js", import.meta.url).href)) as {
    MAX_GITHUB_RELEASE_BODY_LENGTH: number;
};

type ReleaseConfig = {
    tagFormat: string;
    plugins: readonly (readonly [string, Record<string, unknown>])[];
};

const { default: releaseConfig } = (await import(new URL("../../release.config.js", import.meta.url).href)) as {
    default: ReleaseConfig;
};
const semanticReleaseRequire = createRequire(import.meta.resolve("semantic-release"));
const githubPluginRequire = createRequire(semanticReleaseRequire.resolve("@semantic-release/github"));
const analyzerModuleUrl = pathToFileURL(semanticReleaseRequire.resolve("@semantic-release/commit-analyzer"));
const { analyzeCommits } = await import(analyzerModuleUrl.href);

function pluginOptions(name: string): Record<string, unknown> {
    const plugin = releaseConfig.plugins.find(([pluginName]) => pluginName === name);
    assert.ok(plugin, "release config must include " + name);
    return plugin[1];
}

const analyzerOptions = pluginOptions("@semantic-release/commit-analyzer");

function git(cwd: string, ...gitArguments: readonly string[]): string {
    return execFileSync("git", gitArguments, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Release Test",
            GIT_COMMITTER_NAME: "Release Test",
            GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
            GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com"
        }
    }).trim();
}

test("semantic-release creates and advances real local Git releases without publishing to npm", async (context) => {
    type LocalReleaseResult = false | { nextRelease: { version: string; gitTag: string } };
    const temporary = await mkdtemp(path.join(tmpdir(), "autodev-release-"));
    context.after(async () => rm(temporary, { recursive: true, force: true }));
    const repository = path.join(temporary, "work");
    const remote = path.join(temporary, "remote.git");
    await mkdir(repository);
    git(temporary, "init", "--bare", "-b", "main", remote);
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "Release Test");
    git(repository, "config", "user.email", "release-test@example.invalid");
    git(repository, "config", "commit.gpgsign", "false");
    git(repository, "remote", "add", "origin", remote);
    const manifest = path.join(repository, "package.json");
    const initialManifest = { name: "autodev-release-test", private: true, version: "1.0.0", packageManager: rootPackage.packageManager };
    const workspaceManifest = JSON.stringify({ name: "autodev-release-child", private: true }, null, 2) + "\n";
    // pnpm 12 tracks `packageManager` in the first YAML document of `pnpm-lock.yaml`;
    // include it in the fixture just like the real repository so `pnpm pkg set` does
    // not synthesize a new untracked lockfile.
    const rootLockfile = await readFile(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8");
    const lockfileDocumentSeparator = rootLockfile.indexOf("\n---\n");
    assert.ok(lockfileDocumentSeparator !== -1, "root pnpm-lock.yaml must include the packageManager document");
    const packageManagerLockfile = rootLockfile.slice(0, lockfileDocumentSeparator + "\n---\n".length);
    assert.ok(packageManagerLockfile.includes("packageManagerDependencies:"), "root pnpm-lock.yaml must lock packageManagerDependencies");
    await writeFile(manifest, JSON.stringify(initialManifest, null, 2) + "\n");
    await mkdir(path.join(repository, "child"));
    await writeFile(path.join(repository, "child", "package.json"), workspaceManifest);
    await writeFile(path.join(repository, "pnpm-workspace.yaml"), "packages:\n  - child\n");
    await writeFile(path.join(repository, "pnpm-lock.yaml"), packageManagerLockfile);
    git(repository, "add", "package.json", "child/package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml");
    git(repository, "commit", "-m", "feat: initial release");
    git(repository, "push", "-u", "origin", "main");

    const { default: semanticRelease } = (await import(import.meta.resolve("semantic-release"))) as {
        default: (
            options: Record<string, unknown>,
            config: {
                cwd: string;
                env: NodeJS.ProcessEnv;
                stdout: PassThrough;
                stderr: PassThrough;
            }
        ) => Promise<LocalReleaseResult>;
    };
    const rootRequire = createRequire(new URL("../../release.config.js", import.meta.url));
    const plugins = releaseConfig.plugins
        .filter(([name]) => name !== "@semantic-release/github")
        .map(([name, options]) => [
            name === "@semantic-release/git" || name === "@semantic-release/exec" ? rootRequire.resolve(name) : semanticReleaseRequire.resolve(name),
            options
        ]);
    // semantic-release still detects its branch through env-ci when ci is
    // false. In a pull_request workflow, GITHUB_ACTIONS selects GitHub's PR
    // merge ref instead of this fixture's local main branch.
    let releaseOutput = "";
    const release = async (): Promise<LocalReleaseResult> => {
        const output = new PassThrough();
        output.setEncoding("utf8");
        output.on("data", (chunk) => {
            releaseOutput += chunk;
        });
        const releaseEnvironment = { ...process.env };
        delete releaseEnvironment.GITHUB_ACTIONS;
        try {
            return await semanticRelease(
                {
                    branches: ["main"],
                    tagFormat: releaseConfig.tagFormat,
                    repositoryUrl: pathToFileURL(remote).href,
                    plugins,
                    ci: false,
                    dryRun: false
                },
                { cwd: repository, env: releaseEnvironment, stdout: output, stderr: output }
            );
        } finally {
            output.destroy();
        }
    };
    const commit = (message: string): void => {
        git(repository, "commit", "--allow-empty", "-m", message);
        git(repository, "push", "origin", "main");
    };
    const verify = async (expected: string): Promise<void> => {
        const result = await release();
        assert.ok(result, releaseOutput);
        assert.equal(result.nextRelease.version, expected);
        assert.equal(result.nextRelease.gitTag, "v" + expected);
        const expectedManifest = { ...initialManifest, version: expected };
        assert.deepEqual(JSON.parse(git(remote, "show", "v" + expected + ":package.json")), expectedManifest);
        assert.deepEqual(JSON.parse(await readFile(manifest, "utf8")), expectedManifest);
        assert.equal(await readFile(path.join(repository, "child", "package.json"), "utf8"), workspaceManifest);
        assert.equal(await readFile(path.join(repository, "pnpm-lock.yaml"), "utf8"), packageManagerLockfile);
        assert.equal(git(repository, "status", "--porcelain"), "");
        if (expected !== initialManifest.version) {
            assert.equal(git(remote, "diff-tree", "--no-commit-id", "--name-only", "-r", "v" + expected), "package.json");
        }
    };

    const initialHead = git(repository, "rev-parse", "HEAD");
    await verify("1.0.0");
    assert.equal(git(remote, "rev-parse", "v1.0.0"), initialHead, "the initial version must not create a formatting-only commit");
    commit("docs: clarify installation");
    assert.equal(await release(), false);
    commit("fix: correct runtime");
    await verify("1.0.1");
    commit("feat: extend runtime");
    await verify("1.1.0");
    commit("feat!: replace runtime contract");
    await verify("2.0.0");

    // A publication that follows a release creates no version, because the
    // release it would follow is already tagged. The contract is one
    // contract, so it is proven once, after the whole release sequence,
    // rather than after every version the sequence produced.
    assert.equal(await release(), false, "repeated publication must not create another version");
});

test("release gate requires exact successful push checks and safely recovers incomplete publications", async (context) => {
    const { checkRelease } = (await import(new URL("../../release-gate.js", import.meta.url).href)) as {
        checkRelease: (options: {
            git: (arguments_: string[]) => string;
            gh: (arguments_: string[], input?: string) => string;
            report: (message: string) => void;
            repositoryUrl: string;
        }) => boolean;
    };
    const repository = await mkdtemp(path.join(tmpdir(), "autodev-release-gate-"));
    context.after(async () => rm(repository, { recursive: true, force: true }));
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "Release Test");
    git(repository, "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git(repository, "config", "commit.gpgsign", "false");
    const manifest = path.join(repository, "package.json");
    const commitVersion = async (version: string, subject: string, notes?: string): Promise<string> => {
        await writeFile(manifest, JSON.stringify({ name: "release-test", private: true, version }) + "\n");
        git(repository, "add", "package.json");
        git(repository, "commit", "-m", subject, ...(notes ? ["-m", notes] : []));
        return git(repository, "rev-parse", "HEAD");
    };
    const initial = await commitVersion("1.0.0", "feat: initial");
    const checks = new Map<string, Set<string>>();
    const published = new Set<string>();
    const creations: { args: string[]; input?: string }[] = [];
    const canRelease = (): boolean =>
        checkRelease({
            git: (arguments_) => git(repository, ...arguments_),
            gh: (arguments_, input) => {
                if (arguments_[0] === "run") {
                    assert.equal(arguments_[arguments_.indexOf("--branch") + 1], "main");
                    assert.equal(arguments_[arguments_.indexOf("--event") + 1], "push");
                    assert.match(arguments_.at(-1) ?? "", /\.event == "push"/u);
                    const sha = arguments_[arguments_.indexOf("--commit") + 1] ?? "";
                    const workflow = arguments_[arguments_.indexOf("--workflow") + 1] ?? "";
                    return String(checks.get(sha)?.has(workflow) ?? false);
                }
                if (arguments_[0] === "api") return [...published].join("\n");
                assert.deepEqual(arguments_.slice(0, 2), ["release", "create"]);
                assert.ok(arguments_.includes("--verify-tag"));
                const tag = arguments_[2] ?? "";
                creations.push({ args: arguments_, ...(input !== undefined && { input }) });
                published.add(tag);
                return "";
            },
            report: () => undefined,
            repositoryUrl: "https://github.com/SimulatorLife/AutoDev.git"
        });

    assert.equal(canRelease(), false);
    checks.set(initial, new Set(["Gates"]));
    assert.equal(canRelease(), true);

    git(repository, "tag", "v1.0.0");
    assert.equal(canRelease(), false);
    assert.equal(creations.length, 1);
    assert.ok(creations[0]?.args.includes("--notes-file"));
    assert.equal(creations[0]?.args.includes("--generate-notes"), false);
    assert.ok(creations[0]?.input?.startsWith("Initial AutoDev release 1.0.0."));
    assert.ok((creations[0]?.input?.length ?? Infinity) <= MAX_GITHUB_RELEASE_BODY_LENGTH);
    assert.equal(canRelease(), false);
    assert.equal(creations.length, 1);

    git(repository, "commit", "--allow-empty", "-m", "fix: runtime");
    const source = git(repository, "rev-parse", "HEAD");
    checks.set(source, new Set(["Gates"]));
    const release = await commitVersion("1.0.1", "chore(release): v1.0.1", "Generated release notes");
    assert.equal(canRelease(), true, "an interrupted version commit inherits only its validated parent");
    git(repository, "tag", "v1.0.1", release);
    git(repository, "commit", "--allow-empty", "-m", "fix: later unvalidated change");
    const nextSource = git(repository, "rev-parse", "HEAD");
    assert.equal(canRelease(), false, "recover the earlier tag without qualifying the newer head");
    assert.equal(creations.length, 2);
    assert.equal(creations[1]?.input, "Generated release notes");
    assert.equal(canRelease(), false);
    assert.equal(creations.length, 2);
    checks.set(nextSource, new Set(["Gates"]));
    assert.equal(canRelease(), true, "the newer head must pass its own checks");

    await writeFile(path.join(repository, "unvalidated.txt"), "unvalidated");
    git(repository, "add", "unvalidated.txt");
    await commitVersion("1.0.2", "chore(release): v1.0.2");
    assert.equal(canRelease(), false, "a commit that also changes source must pass its own checks");
    git(repository, "tag", "v1.0.2");
    assert.throws(canRelease, /Cannot recover unvalidated release tag/u);
    assert.equal(creations.length, 2);
    git(repository, "tag", "v1.0.3");
    assert.throws(canRelease, /Release tag does not match its private root manifest/u);
    assert.equal(creations.length, 2);
});

async function analyze(messages: readonly string[]): Promise<string | null> {
    const commits = messages.map((message, index) => ({
        hash: index.toString(16).padStart(40, "0"),
        message
    }));
    return analyzeCommits(analyzerOptions, {
        commits,
        logger: { log: () => undefined }
    });
}

test("commit analysis follows the configured Conventional Commit release rules", async () => {
    assert.equal(await analyze(["docs: clarify local setup"]), null);
    assert.equal(await analyze(["chore: maintain release tooling"]), "patch");
    assert.equal(await analyze(["feat: add automatic releases"]), "minor");
    assert.equal(await analyze(["feat!: replace the configuration format"]), "major");
    assert.equal(await analyze(["fix: correct the config parser\n\nBREAKING CHANGE: the parser now rejects legacy input"]), "major");
    assert.equal(await analyze(["docs: clarify setup", "fix: correct the setup command"]), "patch");
});

test("release tags and package versions have one root owner", async () => {
    assert.equal(releaseConfig.tagFormat, "v${version}");
    assert.match(rootPackage.version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u);

    for (const workspace of ["core", "runtime", "console", "data"]) {
        const manifestUrl = new URL("../../" + workspace + "/package.json", import.meta.url);
        const manifest = JSON.parse(await readFile(manifestUrl, "utf8")) as Record<string, unknown>;
        assert.equal("version" in manifest, false, workspace + " must use the root package version");
    }
});

test("release workflow requires a successful Gates push workflow for the current main SHA", async () => {
    const workflowUrl = new URL("../../.github/workflows/release.yml", import.meta.url);
    const workflow = await readFile(workflowUrl, "utf8");
    assert.ok(workflow.includes("  workflow_run:"), "release workflow must use workflow_run");

    const workflowNamesStart = workflow.indexOf("    workflows:");
    const workflowNamesEnd = workflow.indexOf("    types:", workflowNamesStart);
    assert.notEqual(workflowNamesStart, -1, "release workflow must name its upstream workflows");
    assert.ok(workflowNamesEnd > workflowNamesStart, "workflow names must be under workflow_run");
    const configuredNames = workflow
        .slice(workflowNamesStart, workflowNamesEnd)
        .split("\n")
        .slice(1)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2));

    const { requiredWorkflows } = (await import(new URL("../../release-gate.js", import.meta.url).href)) as {
        requiredWorkflows: readonly string[];
    };
    assert.deepEqual(configuredNames, requiredWorkflows);
    assert.deepEqual(configuredNames, ["Gates"]);
    assert.ok(workflow.includes("workflow_run.conclusion == 'success'"));
    assert.ok(workflow.includes("workflow_run.event == 'push'"));
    assert.ok(workflow.includes("workflow_dispatch:"));
    assert.ok(workflow.includes("schedule:"));
    assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
    assert.ok(workflow.includes("run: node release-gate.js"));
    assert.ok(workflow.includes("git rev-parse origin/main"));
    assert.ok(workflow.includes("GITHUB_STEP_SUMMARY"));
});

test("GitHub release descriptions summarize the initial history and stay below the API limit", async () => {
    const { template } = (await import(pathToFileURL(githubPluginRequire.resolve("lodash-es")).href)) as {
        template: (
            source: string
        ) => (context: {
            lastRelease: { gitHead?: string; gitTag?: string };
            nextRelease: { gitTag: string; notes: string; version: string };
            options: { repositoryUrl: string };
        }) => string;
    };
    const releaseBodyTemplate = pluginOptions("@semantic-release/github").releaseBodyTemplate;
    assert.equal(typeof releaseBodyTemplate, "string");
    const render = template(releaseBodyTemplate as string);
    const repositoryUrl = "https://github.com/SimulatorLife/AutoDev.git";
    const historyUrl = "https://github.com/SimulatorLife/AutoDev/commits/v1.0.0";
    const historicalNotes = "- feat: historical change\n".repeat(20_000);

    const initialBody = render({
        lastRelease: {},
        nextRelease: { gitTag: "v1.0.0", notes: historicalNotes, version: "1.0.0" },
        options: { repositoryUrl }
    });
    assert.ok(initialBody.length <= MAX_GITHUB_RELEASE_BODY_LENGTH);
    assert.equal(initialBody, "Initial AutoDev release 1.0.0. See the [full commit history](" + historyUrl + ").");

    const ordinaryNotes = "## 1.0.1\n\n- fix: correct runtime\n";
    assert.equal(
        render({
            lastRelease: { gitHead: "previous", gitTag: "v1.0.0" },
            nextRelease: { gitTag: "v1.0.1", notes: ordinaryNotes, version: "1.0.1" },
            options: { repositoryUrl }
        }),
        ordinaryNotes
    );

    const oversizedNotes = "- fix: bounded change\n".repeat(20_000);
    const boundedBody = render({
        lastRelease: { gitHead: "previous", gitTag: "v1.0.0" },
        nextRelease: { gitTag: "v1.0.1", notes: oversizedNotes, version: "1.0.1" },
        options: { repositoryUrl }
    });
    assert.ok(boundedBody.length <= MAX_GITHUB_RELEASE_BODY_LENGTH);
    assert.match(boundedBody, /release notes exceeded GitHub's 125,000-character release description limit/u);
    assert.ok(boundedBody.includes("https://github.com/SimulatorLife/AutoDev/commits/v1.0.1"));
});

test("release config writes only the root version and creates a quiet GitHub release", () => {
    assert.deepEqual(pluginOptions("@semantic-release/exec"), { prepareCmd: "pnpm pkg set version=${nextRelease.version}" });
    const pluginNames = releaseConfig.plugins.map(([name]) => name);
    assert.ok(pluginNames.indexOf("@semantic-release/exec") < pluginNames.indexOf("@semantic-release/git"));
    assert.equal(rootPackage.private, true);
    assert.deepEqual(pluginOptions("@semantic-release/git").assets, ["package.json"]);
    assert.equal(pluginOptions("@semantic-release/github").successComment, false);
    assert.equal(pluginOptions("@semantic-release/github").failComment, false);
    assert.equal(pluginOptions("@semantic-release/github").releasedLabels, false);

    const notesOptions = pluginOptions("@semantic-release/release-notes-generator");
    assert.equal(notesOptions.preset, "conventionalcommits");
    const presetConfig = notesOptions.presetConfig as {
        types: Array<{ type: string; section?: string; effect?: string }>;
    };
    const sectionByType = new Map(presetConfig.types.map(({ type, section }) => [type, section]));
    assert.equal(sectionByType.get("feat"), "Features");
    assert.equal(sectionByType.get("fix"), "Fixes");
    assert.equal(sectionByType.get("perf"), "Performance");
    assert.equal(sectionByType.get("chore"), "Other");
    assert.equal(presetConfig.types.find(({ type }) => type === "docs")?.effect, "hidden");
});
