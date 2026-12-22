import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { requireSupportedNodeRuntime } from "../src/config/node-runtime.ts";
import { createCheckCli, createConfigCli, createRenderCli, createRepositoryCli, createWorkspacesCli } from "../src/operations/host/setup.ts";

type ServableCli = Pick<ReturnType<typeof createConfigCli>, "serve">;

interface CliResult {
    readonly exitCode: number;
    readonly output: string;
}

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const temporaryRoots: string[] = [];

test.after(() => {
    for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

async function serve(cli: ServableCli, argv: string[]): Promise<CliResult> {
    let exitCode = 0;
    let output = "";
    await cli.serve(argv, {
        stdout: (chunk) => {
            output += chunk;
        },
        exit: (code) => {
            exitCode = code;
        }
    });
    return { exitCode, output };
}

function temporaryRoot(prefix: string): string {
    const root = mkdtempSync(path.join(tmpdir(), prefix));
    temporaryRoots.push(root);
    return root;
}

test("host setup groups generate command help and option contracts from Incur definitions", async () => {
    const helpCases = [
        { cli: createConfigCli(), argv: ["init", "--help"], expected: ["--automation-repo", "--default-owner", "--root"] },
        {
            cli: createConfigCli(),
            argv: ["compose", "--help"],
            expected: ["--portable-source", "--mcp-source", "--root-role", "--existing-config", "--output", "--permissions-source", "--check"]
        },
        {
            cli: createWorkspacesCli(),
            argv: ["discover", "--help"],
            expected: ["--root", "One-off root directory to scan", "repeat to scan multiple roots", "replacing configured and default roots"]
        },
        { cli: createRepositoryCli(), argv: ["bootstrap", "--help"], expected: ["--check"] },
        { cli: createCheckCli(), argv: ["--help"], expected: ["check"] },
        { cli: createRenderCli(), argv: ["contract", "--help"], expected: ["--output", "--subagents-dir", "--root-config", "--contract", "--check"] },
        { cli: createRenderCli(), argv: ["mcp", "--help"], expected: ["--mcp-source", "--output", "--check"] }
    ] as const;

    for (const helpCase of helpCases) {
        const result = await serve(helpCase.cli, [...helpCase.argv]);
        assert.equal(result.exitCode, 0, result.output);
        for (const option of helpCase.expected) assert.ok(result.output.includes(option), result.output);
    }
});

test("repository readiness check reaches git diff only after runtime and file checks pass", async () => {
    const result = await serve(createCheckCli(), []);
    assert.ok(result.exitCode === 0 || result.exitCode === 1, result.output);
    assert.doesNotMatch(result.output, /unsupported_node_runtime/u);
    if (result.exitCode === 0) {
        assert.match(result.output, /nodeVersion: \d+\.\d+\.\d+/u);
        assert.match(result.output, /checked\[3\]: \.rulesync\/subagents/u);
    } else {
        assert.match(result.output, /git diff --check failed/u);
    }
});

test("unsupported Node runtime ranges are rejected", () => {
    const root = temporaryRoot("autodev-host-node-runtime-");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ engines: { node: ">=999.0.0" } }), "utf8");
    assert.throws(() => requireSupportedNodeRuntime(root), /requires Node\.js >=999\.0\.0/u);
});

test("config compose creates, checks, and reports drift through the canonical command", async () => {
    const root = temporaryRoot("autodev-config-compose-");
    const portableSource = path.join(root, "portable.toml");
    const mcpSource = path.join(root, "mcp.toml");
    const existingConfig = path.join(root, "existing.toml");
    const output = path.join(root, "config.toml");
    writeFileSync(portableSource, 'owner = "autodev"\n', "utf8");
    writeFileSync(mcpSource, '[mcp_servers.filesystem]\ncommand = "node"\nargs = ["filesystem-server.js"]\n', "utf8");
    writeFileSync(existingConfig, 'model_verbosity = "high"\n', "utf8");
    const rootRole = path.join(REPOSITORY_ROOT, ".rulesync", "subagents", "orchestrator.md");
    const arguments_ = [
        "compose",
        "--portable-source",
        portableSource,
        "--mcp-source",
        mcpSource,
        "--root-role",
        rootRole,
        "--existing-config",
        existingConfig,
        "--output",
        output,
        "--json"
    ];

    const composed = await serve(createConfigCli(), arguments_);
    assert.equal(composed.exitCode, 0, composed.output);
    assert.equal(existsSync(output), true);
    assert.match(readFileSync(output, "utf8"), /owner = "autodev"/u);
    assert.match(readFileSync(output, "utf8"), /model_verbosity = "high"/u);

    const checked = await serve(createConfigCli(), [...arguments_.slice(0, -1), "--check", "--json"]);
    assert.equal(checked.exitCode, 0, checked.output);

    writeFileSync(output, "{}\n", "utf8");
    const drifted = await serve(createConfigCli(), [...arguments_.slice(0, -1), "--check", "--json"]);
    assert.notEqual(drifted.exitCode, 0);
    assert.match(drifted.output, /drift/u);
});

