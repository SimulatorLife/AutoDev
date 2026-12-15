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

type ReleaseConfig = {
    tagFormat: string;
    plugins: readonly (readonly [string, Record<string, unknown>])[];
};

const { default: releaseConfig } = (await import(new URL("../../release.config.js", import.meta.url).href)) as {
    default: ReleaseConfig;
};
const semanticReleaseRequire = createRequire(import.meta.resolve("semantic-release"));
const analyzerModuleUrl = pathToFileURL(semanticReleaseRequire.resolve("@semantic-release/commit-analyzer"));
const { analyzeCommits } = await import(analyzerModuleUrl.href);

function pluginOptions(name: string): Record<string, unknown> {
    const plugin = releaseConfig.plugins.find(([pluginName]) => pluginName === name);
    assert.ok(plugin, "release config must include " + name);
    return plugin[1];
}

const analyzerOptions = pluginOptions("@semantic-release/commit-analyzer");

function git(cwd: string, ...gitArguments: readonly string[]): string {
    return execFileSync("git", gitArguments, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
    await writeFile(manifest, JSON.stringify({ name: "autodev-release-test", private: true, version: "1.0.0" }) + "\n");
    git(repository, "add", "package.json");
    git(repository, "commit", "-m", "feat: initial release");
    git(repository, "push", "-u", "origin", "main");

    const { default: semanticRelease } = (await import(import.meta.resolve("semantic-release"))) as {
        default: (options: Record<string, unknown>, config: { cwd: string; stdout: PassThrough; stderr: PassThrough }) => Promise<LocalReleaseResult>;
    };
    const rootRequire = createRequire(new URL("../../release.config.js", import.meta.url));
    const plugins = releaseConfig.plugins
        .filter(([name]) => name !== "@semantic-release/github")
        .map(([name, options]) => [
            name === "@semantic-release/git" || name.startsWith("./") ? rootRequire.resolve(name) : semanticReleaseRequire.resolve(name),
            options
        ]);
    const release = async (): Promise<LocalReleaseResult> => {
        const output = new PassThrough();
        output.resume();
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
                { cwd: repository, stdout: output, stderr: output }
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
        assert.ok(result);
        assert.equal(result.nextRelease.version, expected);
        assert.equal(result.nextRelease.gitTag, "v" + expected);
        const published = JSON.parse(git(remote, "show", "v" + expected + ":package.json")) as { version: string };
        assert.equal(published.version, expected);
        const local = JSON.parse(await readFile(manifest, "utf8")) as { version: string };
        assert.equal(local.version, expected);
        assert.equal(await release(), false, "repeated publication must not create another version");
    };

    await verify("1.0.0");
    commit("docs: clarify installation");
    assert.equal(await release(), false);
    commit("fix: correct runtime");
    await verify("1.0.1");
    commit("feat: extend runtime");
    await verify("1.1.0");
    commit("feat!: replace runtime contract");
    await verify("2.0.0");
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

test("release workflow requires both successful push workflows for the current main SHA", async () => {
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

    const requiredNamesStart = workflow.indexOf("required_workflows=(");
    const requiredNamesEnd = workflow.indexOf(")", requiredNamesStart);
    assert.notEqual(requiredNamesStart, -1, "release gate must list the workflows it checks");
    assert.ok(requiredNamesEnd > requiredNamesStart, "release gate workflow list must be closed");
    const requiredNames = workflow
        .slice(requiredNamesStart, requiredNamesEnd)
        .split("\n")
        .slice(1)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('"'))
        .map((line) => line.slice(1, line.lastIndexOf('"')));

    assert.deepEqual(configuredNames, requiredNames);
    assert.deepEqual(configuredNames, ["Gates", "Console acceptance"]);
    assert.ok(workflow.includes("workflow_run.conclusion == 'success'"));
    assert.ok(workflow.includes("workflow_run.event == 'push'"));
    assert.ok(workflow.includes("workflow_dispatch:"));
    assert.ok(workflow.includes("schedule:"));
    assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
    assert.ok(workflow.includes('HEAD_SHA="$(git rev-parse HEAD)"'));
    assert.ok(workflow.includes('--commit "$HEAD_SHA"'));
    assert.ok(workflow.includes("--branch main"));
    assert.ok(workflow.includes("git rev-parse origin/main"));
    assert.ok(workflow.includes("GITHUB_STEP_SUMMARY"));
});

test("release config writes only the root version and creates a quiet GitHub release", () => {
    assert.deepEqual(pluginOptions("./release-version.js"), {});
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
