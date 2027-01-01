import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { readRuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { parse as parseYaml } from "yaml";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
/**
The server declarations the Codex target block carries.
*/
const codexMcpServers = (document: Record<string, unknown>): Record<string, Record<string, any>> =>
    (document.codexcli as { mcpServers?: Record<string, Record<string, unknown>> } | undefined)?.mcpServers ?? {};
const workflows = path.join(root, ".github", "workflows");
const prompts = path.join(root, ".rulesync", "commands");
const readWorkflow = (name: string): Promise<string> => readFile(path.join(workflows, name), "utf8");
const readPrompt = (name: string): Promise<string> => readFile(path.join(prompts, name), "utf8");

// The canonical workspace catalog has one owner, and a workflow that reads
// the catalog has to name it by its exact repository-relative path. The
// path is written as path.join() segments, so the pattern is the segments.
const workspaceCatalogOwnerPattern = new RegExp(
    ["data", "src", "config", "workspace-catalog.ts"].map((segment) => `['"]${segment.replaceAll(".", String.raw`\.`)}['"]`).join(String.raw`\s*,\s*`)
);

async function configuredWorkspaceIds(): Promise<string[]> {
    const catalog = JSON.parse(await readFile(path.join(root, "config", "workspaces.json"), "utf8")) as {
        schema?: unknown;
        workspaces?: unknown;
    };
    assert.equal(catalog.schema, "autodev-workspaces-v1");
    assert.ok(Array.isArray(catalog.workspaces));
    const workspaces = catalog.workspaces as Array<{
        readonly id?: unknown;
        readonly enabled?: unknown;
    }>;
    assert.ok(
        workspaces.every((workspace) => typeof workspace.id === "string" && typeof workspace.enabled === "boolean"),
        "every canonical workspace must have a stable id and enabled state"
    );
    const ids = workspaces.filter((workspace) => workspace.enabled).map((workspace) => workspace.id as string);
    assert.equal(new Set(ids).size, ids.length, "enabled workspace ids are unique");
    return ids;
}

test("the distribution workspace catalog ships empty and schema-valid", async () => {
    const ids = await configuredWorkspaceIds();
    assert.deepEqual(ids, [], "distribution default config/workspaces.json must contain no hardcoded consumer repos");
});

// Extracts each `run: |` block's body lines, keyed by the indentation of the
// `run:` key itself, so a malformed quote inside one block (which would
// otherwise swallow the rest of the file as an unterminated string) is
// caught by bash's own parser rather than by string matching.
type RunBlock = { startLine: number; body: string };

// Mirrors actions/github-script's own callAsyncFunction: it builds a
// restricted AsyncFunction from named params (github, context, core, exec,
// glob, io, require) and the script body text. There is no __dirname or
// __filename in that scope -- this is the exact execution surface that
// broke require(path.join(__dirname, ...)) in the target-* workflows.
type GithubScriptStubs = {
    github?: Record<string, unknown>;
    context?: Record<string, unknown>;
    core?: Record<string, unknown>;
    exec?: Record<string, unknown>;
    glob?: Record<string, unknown>;
    io?: Record<string, unknown>;
    env?: Record<string, string>;
};

const githubScriptRequire = createRequire(import.meta.url);

async function runGithubScriptBody(body: string, stubs: GithubScriptStubs): Promise<unknown> {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
        ...arguments_: string[]
    ) => (...values: unknown[]) => Promise<unknown>;
    const function_ = new AsyncFunction("github", "context", "core", "exec", "glob", "io", "require", body);
    const previousEnvironment: Record<string, string | undefined> = {};
    const environmentOverrides = stubs.env ?? {};
    for (const [key, value] of Object.entries(environmentOverrides)) {
        previousEnvironment[key] = process.env[key];
        process.env[key] = value;
    }
    try {
        return await function_(
            stubs.github ?? {},
            stubs.context ?? {},
            stubs.core ?? {},
            stubs.exec ?? {},
            stubs.glob ?? {},
            stubs.io ?? {},
            githubScriptRequire
        );
    } finally {
        for (const [key, value] of Object.entries(previousEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

// Extracts indented block bodies after a YAML block scalar.
function collectIndentedBlock(lines: readonly string[], startIndex: number, baseIndent: number): { body: string[]; nextIndex: number } {
    const body: string[] = [];
    let index = startIndex;
    for (; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (line.trim() === "") {
            body.push("");
            continue;
        }
        if ((line.match(/^ */)?.[0].length ?? 0) <= baseIndent) {
            return { body, nextIndex: index };
        }
        body.push(line);
    }
    return { body, nextIndex: index };
}

// Extracts `script: |` bodies the same way extractRunBlocks extracts
// `run: |` bodies: keyed by the indentation of the `script:` key itself.
const extractScriptBlocks = (source: string): RunBlock[] => {
    const lines = source.split("\n");
    const blocks: RunBlock[] = [];
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const scriptMatch = line.match(/^(\s*)script: \|-?\s*$/);
        if (!scriptMatch) continue;
        const scriptIndent = (scriptMatch[1] ?? "").length;
        const block = collectIndentedBlock(lines, index + 1, scriptIndent);
        blocks.push({ startLine: index + 1, body: block.body.join("\n") });
        index = block.nextIndex - 1;
    }
    return blocks;
};

const extractRunBlocks = (source: string): RunBlock[] => {
    const lines = source.split("\n");
    const blocks: RunBlock[] = [];
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const runMatch = line.match(/^(\s*)run: \|-?\s*$/);
        if (!runMatch) continue;
        const runIndent = (runMatch[1] ?? "").length;
        const block = collectIndentedBlock(lines, index + 1, runIndent);
        blocks.push({ startLine: index + 1, body: block.body.join("\n") });
        index = block.nextIndex - 1;
    }
    return blocks;
};

type PromptConfig = {
    prompts: Array<{
        name: string;
        path: string;
        promptRepository?: string;
        sourceWorkflow?: string;
    }>;
};
const config = JSON.parse(await readFile(path.join(workflows, "weights.json"), "utf8")) as PromptConfig;

test("scheduler routes prompt, agent, and target repository without hardcoded owner defaults", async () => {
    const source = await readWorkflow("_scheduler.yml");
    assert.match(source, /cfg\.prompts/);
    assert.match(source, /target_repository: item\.targetRepository/);
    assert.match(source, /prompt_path: item\.promptPath/);
    assert.match(source, /prompt_repository: item\.promptRepository/);
    assert.match(source, /workflow_id: 'run-prompt\.yml'/);
    assert.match(source, /DEFAULT_DISTRIBUTION_REPOSITORY/);
    assert.doesNotMatch(source, /SimulatorLife/);
});

test("generic prompt runner supports AutoDev and target prompt scopes", async () => {
    const source = await readWorkflow("run-prompt.yml");
    const runner = await readWorkflow("_agent-open-pr-and-ping.yml");
    assert.match(source, /prompt_repository/);
    assert.match(runner, /prompt_path must be a repository-relative \.agents\/prompts\/\*\.md path/);
    assert.match(
        runner,
        /\.agents\/prompts\/\*\.md\|\.rulesync\/commands\/\*\.md\)/,
        "the runner accepts the same prompt locations the scheduler may plan"
    );
    assert.match(source, /repository: \$\{\{ inputs\.target_repository \}\}/);
    assert.match(source, /uses: \.\/\.github\/workflows\/_agent-open-pr-and-ping\.yml/);
    assert.match(source, /prompt_repository:/);
    assert.match(source, /target_repository:[\s\S]*?type: string/);
    assert.match(source, /prompt_repository:[\s\S]*?type: string/);
    assert.match(source, /prompt_path:/);
    assert.doesNotMatch(source, /options:/);
    assert.doesNotMatch(runner, /SimulatorLife/);
    assert.match(runner, /config\/workspaces\.json/);
    assert.match(runner, /data\/src\/config\/workspace-catalog\.ts/, "the reusable prompt runner resolves targets from the canonical catalog");
    assert.match(runner, /resolve-target/, "the reusable prompt runner delegates target resolution to the catalog owner");
    assert.match(runner, /resolve-prompt/, "the reusable prompt runner delegates prompt resolution to the catalog owner");
    assert.match(runner, /--base-branch/, "the reusable prompt runner forwards requested base branch to the catalog owner");
});

test("generic prompt catalog contains only repository-agnostic Markdown prompts", async () => {
    for (const prompt of config.prompts) {
        if (prompt.promptRepository !== undefined) {
            assert.match(prompt.promptRepository, /^[^/\s]+\/[^/\s]+$/u, prompt.name);
        }
        assert.match(prompt.path, /^\.rulesync\/commands\/[^/]+\.md$/u, prompt.name);
        const source = await readPrompt(path.basename(prompt.path));
        assert.ok(source.trim().length > 0, prompt.name);
    }
});

test("generic prompt catalog includes the migrated organization-wide inventory", async () => {
    assert.ok(config.prompts.length >= 51);
    for (const prompt of config.prompts) {
        assert.equal(Object.hasOwn(prompt, "promptRepository"), false, prompt.name);
        assert.equal(Object.hasOwn(prompt, "sourceWorkflow"), false, prompt.name);
    }
    const forbiddenTargetAssumptions = /\b(?:GMLoop|GameMaker|pnpm)\b|@gml|\.gml\b/iu;
    for (const prompt of config.prompts) {
        const source = await readPrompt(path.basename(prompt.path));
        assert.doesNotMatch(source, forbiddenTargetAssumptions, prompt.name);
    }
});

test("central provider invocations accept target repository and PR number", async () => {
    for (const name of ["claude-invoke.yml", "gemini-invoke.yml", "qwen-invoke.yml", "minimax-invoke.yml"]) {
        const source = await readWorkflow(name);
        assert.match(source, /workflow_dispatch:/, name);
        assert.match(source, /target_repository:/, name);
        assert.match(source, /pr_number:/, name);
        if (name !== "minimax-invoke.yml") assert.match(source, /github\.event_name == 'workflow_dispatch'/, name);
    }
});

test("agent invocation explicitly grants the nested workflow's required token permissions", async () => {
    const parent = await readWorkflow("agent-invoke.yml");
    const child = await readWorkflow("agent-02-resolve-merge-conflicts.yml");
    const permissions = (source: string) => {
        const lines = source.split("\n");
        const start = lines.indexOf("permissions:");
        assert.notEqual(start, -1);
        const entries: string[] = [];
        const body = lines.slice(start + 1);
        for (const line of body) {
            if (!/^ {2}\S/u.test(line)) break;
            entries.push(line.trim());
        }
        assert.ok(entries.length > 0);
        return entries.sort(compareStrings);
    };
    assert.match(parent, /uses: \.\/\.github\/workflows\/agent-02-resolve-merge-conflicts\.yml/u);
    assert.deepEqual(permissions(parent), permissions(child));
    for (const provider of ["claude", "gemini", "minimax", "qwen"]) {
        assert.deepEqual(permissions(await readWorkflow(`${provider}-invoke.yml`)), permissions(parent), provider);
    }
});

test("low-trust workflow cache ceilings are read-only", async () => {
    for (const name of ["claude-invoke.yml", "gemini-invoke.yml", "qwen-invoke.yml"]) {
        const source = await readWorkflow(name);
        assert.match(source, /^ {4}cache-mode: read\r?\n {4}uses: \.\/\.github\/workflows\/agent-invoke\.yml$/mu, name);
    }

    for (const name of ["agent-invoke.yml", "target-validation.yml"]) {
        const source = await readWorkflow(name);
        const pnpmSetupSteps = source.split(/(?=^ {6}- name:)/mu).filter((step) => /^ {8}uses: pnpm\/action-setup@/mu.test(step));
        assert.ok(pnpmSetupSteps.length > 0, name);
        for (const step of pnpmSetupSteps) {
            assert.match(step, /^ {10}cache: false$/mu, name);
        }
    }
});

test("target-aware reusable workflows use the PAT checkout", async () => {
    const openPr = await readWorkflow("_agent-open-pr-and-ping.yml");
    const invoke = await readWorkflow("agent-invoke.yml");
    assert.match(openPr, /repository: \$\{\{ inputs\.target_repository \}\}/);
    assert.match(openPr, /GH_USER_TOKEN does not have push permission/);
    assert.match(invoke, /repository: \$\{\{ inputs\.target_repository \}\}/);
    assert.match(invoke, /REPOSITORY: \$\{\{ inputs\.target_repository \}\}/);
    assert.match(invoke, /gh api --paginate --slurp.*repos\/\$\{REPOSITORY\}\/issues\/\$\{PR_NUMBER\}\/comments/);
    assert.match(invoke, /No \$\{mention\} task comment was found/);
    assert.match(invoke, /Detect target repository toolchain/);
    assert.match(invoke, /Read AutoDev package manager version/);
    assert.match(invoke, /Setup pnpm for provider tooling/);
    assert.ok(invoke.includes("node-version-file: ../../_temp/autodev.node-version"));
    assert.doesNotMatch(invoke, /Target JavaScript projects must declare packageManager pnpm@<version>/);
    assert.doesNotMatch(invoke, /RacingGame|\.gml/i);
    assert.match(await readWorkflow("target-validation.yml"), /node-version-file: \.\.\/\.\.\/_temp\/autodev\.node-version/);
});

test("AutoDev CI ships reusable validation profiles separate from consumer targets", async () => {
    type ValidationProfile = {
        packageManager: string;
        pnpmVersion?: string;
        install?: string;
        commands: Array<{ name: string; run: string }>;
    };
    type ValidationProfilesDocument = {
        profiles: Record<string, ValidationProfile>;
        repositories: Record<string, ValidationProfile>;
    };
    const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    assert.match(packageJson.packageManager, /^pnpm@\d+\.\d+\.\d+$/u);
    const lockfile = await readFile(path.join(root, "pnpm-lock.yaml"), "utf8");
    const documents = lockfile.split(/^---\n/mu).filter(Boolean);
    assert.ok(documents.length > 0);
    for (const document of documents) assert.match(document, /^lockfileVersion: /u);
    const document = JSON.parse(await readFile(path.join(root, ".github", "ci", "validation-profiles.json"), "utf8")) as ValidationProfilesDocument;
    assert.deepEqual(document.repositories, {});
    assert.ok(document.profiles["pnpm-monorepo"]);
    assert.ok(document.profiles["pnpm-node"]);
    assert.ok(document.profiles["npm-node"]);
    assert.ok(document.profiles["python-uv"]);
    assert.ok(document.profiles["rust-cargo"]);
    assert.ok(document.profiles.go);
    assert.ok(document.profiles.none);
    for (const [key, item] of Object.entries(document.profiles)) {
        assert.equal(item.pnpmVersion, undefined, `pnpmVersion present in profile ${key}`);
    }
    const copilotSetup = await readWorkflow("copilot-setup-steps.yml");
    assert.match(copilotSetup, /uses: pnpm\/action-setup@v6/);
    assert.match(copilotSetup, /cache: pnpm/);
    assert.match(copilotSetup, /pnpm install --frozen-lockfile/);
    assert.doesNotMatch(copilotSetup, /pnpm test/);
    assert.doesNotMatch(copilotSetup, /pnpm run lint:ci/);
    assert.doesNotMatch(copilotSetup, /test:python/);
    assert.doesNotMatch(copilotSetup, /\bnpm\s+/u);
    assert.match(copilotSetup, /node-version-file: \.node-version/);
    assert.match(copilotSetup, /- "\.github\/workflows\/copilot-setup-steps\.yml"/);
    assert.doesNotMatch(copilotSetup, /- "\.github\/\*\*"/);
    assert.doesNotMatch(copilotSetup, /- "tests\/\*\*"/);
    assert.doesNotMatch(copilotSetup, /- "scripts\/\*\*"/);

    const gates = await readWorkflow("gates.yml");
    assert.match(gates, /uses: pnpm\/action-setup@v6/);
    assert.match(gates, /cache: pnpm/);
    assert.match(gates, /pnpm install --frozen-lockfile/);
    assert.match(gates, /pnpm test/);
    assert.doesNotMatch(gates, /test:python/);
    assert.doesNotMatch(gates, /\bnpm\s+/u);
    assert.match(gates, /node-version-file: \.node-version/);
});

test("Console acceptance path filtering handles large diffs and fails open on Git errors", async () => {
    const block = extractRunBlocks(await readWorkflow("gates.yml")).find(({ body }) => body.includes("PR_BASE_SHA"));
    assert.ok(block);
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-console-filter-"));
    try {
        const output = path.join(directory, "output");
        const mockGit = String.raw`git() {
    case "$1" in
        cat-file) return 0 ;;
        diff)
            case "$DIFF_MODE" in
                large)
                    printf '%s\n' 'console/changed.ts'
                    for ((i = 0; i < 10000; i++)); do printf 'docs/file-%d.md\n' "$i"; done
                    ;;
                unrelated) printf '%s\n' 'docs/README.md' ;;
                failed) return 128 ;;
            esac
            ;;
        *) return 1 ;;
    esac
}
`;
        for (const [mode, expected] of [
            ["large", "true"],
            ["unrelated", "false"],
            ["failed", "true"]
        ]) {
            await writeFile(output, "");
            const result: SpawnSyncReturns<string> = spawnSync("bash", ["-s"], {
                input: mockGit + block.body,
                encoding: "utf8",
                env: {
                    ...process.env,
                    EVENT_NAME: "pull_request",
                    PR_BASE_SHA: "base",
                    PR_HEAD_SHA: "head",
                    DIFF_MODE: mode,
                    GITHUB_OUTPUT: output
                }
            });
            assert.equal(result.status, 0, result.stderr);
            assert.equal((await readFile(output, "utf8")).trim(), `console=${expected}`, mode);
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("agent invocation accepts a long valid comment without a pipefail race", async () => {
    const block = extractRunBlocks(await readWorkflow("agent-invoke.yml")).find(({ body }) => body.includes("normalized_comment="));
    assert.ok(block);
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-agent-comment-"));
    try {
        const output = path.join(directory, "output");
        const setup = String.raw`gh() { printf '%s\n' '{}'; }
jq() {
    case "$2" in
        '.headRefName // empty') printf '%s\n' 'test-branch' ;;
        '.headRefOid // empty') printf '%s\n' 'test-sha' ;;
        '.title // empty') printf '%s\n' 'Test title' ;;
        *) return 1 ;;
    esac
}
RAW_COMMENT="$(
    printf '%s\n' '@claude task'
    for ((i = 0; i < 10000; i++)); do printf 'context line %d\n' "$i"; done
)"
`;
        const result = spawnSync("bash", ["-s"], {
            input: setup + block.body,
            encoding: "utf8",
            env: { ...process.env, AGENT_NAME: "claude", PR_NUMBER: "1", REPOSITORY: "example/repo", GITHUB_OUTPUT: output }
        });
        assert.equal(result.status, 0, result.stderr);
        const context = await readFile(output, "utf8");
        assert.match(context, /additional_context<<EOF\ntask\ncontext line 0\n/u);
        assert.match(context, /context line 9999\nEOF\n/u);
        assert.match(context, /head_sha=test-sha/u);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("Gates provisions host test dependencies even when an independent check fails", async () => {
    const workflow = await readWorkflow("gates.yml");
    for (const id of ["setup-uv", "install-chromium"]) {
        assert.ok(workflow.includes("id: " + id + "\n              if: ${{ !cancelled() && steps.install.outcome == 'success' }}"));
        assert.ok(workflow.includes("steps." + id + ".outcome == 'success'"));
    }
});

interface WorkflowTestStep {
    readonly label: string;
    readonly command: string;
    readonly files: readonly string[];
}

/**
Every workflow step that names test files, with each file resolved from the
directory the step runs in.
*/
async function workflowTestSteps(): Promise<readonly WorkflowTestStep[]> {
    const names = (await readdir(workflows)).filter((name) => name.endsWith(".yml"));
    const documents = await Promise.all(names.map(async (name) => ({ name, jobs: parseYaml(await readWorkflow(name)).jobs ?? {} })));
    return documents.flatMap(({ name, jobs }) =>
        Object.entries<{ readonly steps?: readonly Record<string, string>[] }>(jobs).flatMap(([job, { steps = [] }]) =>
            steps.flatMap((step) => {
                const command = step.run ?? "";
                const files = command.match(/(?<=^|\s)[\w./-]+\.test\.ts(?=\s|$)/gu) ?? [];
                if (files.length === 0) return [];
                const directory = path.join(root, step["working-directory"] ?? ".");
                return { label: `${name} ${job}: ${step.name}`, command, files: files.map((file) => path.join(directory, file)) };
            })
        )
    );
}

// Node skips a missing file named beside others, and a name filter that matches
// nothing passes, so a removed or renamed test would leave CI without an error.
test("every workflow step runs test files and test names that exist", async () => {
    const steps = await workflowTestSteps();
    assert.ok(steps.length > 0);
    const missing = steps.flatMap(({ label, files }) =>
        files.filter((file) => !existsSync(file)).map((file) => `${label}: ${path.relative(root, file)}`)
    );
    assert.deepEqual(missing, []);

    const unmatched = await Promise.all(
        steps.map(async ({ label, command, files }) => {
            const filter = /--test-name-pattern[\s=]"(?<name>[^"]+)"/u.exec(command)?.groups?.name;
            if (filter === undefined) return [];
            const sources = await Promise.all(files.map((file) => readFile(file, "utf8")));
            return sources.some((source) => source.includes(`"${filter}`)) ? [] : [`${label}: ${filter}`];
        })
    );
    assert.deepEqual(unmatched.flat(), []);
});

test("AutoDev CI makes workspace-owned workflow and shell validation mandatory", async () => {
    const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    const commands = parseJsoncObject(await readFile(path.join(root, "autodev.jsonc"), "utf8")) as {
        commands: { scripts: Record<string, { executionClass: string }> };
    };
    for (const dependency of ["@kjanat/actionlint", "@kjanat/rshellcheck"]) {
        assert.match(packageJson.devDependencies[dependency], /^\d+\.\d+\.\d+$/u);
    }

    const workflow = await readWorkflow("gates.yml");
    for (const job of ["workflows-and-scripts", "operations-latest-node"]) {
        const start = workflow.indexOf(`    ${job}:\n`);
        assert.notEqual(start, -1, job);
        const jobEnd = /^ {4}[\w-]+:/mu.exec(workflow.slice(start + 5));
        const section = workflow.slice(start, jobEnd ? start + 5 + jobEnd.index : undefined);
        const install = section.indexOf("pnpm install --frozen-lockfile");
        assert.notEqual(install, -1, job);
        for (const script of ["validate:actionlint", "validate:shell"]) {
            assert.ok(packageJson.scripts[script], script);
            assert.equal(commands.commands.scripts[script]?.executionClass, "validation");
            assert.ok(section.indexOf(`pnpm run ${script}`) > install, `${job}: ${script}`);
        }
        assert.match(section, /pnpm_config_offline: "true"/u);
        if (job === "operations-latest-node") {
            assert.ok(section.indexOf("node --test tests/static-validation.test.ts") > install);
        }
    }

    const actionlintConfig = await readFile(path.join(root, ".github", "actionlint.yaml"), "utf8");
    assert.match(actionlintConfig, /paths:/);
    assert.match(actionlintConfig, /SC2016/);
    assert.match(actionlintConfig, /SC2129/);
});

test("central target PR janitor owns empty stale PR cleanup", async () => {
    const source = await readWorkflow("target-pr-janitor.yml");
    assert.match(source, /workflow_dispatch:/);
    assert.match(source, /stale_hours:[\s\S]*default: 1\.25[\s\S]*type: number/);
    assert.ok(source.includes("STALE_HOURS: ${{ inputs.stale_hours }}"));
    assert.match(source, /rawStaleHours/);
    assert.ok(source.includes("Number(rawStaleHours || '1.25')"));
    assert.match(source, /config\/workspaces\.json/);
    assert.match(source, workspaceCatalogOwnerPattern);
    assert.match(source, /loadWorkspaceCatalog/);
    assert.match(source, /listEnabled/);
    assert.match(source, /resolveTarget/);
    assert.match(source, /pulls\.list/);
    assert.match(source, /changed_files/);
    assert.match(source, /pulls\.update/);
    assert.match(source, /git\.deleteRef/);
    assert.match(source, /secrets\.GH_USER_TOKEN/);
    assert.match(source, /autodev-target-pr-janitor/);
});

test("target auto-merge requires completed target check evidence", async () => {
    const source = await readWorkflow("target-automerge.yml");
    assert.match(source, /target_repository:/);
    assert.match(source, /pr_number:/);
    assert.match(source, /checks\.listForRef/);
    assert.match(source, /listCommitStatusesForRef/);
    assert.match(source, /hasEvidence/);
    assert.match(source, /pulls\.merge/);
    assert.match(source, /error\.status === 405/);
    assert.match(source, /Pull Request has merge conflicts|conflict/i);
    assert.match(source, /createWorkflowDispatch/);
    assert.match(source, /agent-02-resolve-merge-conflicts\.yml/);
    assert.ok(source.includes("sha:${sha}"));
    const resolver = await readWorkflow("agent-02-resolve-merge-conflicts.yml");
    assert.match(resolver, /markerForSha/);
    assert.match(resolver, /sha:\$\{process\.env\.HEAD_SHA\}/);
    assert.doesNotMatch(resolver, /ALLOW_REPEAT|allow_repeat/);
    assert.match(source, /GH_USER_TOKEN/);
});

test("MiniMax invocation configures headless OpenAI-compatible authentication", async () => {
    const source = await readWorkflow("minimax-invoke.yml");
    const runner = await readFile(path.join(root, "scripts", "run-ci-provider.sh"), "utf8");
    assert.match(source, /agent: mini-max/);
    assert.match(runner, /mini-max\)/);
    assert.match(runner, /--auth-type openai/);
    assert.match(runner, /--openai-api-key/);
    assert.match(runner, /--openai-base-url/);
    assert.doesNotMatch(runner, /\bnpx\b/);
});

test("local provider tooling resolves the playwright MCP from a pinned Runtime dependency", async () => {
    // `.rulesync/mcp.jsonc` is the only place the Playwright launch is declared;
    // role TOMLs carry only per-role settings and are rendered with it.
    const mcpSource = parseJsoncObject(await readFile(path.join(root, ".rulesync", "mcp.jsonc"), "utf8"), "mcp.jsonc");
    const playwright = codexMcpServers(mcpSource).playwright!;
    assert.equal(playwright.command, "bash");
    assert.match(playwright.args.at(-1), /run-autodev-mcp\.sh" playwright$/);
    const configs = [path.join(root, ".rulesync", "mcp.jsonc")];
    for (const configFile of configs) {
        const source = await readFile(configFile, "utf8");
        assert.match(source, /run-autodev-mcp\.sh\\" playwright/);
        // Assert against configuration, not prose: a comment may name the forbidden
        // runners in order to warn about them.
        const settings = source
            .split("\n")
            .filter((line) => !line.trimStart().startsWith("#"))
            .join("\n");
        // No dlx @latest: it re-resolves on every cold start (network + startup latency),
        // grows the pnpm dlx cache, and drifts the version across hosts/agents.
        assert.doesNotMatch(settings, /\bdlx\b/);
        assert.doesNotMatch(settings, /@playwright\/mcp@latest/);
        assert.doesNotMatch(settings, /\bnpx\b/);
    }

    // The Runtime launches it, so the Runtime's own (protected, deployed)
    // dependency tree pins it.
    const manifest = JSON.parse(await readFile(path.join(root, "runtime", "package.json"), "utf8"));
    assert.equal(manifest.dependencies["@playwright/mcp"], "0.0.88");

    for (const role of ["browser-tester", "smart"])
        assert.equal(readRuleSyncSubagent(path.join(root, SUBAGENTS_SOURCE), role).mcp.playwright?.approval, "approve", role);
});

test("the user-level MCP servers are self-sufficient, so no repository needs to redeclare them", async () => {
    const source = parseJsoncObject(await readFile(path.join(root, ".rulesync", "mcp.jsonc"), "utf8"), "mcp.jsonc");
    const mcpServers = codexMcpServers(source);
    // Each server must carry every setting a project would otherwise re-add
    // locally. A project-local block shadows the user-level one by name, which is
    // how an unpinned `dlx @latest` override silently replaced the pinned
    // devDependency in a target repository.
    for (const server of ["lsp", "playwright"]) {
        const settings = mcpServers[server]!;
        assert.equal(settings.command, "bash", server);
        assert.match(settings.args.at(-1), /run-autodev-mcp\.sh"/, server);
        assert.equal(settings.default_tools_approval_mode, "approve", server);
        assert.equal(Boolean(settings.disabled), server === "playwright", server);
    }
});

test("root website research uses native search while Playwright stays role-scoped", async () => {
    const permissionsRaw = await readFile(path.join(root, ".rulesync", "permissions.jsonc"), "utf8");
    const permissions = JSON.parse(
        permissionsRaw
            .split("\n")
            .filter((line) => !line.trimStart().startsWith("//"))
            .join("\n")
    ) as { codexcli?: { tools?: { web_search?: boolean } } };
    assert.equal(permissions.codexcli?.tools?.web_search, false);
    const mcp = parseJsoncObject(await readFile(path.join(root, ".rulesync", "mcp.jsonc"), "utf8"), "mcp.jsonc");
    assert.equal(Boolean(codexMcpServers(mcp).playwright?.disabled), true);
    assert.equal(Boolean(codexMcpServers(mcp).exa?.disabled), true);
    for (const role of ["docs-researcher", "smart", "orchestrator"]) {
        const declaration = readRuleSyncSubagent(path.join(root, SUBAGENTS_SOURCE), role);
        assert.equal(declaration.mcp.exa !== undefined, role !== "orchestrator", role);
        assert.equal(declaration.webResearch, undefined, role);
    }
});

test("Antigravity workspace customizations expose the code skills", async () => {
    const skills = JSON.parse(await readFile(path.join(root, ".agents", "skills.json"), "utf8"));
    assert.deepEqual(skills, {
        entries: [{ path: ".rulesync/skills", include_only: ["ccc", "lsp-mcp-server"] }]
    });
});

test("ACP provider profiles declare truthful isolation surfaces so RuleSync and role MCPs own execution", async () => {
    const profiles = await readFile(path.join(root, "runtime", "src", "acp", "provider-profiles.ts"), "utf8");
    assert.match(profiles, /isolation:\s*\{/);
    assert.match(profiles, /nativeTools:\s*"(?:enforced|runtime_permission_guard)"/);
    assert.match(profiles, /systemPromptInjection:\s*"(?:session_meta|launch_argument|initial_turn)"/);
    assert.match(profiles, /acpMcpServers/);
    assert.match(profiles, /compactionManagedByProvider:\s*true/);
    assert.match(profiles, /"mcode"/);
    const installer = await readFile(path.join(root, "scripts", "install.sh"), "utf8");
    const settings = await readFile(path.join(root, "runtime", "src", "platform", "antigravity-settings.ts"), "utf8");
    assert.match(settings, /runRulesyncGenerate/);
    const rulesyncPermissions = await readFile(path.join(root, ".rulesync", "permissions.jsonc"), "utf8");
    assert.match(rulesyncPermissions, /"webfetch"/);
    const materializer = await readFile(path.join(root, "runtime", "src", "platform", "install-materializer.ts"), "utf8");
    assert.match(materializer, /src\/platform\/antigravity-settings|updateAntigravityPermissions/);
    // Rulesync writes the user-level MCP server lists from .rulesync/mcp.jsonc.
    assert.doesNotMatch(installer, /\b(agy|copilot|claude) mcp (add|remove)\b/);
});

test("provider CLI versions are pinned in one AutoDev manifest", async () => {
    type ProviderManifest = {
        schemaVersion: number;
        tools: Record<string, { package: string }>;
    };
    const manifest = JSON.parse(await readFile(path.join(root, ".github", "ci", "provider-tools.json"), "utf8")) as ProviderManifest;
    assert.equal(manifest.schemaVersion, 1);
    for (const packageSpec of Object.values(manifest.tools)) {
        assert.match(packageSpec.package, /@[^@\s]+@[0-9]+\.[0-9]+\.[0-9]+$/);
    }
    const invoke = await readWorkflow("agent-invoke.yml");
    assert.match(invoke, /run-ci-provider\.sh/);
    assert.match(invoke, /AUTODEV_\$\{key\}_PACKAGE/);
    const runner = await readFile(path.join(root, "scripts", "run-ci-provider.sh"), "utf8");
    assert.match(runner, /require_pinned_package/);
    for (const name of ["claude-invoke.yml", "gemini-invoke.yml", "minimax-invoke.yml", "qwen-invoke.yml"]) {
        const source = await readWorkflow(name);
        assert.doesNotMatch(source, /agent_command:/, name);
        assert.doesNotMatch(source, /pnpm[ \t]+--silent[ \t]+dlx[ \t]+\S*@latest/, name);
    }
});

test("private target validation clones through AutoDev and reports target status", async () => {
    const source = await readWorkflow("target-validation.yml");
    assert.match(source, /Checkout private target through AutoDev PAT/);
    assert.match(source, /Detect target package manager version/);
    assert.match(source, /if: \$\{\{ steps\.profile\.outputs\.package_manager == 'pnpm' \}\}/);
    assert.match(source, /packageManager as pnpm@<version>/);
    assert.match(source, /version: \$\{\{ steps\.toolchain\.outputs\.pnpm_version \}\}/);
    assert.match(source, /repository: \$\{\{ inputs\.target_repository \}\}/);
    assert.match(source, /token: \$\{\{ secrets\.GH_USER_TOKEN \}\}/);
    assert.match(source, /autodev\/validation/);
    assert.match(source, /run_browser/);
});

test("private target auto-merge trusts only AutoDev validation status", async () => {
    const source = await readWorkflow("target-automerge.yml");
    assert.match(source, /autodev\/validation/);
    assert.match(source, /autoDevValidation/);
    assert.match(source, /autoDevValidation\.state === 'success'/);
});

test("manual repository selectors accept target_repository as string without duplicating repository choices", async () => {
    for (const name of [
        "run-prompt.yml",
        "agent-01-custom-prompt.yml",
        "target-validation.yml",
        "target-automerge.yml",
        "target-pr-janitor.yml",
        "minimax-invoke.yml",
        "claude-invoke.yml",
        "gemini-invoke.yml",
        "qwen-invoke.yml"
    ]) {
        const source = await readWorkflow(name);
        if (!source.includes("target_repository:")) continue;
        assert.match(source, /target_repository:[\s\S]*?type: string/, name);
        assert.doesNotMatch(source, /options:\n\s+- SimulatorLife/, name);
    }
});

test("every workflow that reads the workspace catalog delegates to the one owner", async () => {
    const ownerPath = "data/src/config/workspace-catalog.ts";
    const catalogPath = "config/workspaces.json";
    const escapeForRegExp = (segment: string): string => segment.replaceAll(".", String.raw`\.`);
    const ownerSegments = ownerPath
        .split("/")
        .map(escapeForRegExp)
        .map((segment) => `['"]${segment}['"]`);
    // The github-script bodies cannot require() a TypeScript file, so they
    // import it by absolute file URL built from the workspace root.
    const ownerImportPattern = new RegExp(
        String.raw`import\(\s*pathToFileURL\(\s*path\.join\(\s*` +
            String.raw`process\.env\.GITHUB_WORKSPACE\s*,\s*` +
            ownerSegments.join(String.raw`\s*,\s*`) +
            String.raw`\s*\)\s*\)\.href\s*\)`
    );
    const rootWorkflows = [
        "target-pr-janitor.yml",
        "target-automerge.yml",
        "target-validation.yml",
        "_scheduler.yml",
        "metrics-dashboard.yml"
    ] as const;
    const autodevWorkflows = ["_agent-open-pr-and-ping.yml", "agent-invoke.yml", "agent-02-resolve-merge-conflicts.yml"] as const;

    for (const name of rootWorkflows) {
        const source = await readWorkflow(name);
        assert.match(source, ownerImportPattern, `${name} loads the catalog owner via its exact repository-relative import path`);
        assert.match(source, new RegExp(catalogPath.replaceAll(".", String.raw`\.`)), `${name} references the canonical catalog path`);
        assert.doesNotMatch(source, /autodev-workspaces-v1/, `${name} must not duplicate the catalog schema literal`);
        assert.doesNotMatch(source, /\[\^\S[^\s/]*\/\S+\]/, `${name} must not duplicate the identity regex`);
        assert.doesNotMatch(source, /catalog\.schema !==/, `${name}`);
        assert.doesNotMatch(source, /workspaceCatalog/, `${name} must not carry its own copy of the catalog`);
    }

    for (const name of autodevWorkflows) {
        const source = await readWorkflow(name);
        assert.match(source, /node \.autodev\/data\/src\/config\/workspace-catalog\.ts/, `${name} invokes the catalog owner`);
        assert.doesNotMatch(source, /autodev-workspaces-v1/, `${name} must not duplicate the catalog schema literal`);
        assert.doesNotMatch(source, /\.workspaces\[\] \| select\(\.id ==/, `${name} must not inline the workspace lookup jq query`);
    }
});

test("the catalog has exactly one owner, and it is TypeScript", async () => {
    const legacyOwner = path.join(root, ".github", "scripts", "workspace-catalog.cjs");
    assert.equal(existsSync(legacyOwner), false, "the legacy catalog script must be gone, not shadowed by a second owner");
    const owner = path.join(root, "data", "src", "config", "workspace-catalog.ts");
    assert.equal(existsSync(owner), true);
    const workflowFiles = await readdir(path.join(root, ".github", "workflows"));
    for (const name of workflowFiles) {
        if (!name.endsWith(".yml")) continue;
        const source = await readWorkflow(name);
        assert.doesNotMatch(source, /workspace-catalog\.cjs/, `${name} must not call the retired catalog script`);
    }
});

test("the metrics dashboard loads its modules from the workspace, and measures registered GitHub repos across owners", async () => {
    const source = await readWorkflow("metrics-dashboard.yml");
    const dashboardBlock = extractScriptBlocks(source).find((block) => block.body.includes("collectMetrics"));
    assert.ok(dashboardBlock, "expected to find the dashboard script block");
    const workingDirectory = await mkdtemp(path.join(tmpdir(), "autodev-metrics-dashboard-"));
    const previousCwd = process.cwd();
    try {
        await mkdir(path.join(workingDirectory, "config"), { recursive: true });
        await cp(path.join(root, "runtime"), path.join(workingDirectory, "runtime"), { recursive: true });
        await cp(path.join(root, "data"), path.join(workingDirectory, "data"), { recursive: true });
        await cp(path.join(root, "core"), path.join(workingDirectory, "core"), { recursive: true });
        await symlink(path.join(root, "node_modules"), path.join(workingDirectory, "node_modules"));
        await writeFile(
            path.join(workingDirectory, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    { id: "alice/web-app", baseBranch: "main", enabled: true, agentRoles: null },
                    { id: "acme-org/api-service", baseBranch: "master", enabled: true, agentRoles: null },
                    { id: "local/scratch-notes", baseBranch: "main", enabled: true, agentRoles: null, kind: "local", visibility: "local" }
                ]
            }),
            "utf8"
        );
        process.chdir(workingDirectory);
        const created: number[] = [];
        await runGithubScriptBody(dashboardBlock!.body, {
            env: {
                GITHUB_WORKSPACE: workingDirectory,
                LOOKBACK_DAYS: "90"
            },
            core: {
                info: () => {},
                summary: {
                    addRaw: () => ({
                        write: () => {}
                    })
                }
            },
            context: { repo: { owner: "acme-org", repo: "autodev-ops" } },
            github: {
                paginate: async () => [],
                rest: {
                    pulls: { list: async () => ({ data: [] }) },
                    actions: { listWorkflowRuns: async () => ({ data: [] }) },
                    issues: {
                        listForRepo: async () => [],
                        create: async () => {
                            created.push(1);
                            return { data: { number: 1 } };
                        }
                    }
                }
            }
        });
        assert.equal(created.length, 1, "the dashboard must publish its issue");
        const snapshot = JSON.parse(await readFile(path.join(workingDirectory, "metrics-snapshot.json"), "utf8")) as { repositories?: string[] };
        assert.deepEqual(
            snapshot.repositories,
            ["alice/web-app", "acme-org/api-service"],
            "the dashboard measures GitHub workspaces and skips local-only workspaces"
        );
    } finally {
        process.chdir(previousCwd);
        await rm(workingDirectory, { recursive: true, force: true });
    }
});

test("the scheduler plans against the catalog the owner reads across unrelated GitHub owners", async () => {
    const source = await readWorkflow("_scheduler.yml");
    const planBlock = extractScriptBlocks(source).find((block) => block.body.includes("workflow_id: 'run-prompt.yml'"));
    assert.ok(planBlock, "expected to find the scheduler's plan script block");
    const config_ = JSON.parse(await readFile(path.join(root, ".github", "workflows", "weights.json"), "utf8")) as Record<string, unknown>;
    const workspaceConfig = JSON.stringify({
        schema: "autodev-workspaces-v1",
        workspaces: [
            { id: "alice/app", baseBranch: "main", enabled: true, agentRoles: null },
            { id: "acme-org/app", baseBranch: "develop", enabled: true, agentRoles: null },
            { id: "local/notes", baseBranch: "main", enabled: true, agentRoles: null, kind: "local", visibility: "local" }
        ],
        scheduledRepositories: [
            { workspaceId: "alice/app", weight: 1 },
            { workspaceId: "acme-org/app", weight: 1 }
        ]
    });
    const consumerWorkspace = await mkdtemp(path.join(tmpdir(), "autodev-scheduler-consumer-"));
    const previousCwd = process.cwd();
    try {
        await cp(path.join(root, "data"), path.join(consumerWorkspace, "data"), { recursive: true });
        const consumerConfig = {
            ...config_,
            jobs: [
                {
                    id: "scheduler:plan-and-dispatch",
                    workflowId: "_scheduler.yml",
                    jobId: "plan-and-dispatch",
                    name: "Weighted Prompt Planner",
                    enabled: true
                }
            ]
        };
        process.chdir(consumerWorkspace);
        const plan = (await runGithubScriptBody(planBlock!.body, {
            env: {
                GITHUB_WORKSPACE: consumerWorkspace,
                AUTODEV_WORKSPACES_JSON: workspaceConfig,
                CFG_JSON: JSON.stringify(consumerConfig),
                GITHUB_RUN_NUMBER: "1",
                DEFAULT_DISTRIBUTION_REPOSITORY: "upstream/AutoDev"
            },
            core: {
                info: () => {},
                warning: (message: string) => {
                    throw new Error(message);
                }
            }
        })) as {
            target_repository?: string;
            base_branch?: string;
            prompt_repository?: string;
            agent_name?: string;
        } | null;
        assert.ok(plan, "the scheduler must plan a dispatch on run #1");
        assert.ok(plan.target_repository === "alice/app" || plan.target_repository === "acme-org/app");
        assert.equal(plan.prompt_repository, "upstream/AutoDev");
        assert.ok(plan.agent_name);

        const disabledPlan = await runGithubScriptBody(planBlock!.body, {
            env: {
                GITHUB_WORKSPACE: consumerWorkspace,
                AUTODEV_WORKSPACES_JSON: workspaceConfig,
                CFG_JSON: JSON.stringify({
                    ...consumerConfig,
                    jobs: [
                        {
                            id: "scheduler:plan-and-dispatch",
                            workflowId: "_scheduler.yml",
                            jobId: "plan-and-dispatch",
                            name: "Weighted Prompt Planner",
                            enabled: false
                        }
                    ]
                }),
                GITHUB_RUN_NUMBER: "1",
                DEFAULT_DISTRIBUTION_REPOSITORY: "upstream/AutoDev"
            },
            core: {
                info: () => {},
                warning: (message: string) => {
                    throw new Error(message);
                }
            }
        });
        assert.equal(disabledPlan, null, "disabling scheduler:plan-and-dispatch in weights.json prevents dispatch planning");
    } finally {
        process.chdir(previousCwd);
        await rm(consumerWorkspace, { recursive: true, force: true });
    }
});

test("validation profile selection is derived from target_repository", async () => {
    const source = await readWorkflow("target-validation.yml");
    assert.doesNotMatch(source, /validation_profile:/);
    assert.match(source, /validation-profiles\.json/);
    assert.match(source, /--arg repo/);
    assert.ok(source.includes("jq -c '.optionalCommands // [] | .[]'"), "optional profile commands must be iterated individually");
});

test("agent invocation interface omits unused compatibility inputs", async () => {
    const source = await readWorkflow("agent-invoke.yml");
    assert.doesNotMatch(source, /\n {6}target_sha:/);
    assert.doesNotMatch(source, /\n {6}working_branch:/);
});

test("CI runner excludes retired MiniMax Codex boundary adapter and profile", async () => {
    const runner = await readFile(path.join(root, "scripts", "run-ci-provider.sh"), "utf8");
    assert.doesNotMatch(runner, /mini-max-codex\)/);
    assert.doesNotMatch(runner, /runtime\/src\/providers\/minimax\.ts/);
    assert.doesNotMatch(runner, /config\/profiles\/minimax\.config\.toml/);
});

test("CI never stores a GitHub credential in a git remote URL", async () => {
    for (const name of ["agent-invoke.yml", "_agent-open-pr-and-ping.yml", "target-validation.yml"]) {
        const source = await readWorkflow(name);
        assert.doesNotMatch(source, /x-access-token:\$\{/, name);
        assert.doesNotMatch(source, /https:\/\/[^\s"'/@:]+:[^\s"'/@]+@github\.com/, name);
    }
    const invoke = await readWorkflow("agent-invoke.yml");
    assert.doesNotMatch(invoke, /redact_git_remote_credentials/);
    assert.match(invoke, /git remote set-url origin "https:\/\/github\.com\/\$\{\{ inputs\.target_repository \}\}\.git"/);
    assert.match(invoke, /git config --local --unset-all credential\.https:\/\/github\.com\.helper \|\| true/);
});

test("the CI git credential helper answers from the environment without persisting the token", async () => {
    const invoke = await readWorkflow("agent-invoke.yml");
    assert.match(invoke, /git config --local --add credential\.https:\/\/github\.com\.helper ''\n/, "the helper list must be reset first");
    const helperMatch = invoke.match(/--add credential\.https:\/\/github\.com\.helper '(![^']+)'/);
    assert.ok(helperMatch);
    const helper = helperMatch[1] ?? "";
    const repository = await mkdtemp(path.join(tmpdir(), "autodev-credential-helper-"));
    // Isolated from this machine's global/system git config and credential
    // helpers (for example the macOS keychain), so only the workflow's helper can
    // answer and no real credential is ever read.
    const isolated = {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GH_TOKEN: ""
    };
    try {
        const git = (arguments_: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) =>
            spawnSync("git", arguments_, {
                cwd: repository,
                encoding: "utf8",
                env: isolated,
                ...options
            });
        assert.equal(git(["init", "-q"]).status, 0);
        assert.equal(git(["remote", "add", "origin", "https://github.com/SimulatorLife/AutoDev.git"]).status, 0);
        assert.equal(git(["config", "--local", "--add", "credential.https://github.com.helper", ""]).status, 0);
        assert.equal(git(["config", "--local", "--add", "credential.https://github.com.helper", helper]).status, 0);
        const token = "ghp_example_token_never_persisted";
        const fill = git(["credential", "fill"], {
            input: "protocol=https\nhost=github.com\npath=SimulatorLife/AutoDev.git\n\n",
            env: { ...isolated, GH_TOKEN: token }
        });
        assert.equal(fill.status, 0, fill.stderr);
        assert.match(fill.stdout, /^username=x-access-token$/m);
        assert.match(fill.stdout, new RegExp(`^password=${token}$`, "m"));
        const gitConfig = await readFile(path.join(repository, ".git", "config"), "utf8");
        assert.equal(gitConfig.includes(token), false);
        assert.equal(git(["remote", "get-url", "origin"]).stdout.trim(), "https://github.com/SimulatorLife/AutoDev.git");
        const missing = git(["credential", "fill"], {
            input: "protocol=https\nhost=github.com\n\n"
        });
        assert.notEqual(missing.status, 0, "a missing token must fail loudly rather than prompt or push anonymously");
    } finally {
        await rm(repository, { recursive: true, force: true });
    }
});

test("the canonical CI provider entrypoint is valid bash", () => {
    const script = path.join(root, "scripts", "run-ci-provider.sh");
    const result = spawnSync("bash", ["-n", script], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
});

test("agent-invoke.yml run: blocks are syntactically valid bash", async () => {
    const source = await readWorkflow("agent-invoke.yml");
    const blocks = extractRunBlocks(source);
    assert.ok(blocks.length > 10, "expected many run: blocks to be extracted from agent-invoke.yml");
    for (const block of blocks) {
        const result = spawnSync("bash", ["-n"], {
            input: block.body,
            encoding: "utf8"
        });
        assert.equal(result.status, 0, `run: block starting near source line ${block.startLine} failed \`bash -n\`:\n${result.stderr}`);
    }
});

test("AutoDev shell launchers resolve pnpm-managed Node without nvm or npm", async () => {
    for (const script of ["run-autodev-console.sh", "run-autodev-model-router.sh", "run-autodev-opencli-proxy.sh", "run-autodev-hook.sh"]) {
        const source = await readFile(path.join(root, "scripts", script), "utf8");
        assert.match(source, /PNPM_HOME/u, script);
        assert.doesNotMatch(source, /\/\.nvm\/|\bnpm (?:ci|install|run)\b/u, script);
    }
});

test("Node actions use the pnpm-compatible .node-version pin", async () => {
    const version = await readFile(path.join(root, ".node-version"), "utf8");
    const pin = version.trim();
    assert.match(pin, /^\d+\.\d+\.\d+$/u);
    const majorEnd = pin.indexOf(".");
    const major = majorEnd === -1 ? pin : pin.slice(0, majorEnd);
    const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
        engines: { node: string };
        devDependencies: Record<string, string>;
    };
    assert.equal(manifest.engines.node, `>=${pin} <${Number(major) + 1}`);
    assert.equal(manifest.devDependencies["@types/node"], "catalog:");
    const workspace = await readFile(path.join(root, "pnpm-workspace.yaml"), "utf8");
    assert.match(workspace, new RegExp(String.raw`"@types/node": ${major}\.`, "u"));
    for (const directory of ["runtime", "data", "console"]) {
        const package_ = JSON.parse(await readFile(path.join(root, directory, "package.json"), "utf8")) as {
            devDependencies: Record<string, string>;
        };
        assert.equal(package_.devDependencies["@types/node"], "catalog:", directory);
    }
    assert.equal(existsSync(path.join(root, ".nvmrc")), false);
    for (const name of ["copilot-setup-steps.yml", "agent-invoke.yml", "target-validation.yml"]) {
        const source = await readWorkflow(name);
        assert.doesNotMatch(source, /^\s*node-version:\s*/mu, name);
        assert.match(source, /node-version-file:/u, name);
    }
});

test("target-handling github-script bodies load the workspace-catalog owner without __dirname", async () => {
    // actions/github-script evaluates each script: body as a restricted
    // AsyncFunction with no __dirname/__filename in scope. Executing the
    // exact extracted bodies (not a regex over the source text) is the only
    // way to prove require(path.join(__dirname, ...)) actually works there;
    // before the fix this throws "__dirname is not defined" immediately.
    const consumerRoot = await mkdtemp(path.join(tmpdir(), "autodev-target-scripts-"));
    const previousCwd = process.cwd();
    try {
        await cp(path.join(root, "data"), path.join(consumerRoot, "data"), { recursive: true });
        await mkdir(path.join(consumerRoot, "config"), { recursive: true });
        await mkdir(path.join(consumerRoot, ".github", "workflows"), { recursive: true });
        const workspaceCatalog = {
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: "alice/app", baseBranch: "main", enabled: true, agentRoles: null }]
        };
        const workspaceConfig = JSON.stringify({
            ...workspaceCatalog,
            scheduledRepositories: [{ workspaceId: "alice/app", weight: 1 }]
        });
        await writeFile(path.join(consumerRoot, ".github", "workflows", "weights.json"), JSON.stringify({ jobs: [] }), "utf8");
        await writeFile(path.join(consumerRoot, "config", "workspaces.json"), JSON.stringify(workspaceCatalog), "utf8");
        process.chdir(consumerRoot);
        const automergeSource = await readWorkflow("target-automerge.yml");
        const planBlock = extractScriptBlocks(automergeSource).find((block) => block.body.includes("core.setOutput('matrix'"));
        assert.ok(planBlock, "expected to find the Plan target PRs script block");
        const planOutputs: Record<string, string> = {};
        await runGithubScriptBody(planBlock!.body, {
            env: {
                GITHUB_WORKSPACE: consumerRoot,
                AUTODEV_WORKSPACES_JSON: workspaceConfig,
                AUTODEV_TARGET_AUTOMERGE_ENABLED: "true",
                REQUESTED_REPOSITORY: "alice/app",
                REQUESTED_PR: "4242"
            },
            core: {
                setOutput: (key: string, value: string) => {
                    planOutputs[key] = value;
                },
                warning: () => {},
                info: () => {}
            },
            github: {
                paginate: async () => {
                    throw new Error("the requested_pr fast path must not list pull requests");
                }
            }
        });
        assert.equal(planOutputs.has_targets, "true");
        const matrix = JSON.parse(planOutputs.matrix ?? "null") as {
            include: Array<{ repository: string; pr: number }>;
        };
        assert.deepEqual(matrix.include, [{ repository: "alice/app", pr: 4242 }]);

        const janitorSource = await readWorkflow("target-pr-janitor.yml");
        const janitorBlock = extractScriptBlocks(janitorSource).find((block) => block.body.includes("Target PR janitor complete"));
        assert.ok(janitorBlock, "expected to find the janitor script block");
        const notices: string[] = [];
        await runGithubScriptBody(janitorBlock!.body, {
            env: {
                GITHUB_WORKSPACE: consumerRoot,
                TARGET_REPOSITORY: "alice/app",
                STALE_HOURS: ""
            },
            core: {
                notice: (message: string) => {
                    notices.push(message);
                },
                warning: () => {},
                info: () => {}
            },
            github: {
                paginate: async () => [],
                rest: { pulls: { list: () => {} } }
            }
        });
        assert.ok(
            notices.some((message) => message.includes("closed 0 PR(s)")),
            "janitor must complete using the catalog owner it loaded"
        );

        const validationSource = await readWorkflow("target-validation.yml");
        const resolveBlock = extractScriptBlocks(validationSource).find((block) => block.body.includes("core.setOutput('target_sha'"));
        assert.ok(resolveBlock, "expected to find the resolve_target script block");
        const resolveOutputs: Record<string, string> = {};
        const sha = "a".repeat(40);
        await runGithubScriptBody(resolveBlock!.body, {
            env: {
                GITHUB_WORKSPACE: consumerRoot,
                TARGET_REPOSITORY: "alice/app",
                TARGET_SHA: sha,
                PR_NUMBER: ""
            },
            core: {
                setOutput: (key: string, value: string) => {
                    resolveOutputs[key] = value;
                },
                info: () => {}
            },
            github: {
                rest: {
                    pulls: {
                        get: async () => {
                            throw new Error("PR_NUMBER is unset; pulls.get must not be called");
                        }
                    }
                }
            }
        });
        assert.equal(resolveOutputs.target_sha, sha);
    } finally {
        process.chdir(previousCwd);
        await rm(consumerRoot, { recursive: true, force: true });
    }
});

test("Gates passes the Runtime-pinned uv executable to both test lanes", async () => {
    const [workflow, executables] = await Promise.all([
        readWorkflow("gates.yml"),
        readFile(path.join(root, "runtime", "src", "shared", "executables.ts"), "utf8")
    ]);
    const releaseStart = executables.indexOf("export const UV_RELEASE: PinnedRelease = {");
    const releaseEnd = executables.indexOf("\n};", releaseStart);
    const version = executables.slice(releaseStart, releaseEnd).match(/version: "([^"]+)"/u)?.[1];
    assert.ok(releaseStart !== -1 && releaseEnd > releaseStart && version, "the Runtime must declare its uv version pin");

    const setupStart = workflow.indexOf("            - name: Setup uv\n");
    const setupEnd = workflow.indexOf("\n            - name: Install the browser", setupStart);
    assert.notEqual(setupStart, -1, "Gates must set up uv");
    assert.notEqual(setupEnd, -1, "uv setup must end before browser installation");
    assert.ok(workflow.slice(setupStart, setupEnd).includes(`version: "${version}"`), "setup-uv must install the Runtime's exact pinned version");

    const binding = "AUTODEV_UV_BIN: ${{ steps.setup-uv.outputs.uv-path }}";
    const testStart = workflow.indexOf("            - name: Test\n");
    const hostStart = workflow.indexOf("            - name: Host integration tests\n");
    const linuxStart = workflow.indexOf("\n    linux-portability:", hostStart);
    assert.ok(testStart !== -1 && hostStart > testStart && linuxStart > hostStart, "Gates must define both test lanes before the Linux job");
    assert.ok(workflow.slice(testStart, hostStart).includes(binding), "the root test lane must receive the installed uv path");
    assert.ok(workflow.slice(hostStart, linuxStart).includes(binding), "the host test lane must receive the installed uv path");
});