test("config set rejects unknown keys and invalid boolean values before execution", async () => {
    const unknownKey = await serve(createConfigCli(), ["set", "unknown.setting", "value"]);
    assert.notEqual(unknownKey.exitCode, 0);

    const invalidBoolean = await serve(createConfigCli(), ["set", "discovery.includeDefaultDirectories", "sometimes"]);
    assert.notEqual(invalidBoolean.exitCode, 0);
});

test("workspace discovery honors its repeated root option", async () => {
    const firstRoot = temporaryRoot("autodev-host-discovery-first-");
    const firstWorkspace = path.join(firstRoot, "example-workspace");
    mkdirSync(firstWorkspace, { recursive: true });
    writeFileSync(path.join(firstWorkspace, "package.json"), JSON.stringify({ name: "example-workspace" }), "utf8");

    const secondRoot = temporaryRoot("autodev-host-discovery-second-");
    const secondWorkspace = path.join(secondRoot, "second-workspace");
    mkdirSync(secondWorkspace, { recursive: true });
    writeFileSync(path.join(secondWorkspace, "package.json"), JSON.stringify({ name: "second-workspace" }), "utf8");

    const result = await serve(createWorkspacesCli(), ["discover", "--root", firstRoot, "--root", secondRoot, "--json"]);
    assert.equal(result.exitCode, 0, result.output);
    const parsed = JSON.parse(result.output) as {
        readonly scanRoots: readonly string[];
        readonly workspaces: readonly { readonly id: string; readonly localPath: string }[];
    };
    assert.deepEqual(parsed.scanRoots, [path.resolve(firstRoot), path.resolve(secondRoot)]);
    assert.deepEqual(
        parsed.workspaces.map((entry) => ({ id: entry.id, localPath: entry.localPath })),
        [
            { id: "local/example-workspace", localPath: path.resolve(firstWorkspace) },
            { id: "local/second-workspace", localPath: path.resolve(secondWorkspace) }
        ]
    );
});

test("repository bootstrap check-only mode leaves a temporary repository unchanged", async () => {
    const root = temporaryRoot("autodev-host-repository-");
    const initialized = runCommandSync("git", ["init"], { cwd: root, stdio: "ignore" });
    assert.equal(initialized.status, 0, initialized.error?.message);

    // A Repomix config that disables .gitignore needs a repo-local .repomixignore.
    writeFileSync(path.join(root, "repomix.config.json"), JSON.stringify({ ignore: { useGitignore: false } }));
    const excludePath = path.join(root, ".git", "info", "exclude");
    const excludeBefore = readFileSync(excludePath, "utf8");
    const result = await serve(createRepositoryCli(), ["bootstrap", root, "--check"]);

    assert.equal(result.exitCode, 1, result.output);
    assert.equal(readFileSync(excludePath, "utf8"), excludeBefore);
    assert.equal(existsSync(path.join(root, ".repomixignore")), false);
});

test("render contract writes and checks output through the canonical command", async () => {
    const root = temporaryRoot("autodev-host-contract-");
    const output = path.join(root, "execution-contract.json");
    const renderArguments = [
        "contract",
        "--output",
        output,
        "--subagents-dir",
        path.join(REPOSITORY_ROOT, ".rulesync", "subagents"),
        "--root-config",
        path.join(REPOSITORY_ROOT, ".rulesync", "mcp.jsonc"),
        "--contract",
        path.join(REPOSITORY_ROOT, "config", "execution-contract.json")
    ];

    const rendered = await serve(createRenderCli(), renderArguments);
    assert.equal(rendered.exitCode, 0, rendered.output);
    assert.ok(JSON.parse(readFileSync(output, "utf8")));

    const checked = await serve(createRenderCli(), [...renderArguments, "--check"]);
    assert.equal(checked.exitCode, 0, checked.output);

    writeFileSync(output, "{}\n", "utf8");
    const drifted = await serve(createRenderCli(), [...renderArguments, "--check"]);
    assert.notEqual(drifted.exitCode, 0);
});

test("render mcp writes and checks catalogue output through the canonical command", async () => {
    const root = temporaryRoot("autodev-host-render-");
    const source = path.join(root, "mcp.jsonc");
    const output = path.join(root, "bridge-catalogue.json");
    writeFileSync(
        source,
        JSON.stringify({
            mcpServers: {
                filesystem: {
                    command: "node",
                    args: ["filesystem-server.js"]
                }
            }
        }),
        "utf8"
    );

    const rendered = await serve(createRenderCli(), ["mcp", "--mcp-source", source, "--output", output]);
    assert.equal(rendered.exitCode, 0, rendered.output);
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
        filesystem: {
            command: "node",
            args: ["filesystem-server.js"]
        }
    });

    const checked = await serve(createRenderCli(), ["mcp", "--mcp-source", source, "--output", output, "--check"]);
    assert.equal(checked.exitCode, 0, checked.output);

    writeFileSync(output, "{}\n", "utf8");
    const drifted = await serve(createRenderCli(), ["mcp", "--mcp-source", source, "--output", output, "--check"]);
    assert.notEqual(drifted.exitCode, 0);
});
