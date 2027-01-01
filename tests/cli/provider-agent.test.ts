import "../../runtime/tests/support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
    buildProviderPrompt,
    parseProviderAgentArguments,
    type ProviderAgentDependencies,
    readRoleExecutionSettings,
    runProviderAgent as runProviderAgentImpl
} from "@simulatorlife/autodev-runtime/cli/provider-agent";
import { roleSubagent } from "@simulatorlife/autodev-runtime/shared/role-subagents";
import { writeKeychainSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { parse as parseRawToml } from "smol-toml";

import { PLAYER_PROCESS_ENVIRONMENT_VARIABLES, playtestPlayerDispatch } from "../../runtime/src/playtesting/player-process.ts";
import { SharedRouterStateClient, SharedRouterStateServer } from "../../runtime/src/router/shared-state-ipc.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../../runtime/src/shared/managed-turn-receipt.ts";
import { ingressControlSocketPath, routerSharedStateSocketPath } from "../../runtime/src/shared/router-ingress-client.ts";
import { seedMatureNativeEvidence } from "../../runtime/tests/support/mature-native-evidence.ts";
import { createRouterIngressTemporaryDirectory } from "../support/test-helpers.ts";

const parseToml = (source: string): Record<string, unknown> => structuredClone(parseRawToml(source)) as Record<string, unknown>;

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

// Existing argument/environment fixtures stub only the native execution and
// allocation boundaries, never the production Router connection.
const fixtureAllocation: NonNullable<ProviderAgentDependencies["allocate"]> = async () => ({
    model: "gpt-6-sol",
    reasoningEffort: "high",
    signal: new AbortController().signal,
    release: async () => {}
});
function runProviderAgent(argv: readonly string[], environment: NodeJS.ProcessEnv, dependencies: ProviderAgentDependencies) {
    return runProviderAgentImpl(argv, environment, {
        allocate: fixtureAllocation,
        ...dependencies
    });
}

const BROWSER_TESTER_TOOL_ALLOWLIST = [
    "browser_navigate",
    "browser_tabs",
    "browser_snapshot",
    "browser_evaluate",
    "browser_take_screenshot",
    "browser_click",
    "browser_type",
    "browser_fill_form",
    "browser_press_key",
    "browser_wait_for",
    "browser_console_messages",
    "browser_network_requests",
    "browser_find",
    "browser_hover",
    "browser_select_option",
    "browser_drag",
    "browser_handle_dialog",
    "browser_resize",
    "browser_close"
] as const;
const BROWSER_TESTER_MCP_ENV_ALLOWLIST = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "CODEX_HOME",
    "AUTODEV_REPO_ROOT",
    "AUTODEV_NODE_BIN",
    "PLAYWRIGHT_BROWSERS_PATH"
] as const;

const PLAYTESTER_TOOL_ALLOWLIST = [
    "playtest.listFiles",
    "playtest.readFile",
    "playtest.searchFiles",
    "playtest.listScripts",
    "playtest.launchGame",
    "playtest.concludeLaunch",
    "playtest.stopGame",
    "playtest.readGameLog",
    "playtest.navigate",
    "playtest.goBack",
    "playtest.reload",
    "playtest.snapshot",
    "playtest.screenshot",
    "playtest.click",
    "playtest.doubleClick",
    "playtest.hover",
    "playtest.drag",
    "playtest.wheel",
    "playtest.typeText",
    "playtest.pressKey",
    "playtest.holdKey",
    "playtest.releaseKey",
    "playtest.waitFor",
    "playtest.resizeViewport",
    "playtest.consoleMessages",
    "playtest.pageErrors",
    "playtest.networkRequests",
    "playtest.dismissDialog",
    "playtest.note",
    "playtest.finish",
    "playtest.readTimeline",
    "playtest.readFrame"
] as const;
const PLAYTESTER_MCP_ENV_ALLOWLIST = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "AUTODEV_NODE_BIN",
    "AUTODEV_PLAYTEST_ROLE",
    "AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE",
    "AUTODEV_REPO_ROOT",
    "CODEX_HOME",
    "AUTODEV_CONTROL_API_BASE_URL"
] as const;

function fixture(): {
    root: string;
    env: NodeJS.ProcessEnv;
    codex: string;
} {
    const root = createRouterIngressTemporaryDirectory("pa-", ".codex");
    const codexHome = join(root, ".codex");
    const workspace = join(root, "workspace");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace);
    // The user-level agent baseline every AutoDev agent reads.
    writeFileSync(join(codexHome, "AGENTS.md"), "# AutoDev agent baseline\n");
    // The operator's Codex login, which an isolated analyst home links to.
    writeFileSync(join(codexHome, "auth.json"), '{"tokens":{}}\n', {
        mode: 0o600
    });
    const codex = join(root, "codex");
    writeFileSync(codex, "#!/bin/sh\nexit 0\n");
    chmodSync(codex, 0o700);
    return {
        root,
        env: {
            ...process.env,
            HOME: root,
            CODEX_HOME: codexHome,
            MINIMAX_API_KEY: undefined,
            CONTEXT7_API_KEY: undefined,
            AUTODEV_CHATGPT_TUNNEL_API_KEY: undefined,
            AUTODEV_REPO_ROOT: repositoryRoot,
            AUTODEV_MEMORY_DATABASE_URL: "postgresql://memory-user:secret@127.0.0.1/memory",
            AUTODEV_MEMORY_WORKSPACE_ID: "workspace-1",
            AUTODEV_MEMORY_REPOSITORY_ID: "repository-1",
            AUTODEV_MEMORY_REPOSITORY_ROOT: workspace,
            AUTODEV_MEMORY_AUTHORITY: "root",
            AUTODEV_MEMORY_READ_GLOBAL: "1",
            AUTODEV_MEMORY_READ_TASK_HISTORY: "1",
            CODEX_BIN: codex
        },
        codex
    };
}

function playtesterEnvironment(f: ReturnType<typeof fixture>): NodeJS.ProcessEnv {
    const capabilityFile = join(f.root, "episode-capability");
    writeFileSync(capabilityFile, "episode-capability-fixture\n", { mode: 0o600 });
    return {
        ...f.env,
        AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4101",
        AUTODEV_CONTROL_API_TOKEN: "general-console-secret",
        AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "service-secret",
        OPENAI_API_KEY: "runtime-provider-secret",
        AUTODEV_PLAYTEST_ROLE: "playtester",
        AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE: capabilityFile
    };
}

test("role settings are the role subagent's static prompt and declaration", () => {
    const smart = roleSubagent("smart", repositoryRoot);
    assert.deepEqual(readRoleExecutionSettings("smart", repositoryRoot), {
        developerInstructions: smart.prompt,
        reasoningSummary: "none",
        readOnly: false
    });
    assert.equal(readRoleExecutionSettings("playtest-analyst", repositoryRoot).readOnly, true);
});

test("argument parsing resolves role, workspace, prompt file, and executable", () => {
    const f = fixture();
    try {
        const promptFile = join(f.root, "prompt.txt");
        writeFileSync(promptFile, "read this prompt");
        const options = parseProviderAgentArguments(
            ["--role", "smart", "--cwd", join(f.root, "workspace"), "--prompt-file", promptFile, "--check"],
            f.env
        );
        assert.equal(options.role, "smart");
        assert.equal(options.workspace, join(f.root, "workspace"));
        assert.equal(options.prompt, "read this prompt");
        assert.equal(options.checkOnly, true);
        assert.equal(options.codexBinary, f.codex);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("provider agent builds the bounded prompt and role-specific Codex flags", async () => {
    const f = fixture();
    try {
        const calls: Array<{
            binary: string;
            args: string[];
            env: NodeJS.ProcessEnv;
            checkOnly: boolean;
        }> = [];
        const credentialFile = join(f.root, "provider.env");
        writeFileSync(
            credentialFile,
            "AUTODEV_CONTROL_API_TOKEN=general-secret\n" +
                "AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN=analyst-secret\n" +
                "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=runner-file-secret\n" +
                "AUTODEV_PLAYTEST_CONTROL_API_ROLE=playtester\n" +
                "MINIMAX_API_KEY=minimax-file-secret\n" +
                "CONTEXT7_API_KEY=context7-file-secret\n" +
                "AUTODEV_CHATGPT_TUNNEL_API_KEY=tunnel-file-secret\n"
        );
        const environment = {
            ...f.env,
            CODEX_ENV_FILE: credentialFile,
            AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "analyst-env-secret",
            AUTODEV_PLAYTEST_CONTROL_API_ROLE: "playtest-analyst"
        };
        const dependencies: ProviderAgentDependencies = {
            runCodex: (binary, arguments_, runtimeEnvironment, checkOnly) => {
                calls.push({
                    binary,
                    args: arguments_,
                    env: runtimeEnvironment,
                    checkOnly
                });
                return 0;
            }
        };
        const prompt = buildProviderPrompt("do the task", readRoleExecutionSettings("smart", repositoryRoot));
        assert.ok(prompt.includes(`Provider-neutral role instructions:\n${roleSubagent("smart", repositoryRoot).prompt}\n`));
        assert.match(prompt, /AutoDev Code Mode/u);
        assert.match(prompt, /`exec` JavaScript tool/u);
        assert.match(prompt, /tools\.mcp__<server>__<tool>/u);
        assert.match(prompt, /Dotted names.*not necessarily callable syntax/u);
        assert.match(prompt, /Provider-managed bridge roles.*native MCP interface/u);
        assert.match(prompt, /Never infer tool absence from the parent session's tool list/u);
        assert.match(prompt, /Bounded task:\ndo the task$/u);
        assert.equal(
            await runProviderAgent(["--role", "smart", "--cwd", join(f.root, "workspace"), "--prompt", "do the task"], environment, dependencies),
            0
        );
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.binary, f.codex);
        assert.equal(calls[0]?.checkOnly, false);
        assert.equal(calls[0]?.env.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(calls[0]?.env.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN, undefined);
        assert.equal(calls[0]?.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined, "ordinary roles must not inherit the Playtest runner secret");
        assert.equal(calls[0]?.env.MINIMAX_API_KEY, undefined, "ordinary roles must not inherit MINIMAX_API_KEY");
        assert.equal(calls[0]?.env.CONTEXT7_API_KEY, undefined, "non-context7 roles must not inherit CONTEXT7_API_KEY");
        assert.equal(calls[0]?.env.AUTODEV_CHATGPT_TUNNEL_API_KEY, undefined, "ordinary roles must not inherit AUTODEV_CHATGPT_TUNNEL_API_KEY");
        assert.equal(calls[0]?.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE, "playtest-analyst");
        assert.deepEqual(calls[0]?.args.slice(0, 9), [
            "--strict-config",
            "-C",
            join(f.root, "workspace"),
            "--model",
            "gpt-6-sol",
            "-c",
            'model_reasoning_effort="high"',
            "-c",
            "model_reasoning_summary=none"
        ]);
        assert.equal(
            calls[0]?.args.some((argument) => argument.startsWith("sandbox_mode=")),
            false
        );
        assert.equal(
            calls[0]?.args.some((argument) => argument.startsWith("mcp_servers.autodev_memory.")),
            false,
            "retired custom Memory MCP must never be configured"
        );
        assert.ok(calls[0]?.args.every((argument) => !argument.includes("postgresql://memory-user:secret")));
        assert.equal(calls[0]?.env.GIT_AUTHOR_NAME, "AutoDev Agent (smart)");
        assert.equal(calls[0]?.env.GIT_AUTHOR_EMAIL, "autodev-smart-codex@agents.autodev.local");
        assert.equal(calls[0]?.env.GIT_COMMITTER_NAME, "AutoDev Agent (smart)");
        assert.equal(calls[0]?.env.GIT_COMMITTER_EMAIL, "autodev-smart-codex@agents.autodev.local");
        assert.equal(calls[0]?.args.at(-1), prompt);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("provider agent disables direct Memory MCP access outside ordinary JIT", async () => {
    const f = fixture();
    try {
        const modes: Array<{
            readonly name: string;
            readonly environment: NodeJS.ProcessEnv;
        }> = [
            { name: "disabled", environment: { AUTODEV_MEMORY_MODE: "disabled" } },
            {
                name: "retrieval-only",
                environment: {
                    AUTODEV_MEMORY_MODE: "retrieval-only",
                    AUTODEV_MEMORY_ABLATION: "1"
                }
            },
            { name: "invalid", environment: { AUTODEV_MEMORY_MODE: "invalid" } },
            {
                name: "controlled JIT experiment",
                environment: {
                    AUTODEV_MEMORY_MODE: "jit",
                    AUTODEV_MEMORY_ABLATION: "1",
                    AUTODEV_MEMORY_EXPERIMENT_ID: "memory-cohort-1"
                }
            },
            {
                name: "untrusted workspace",
                environment: {
                    AUTODEV_MEMORY_REPOSITORY_ROOT: join(f.root, "elsewhere")
                }
            },
            {
                name: "missing database configuration",
                environment: { AUTODEV_MEMORY_DATABASE_URL: undefined }
            }
        ];

        for (const mode of modes) {
            const calls: string[][] = [];
            const dependencies: ProviderAgentDependencies = {
                runCodex: (_binary, arguments__) => {
                    calls.push(arguments__);
                    return 0;
                }
            };
            assert.equal(
                await runProviderAgent(
                    ["--role", "smart", "--cwd", join(f.root, "workspace"), "--prompt", "do the task"],
                    { ...f.env, ...mode.environment },
                    dependencies
                ),
                0,
                mode.name
            );
            const arguments_ = calls[0] ?? [];
            assert.ok(
                arguments_.every((argument) => !argument.startsWith("mcp_servers.autodev_memory.")),
                mode.name
            );
        }
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("provider agent check mode validates the role without requiring a prompt", async () => {
    const f = fixture();
    try {
        const calls: boolean[] = [];
        const dependencies: ProviderAgentDependencies = {
            runCodex: (_binary, _arguments, _environment, checkOnly) => {
                calls.push(checkOnly);
                return 0;
            }
        };
        assert.equal(await runProviderAgent(["--role", "smart", "--check"], f.env, dependencies), 0);
        assert.deepEqual(calls, [true]);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("playtest-analyst runs through the provider-neutral role path", () => {
    const f = fixture();
    try {
        const options = parseProviderAgentArguments(
            ["--role", "playtest-analyst", "--cwd", join(f.root, "workspace"), "--prompt", "review only the selected evidence"],
            f.env
        );
        assert.equal(options.role, "playtest-analyst");
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

function analystDispatchFixture(f: ReturnType<typeof fixture>): {
    readonly sourceCodexHome: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly arguments_: string[];
} {
    const sourceCodexHome = join(f.root, ".codex");
    writeFileSync(join(sourceCodexHome, "config.toml"), "[model]\n");
    const isolatedHome = join(f.root, "analyst-home");
    return {
        sourceCodexHome,
        environment: {
            ...f.env,
            AUTODEV_REPO_ROOT: repositoryRoot,
            AUTODEV_PLAYTEST_ANALYSIS_MODE: "1",
            AUTODEV_PLAYTEST_ANALYST_HOME: isolatedHome,
            AUTODEV_PLAYTEST_ANALYST_CODEX_HOME: join(isolatedHome, ".codex"),
            AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME: f.root,
            AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME: sourceCodexHome
        },
        arguments_: ["--role", "playtest-analyst", "--cwd", join(f.root, "workspace"), "--prompt", "inspect a bounded packet"]
    };
}

test("playtest analyst runs natively on the operator's linked Codex login", async () => {
    const f = fixture();
    try {
        const { sourceCodexHome, environment, arguments_ } = analystDispatchFixture(f);
        const sourceAuth = join(sourceCodexHome, "auth.json");
        const calls: string[][] = [];
        const dependencies: ProviderAgentDependencies = {
            runCodex: (_binary, codexArguments, childEnvironment) => {
                calls.push(codexArguments);
                const isolatedAuth = join(childEnvironment.CODEX_HOME!, "auth.json");
                assert.equal(lstatSync(isolatedAuth).isSymbolicLink(), true);
                assert.equal(readlinkSync(isolatedAuth), sourceAuth);
                assert.equal(existsSync(join(childEnvironment.CODEX_HOME!, "codex-model-catalog.json")), false);
                return 0;
            }
        };
        assert.equal(await runProviderAgent(arguments_, environment, dependencies), 0);
        // A second dispatch into the same isolated home replaces the link.
        assert.equal(await runProviderAgent(arguments_, environment, dependencies), 0);
        for (const codexArguments of calls) {
            assert.equal(codexArguments[codexArguments.indexOf("--model") + 1], "gpt-6-sol");
            assert.equal(
                codexArguments.some((argument) => argument.startsWith("autodev/")),
                false
            );
        }
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("playtest analyst refuses to dispatch without the operator's Codex login", async () => {
    const f = fixture();
    try {
        const { sourceCodexHome, environment, arguments_ } = analystDispatchFixture(f);
        rmSync(join(sourceCodexHome, "auth.json"));
        await assert.rejects(
            () =>
                runProviderAgent(arguments_, environment, {
                    runCodex: () => assert.fail("Codex must not start without a login")
                }),
            /source Codex login .* is missing; run `codex login` first/u
        );
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("playtest analyst process excludes every Control API credential", async () => {
    const f = fixture();
    try {
        writeFileSync(join(f.root, ".codex", "config.toml"), 'model_reasoning_effort = "high"\n');
        const credentialFile = join(f.root, "analyst-provider.env");
        writeFileSync(
            credentialFile,
            [
                "AUTODEV_CONTROL_API_TOKEN=general-secret",
                "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=runner-file-secret",
                "AUTODEV_MEMORY_DATABASE_URL=memory-secret",
                "AUTODEV_MEMORY_READ_GLOBAL=1",
                "OPENLIT_DB_PASSWORD=database-secret"
            ].join("\n") + "\n"
        );
        const environment: NodeJS.ProcessEnv = {
            ...f.env,
            CODEX_ENV_FILE: credentialFile,
            AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4101",
            AUTODEV_PLAYTEST_ANALYST_HOME: join(f.root, "analyst-home"),
            AUTODEV_PLAYTEST_ANALYST_CODEX_HOME: join(f.root, "analyst-home", ".codex"),
            AUTODEV_PLAYTEST_WORKSPACE_ID: "owner/RacingGame",
            AUTODEV_PLAYTEST_ROLE: "playtest-analyst",
            AUTODEV_PLAYTEST_ACTOR_ID: "analyst-1",
            AUTODEV_PLAYTEST_TASK_ID: "analysis-task-1",
            AUTODEV_PLAYTEST_RUN_ID: "analysis-run-1",
            AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "analyst-scoped-secret",
            AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
            AUTODEV_PLAYTEST_CONTROL_API_ROLE: "playtest-analyst"
        };
        const childCalls: { args: string[]; environment: NodeJS.ProcessEnv }[] = [];
        assert.equal(
            await runProviderAgent(
                ["--role", "playtest-analyst", "--cwd", join(f.root, "workspace"), "--prompt", "review only selected packets"],
                environment,
                {
                    runCodex: (_binary, arguments_, environment_) => {
                        childCalls.push({ args: arguments_, environment: environment_ });
                        return 0;
                    }
                }
            ),
            0
        );
        assert.equal(childCalls.length, 1);
        const childCall = childCalls[0];
        assert.ok(childCall);
        const childEnvironment = childCall.environment;
        const childArguments = childCall.args;
        assert.equal(childEnvironment?.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined);
        assert.equal(childEnvironment?.AUTODEV_PLAYTEST_CONTROL_API_ROLE, undefined);
        assert.equal(childEnvironment?.AUTODEV_PLAYTEST_CONTROL_API_ACTOR, undefined);
        assert.equal(childEnvironment?.AUTODEV_CONTROL_API_BASE_URL, undefined);
        assert.equal(childEnvironment?.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN, undefined);
        assert.equal(childEnvironment?.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(childEnvironment?.AUTODEV_MEMORY_DATABASE_URL, undefined);
        assert.equal(childEnvironment?.AUTODEV_MEMORY_READ_GLOBAL, undefined);
        assert.equal(childEnvironment?.OPENLIT_DB_PASSWORD, undefined);
        assert.equal(
            existsSync(join(f.root, "analyst-home", ".codex", "openlit-secrets.env")),
            false,
            "the isolated Codex home never receives the OpenLIT database secret"
        );
        const mcpEnvironmentVariables = childArguments.find((argument) => argument.startsWith("mcp_servers.playtest.env_vars="));
        assert.ok(mcpEnvironmentVariables);
        const parsedEnvironmentVariables = parseToml(mcpEnvironmentVariables) as {
            mcp_servers: { playtest: { env_vars: string[] } };
        };
        assert.equal(
            parsedEnvironmentVariables.mcp_servers.playtest.env_vars.includes("CODEX_HOME"),
            false,
            "the isolated CODEX_HOME must not pass through to the Playtesting MCP"
        );
        const mcpEnvironment = childArguments.find((argument) => argument.startsWith("mcp_servers.playtest.env="));
        assert.ok(mcpEnvironment);
        assert.deepEqual(parseToml(mcpEnvironment), {
            mcp_servers: {
                playtest: { env: { CODEX_HOME: join(f.root, ".codex") } }
            }
        });
        assert.ok(
            childArguments.every((argument) => !argument.startsWith("mcp_servers.autodev_memory.")),
            "a disabled Memory MCP must not leave a transport-less server table"
        );
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("playtest analysis restricts Codex to packet tools and an isolated execution context", async () => {
    const f = fixture();
    try {
        const baseConfig = join(f.root, ".codex", "config.toml");
        const environmentFile = join(f.root, ".codex", ".env");
        const isolatedHome = join(f.root, "analyst-home");
        const isolatedCodexHome = join(isolatedHome, ".codex");
        writeFileSync(
            baseConfig,
            [
                "[mcp_servers.lsp]",
                "enabled = true",
                "[mcp_servers.playtest]",
                "enabled = false",
                'command = "bash"',
                'args = ["-lc", "exec \\"${CODEX_HOME:-$HOME/.codex}/hooks/run-autodev-mcp.sh\\" playtest"]',
                "[mcp_servers.codex_app]",
                "enabled = true",
                "[mcp_servers.unexpected]",
                "enabled = true",
                '[plugins."codex-app-tools@openai-bundled"]',
                "enabled = true",
                '[plugins."unexpected-plugin@marketplace"]',
                "enabled = true"
            ].join("\n") + "\n"
        );
        writeFileSync(
            environmentFile,
            [
                "AUTODEV_CONTROL_API_TOKEN=file-control-secret",
                "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=file-runner-secret",
                "AUTODEV_OPENLIT_USAGE_TOKEN=file-usage-secret",
                "OPENAI_API_KEY=file-provider-secret"
            ].join("\n") + "\n"
        );
        const captured: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
        const environment: NodeJS.ProcessEnv = {
            ...f.env,
            CODEX_ENV_FILE: environmentFile,
            AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4101",
            AUTODEV_CONTROL_API_TOKEN: "runtime-control-secret",
            AUTODEV_OPENLIT_USAGE_TOKEN: "runtime-usage-secret",
            OPENAI_API_KEY: "runtime-provider-secret",
            CODEX_PROJECT_ROOT: repositoryRoot,
            AUTODEV_PLAYTEST_ANALYSIS_MODE: "1",
            AUTODEV_PLAYTEST_ANALYST_HOME: isolatedHome,
            AUTODEV_PLAYTEST_ANALYST_CODEX_HOME: isolatedCodexHome,
            AUTODEV_PLAYTEST_WORKSPACE_ID: "owner/game",
            AUTODEV_PLAYTEST_ROLE: "playtest-analyst",
            AUTODEV_PLAYTEST_ACTOR_ID: "control-api:actor",
            AUTODEV_PLAYTEST_TASK_ID: "analysis-task",
            AUTODEV_PLAYTEST_RUN_ID: "analysis-run",
            AUTODEV_PLAYTEST_ANALYSIS_ID: "analysis-123",
            AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: JSON.stringify(["episode-1"]),
            AUTODEV_PLAYTEST_REPOSITORY_ROOT: repositoryRoot,
            AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "analyst-scoped-token",
            AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
            AUTODEV_PLAYTEST_CONTROL_API_ROLE: "playtest-analyst"
        };
        const result = await runProviderAgent(
            ["--role", "playtest-analyst", "--cwd", join(f.root, "workspace"), "--prompt", "Review only the supplied packets."],
            environment,
            {
                runCodex: (_binary, arguments_, childEnvironment) => {
                    captured.push({ args: arguments_, env: childEnvironment });
                    return 0;
                }
            }
        );

        assert.equal(result, 0);
        assert.equal(captured.length, 1);
        const call = captured[0];
        assert.ok(call);
        assert.ok(call.args.includes("features.shell_tool=false"));
        assert.ok(call.args.includes("agents.enabled=false"));
        assert.ok(call.args.includes("features.multi_agent=false"));
        assert.ok(call.args.includes('web_search="disabled"'));
        assert.equal(
            call.args.some((argument) => argument.startsWith("tools.view_image=")),
            false,
            "do not pass unsupported view_image configuration to Codex"
        );
        assert.ok(call.args.includes('shell_environment_policy.inherit="none"'));
        assert.ok(call.args.includes("mcp_servers.lsp.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.codex_app.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.unexpected.enabled=false"));
        assert.ok(call.args.includes('plugins."codex-app-tools@openai-bundled".enabled=false'));
        assert.ok(call.args.includes('plugins."unexpected-plugin@marketplace".enabled=false'));
        assert.ok(call.args.includes("skills.include_instructions=false"));
        assert.ok(call.args.includes("skills.bundled.enabled=false"));
        const skillsOverride = call.args.find((argument) => argument.startsWith("skills.config="));
        assert.ok(skillsOverride);
        const skills = (parseToml(skillsOverride) as { skills: { config: Array<{ name: string; enabled: boolean }> } }).skills.config;
        assert.deepEqual(
            skills.filter((skill) => skill.enabled).map((skill) => skill.name),
            ["playtest-analysis"]
        );
        assert.ok(skills.some((skill) => skill.name === "orchestration" && !skill.enabled));
        assert.equal(existsSync(join(isolatedCodexHome, "agents")), false, "the isolated profile carries no role files");
        assert.equal(readFileSync(join(isolatedCodexHome, "AGENTS.md"), "utf8"), "# AutoDev agent baseline\n");
        assert.ok(call.args.includes("mcp_servers.playtest.enabled=true"));
        const enabledTools = roleSubagent("playtest-analyst", repositoryRoot).mcp.playtest?.tools;
        assert.ok(call.args.includes(`mcp_servers.playtest.enabled_tools=${JSON.stringify(enabledTools)}`));
        assert.ok(
            call.args.some(
                (argument) => argument.startsWith("mcp_servers.playtest.env_vars=") && argument.includes("AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS")
            ),
            "the analyst MCP must receive the Runtime-bound selection allowlist"
        );
        assert.equal(call.env.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(call.env.AUTODEV_OPENLIT_USAGE_TOKEN, undefined);
        assert.equal(call.env.OPENAI_API_KEY, undefined);
        assert.equal(call.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined);
        assert.equal(call.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR, undefined);
        assert.equal(call.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE, undefined);
        assert.equal(call.env.AUTODEV_CONTROL_API_BASE_URL, undefined);
        assert.equal(
            call.env.CODEX_PROJECT_ROOT,
            join(f.root, "workspace"),
            "Code Mode workspace attribution must remain the private empty directory, not the caller's source/game project"
        );
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("analyst provider run enforces its role tool, skill, MCP, and environment policy", async () => {
    const f = fixture();
    try {
        writeFileSync(
            join(f.root, ".codex", "config.toml"),
            [
                "[mcp_servers.lsp]",
                "enabled = true",
                "[mcp_servers.playtest]",
                "enabled = false",
                'command = "/fixture/bin/bash"',
                'args = ["-lc", "exec /fixture/hooks/run-autodev-mcp.sh playtest"]',
                "[mcp_servers.codex_app]",
                "enabled = true",
                "[mcp_servers.unexpected]",
                "enabled = true"
            ].join("\n") + "\n"
        );
        writeFileSync(
            join(f.root, ".codex", ".env"),
            [
                "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=file-runner-secret",
                "AUTODEV_OPENLIT_USAGE_TOKEN=file-usage-secret",
                "GITHUB_TOKEN=file-github-secret"
            ].join("\n") + "\n"
        );
        const calls: Array<{ args: string[]; environment: NodeJS.ProcessEnv }> = [];
        const childEnvironment: NodeJS.ProcessEnv = {
            ...f.env,
            AUTODEV_PLAYTEST_ANALYSIS_MODE: "1",
            AUTODEV_PLAYTEST_ANALYST_HOME: join(f.root, "analyst-home"),
            AUTODEV_PLAYTEST_ANALYST_CODEX_HOME: join(f.root, "analyst-home", ".codex"),
            AUTODEV_CONTROL_API_TOKEN: "runtime-control-secret",
            AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "analyst-scoped-secret",
            AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN: "duplicate-analyst-secret",
            AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
            AUTODEV_PLAYTEST_CONTROL_API_ROLE: "playtest-analyst",
            AUTODEV_PLAYTEST_ROLE: "playtest-analyst",
            AUTODEV_PLAYTEST_WORKSPACE_ID: "owner/game",
            AUTODEV_PLAYTEST_ACTOR_ID: "control-api:actor",
            AUTODEV_PLAYTEST_TASK_ID: "analysis-task",
            AUTODEV_PLAYTEST_RUN_ID: "analysis-run",
            AUTODEV_PLAYTEST_ANALYSIS_ID: "analysis-123",
            AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: JSON.stringify(["episode-1"]),
            AUTODEV_PLAYTEST_REPOSITORY_ROOT: repositoryRoot,
            AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4101",
            AUTODEV_OPENLIT_USAGE_TOKEN: "runtime-usage-secret",
            AUTODEV_GITHUB_TOKEN: "runtime-github-secret",
            OPENAI_API_KEY: "runtime-provider-secret"
        };

        await runProviderAgent(
            ["--role", "playtest-analyst", "--cwd", join(f.root, "workspace"), "--prompt", "Review only the explicitly selected packets."],
            childEnvironment,
            {
                runCodex: (_binary, arguments_, environment) => {
                    calls.push({ args: arguments_, environment });
                    return 0;
                }
            }
        );

        assert.equal(calls.length, 1);
        const call = calls[0];
        assert.ok(call);
        assert.ok(call.args.includes("features.shell_tool=false"));
        assert.ok(call.args.includes("agents.enabled=false"));
        assert.ok(call.args.includes("features.multi_agent=false"));
        assert.ok(call.args.includes('web_search="disabled"'));
        assert.equal(
            call.args.some((argument) => argument.startsWith("tools.view_image=")),
            false,
            "do not pass unsupported view_image configuration to Codex"
        );
        assert.ok(call.args.includes('shell_environment_policy.inherit="none"'));
        assert.ok(call.args.includes("mcp_servers.lsp.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.codex_app.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.unexpected.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.playtest.enabled=true"));
        const enabledTools = roleSubagent("playtest-analyst", repositoryRoot).mcp.playtest?.tools;
        assert.ok(call.args.includes(`mcp_servers.playtest.enabled_tools=${JSON.stringify(enabledTools)}`));
        // The playtest server must keep the launch keys the Runtime installed for
        // it. That launcher binds the trusted Playtesting session context to the
        // server process; a direct `mcp-main.ts` spawn has no session context, so
        // the server's guard rejects the request and the analyst ends up with no
        // Playtesting tools at all.
        assert.ok(call.args.includes('mcp_servers.playtest.command="/fixture/bin/bash"'));
        assert.ok(call.args.includes('mcp_servers.playtest.args=["-lc","exec /fixture/hooks/run-autodev-mcp.sh playtest"]'));
        assert.ok(call.args.includes("mcp_servers.playtest.startup_timeout_sec=60"));
        assert.equal(
            call.args.some((argument) => argument.startsWith("mcp_servers.playtest.args=") && argument.includes("mcp-main.ts")),
            false,
            "the analyst must not spawn the Playtesting MCP server outside its launcher"
        );
        assert.equal(call.environment.AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS, JSON.stringify(["episode-1"]));
        assert.equal(call.environment.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(call.environment.AUTODEV_OPENLIT_USAGE_TOKEN, undefined);
        assert.equal(call.environment.AUTODEV_GITHUB_TOKEN, undefined);
        assert.equal(call.environment.OPENAI_API_KEY, undefined);
        assert.equal(call.environment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined);
        assert.equal(call.environment.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN, undefined);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("argument parsing accepts the bounded playtester role", () => {
    const f = fixture();
    try {
        const options = parseProviderAgentArguments(
            ["--role", "playtester", "--cwd", join(f.root, "workspace"), "--prompt", "Run the approved session.", "--check"],
            f.env
        );
        assert.equal(options.role, "playtester");
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("the browser-tester role subagent declares its exact read-only MCP contract", () => {
    const role = roleSubagent("browser-tester", repositoryRoot);
    assert.equal(role.readOnly, true);
    assert.equal(role.shell, false);
    assert.equal(role.hooks, false);
    assert.equal(role.webResearch, undefined);
    assert.equal(role.mcp.playwright?.approval, "approve");
    assert.deepEqual(role.mcp.playwright?.tools, BROWSER_TESTER_TOOL_ALLOWLIST);
    assert.deepEqual(role.mcp.playwright?.envVars, BROWSER_TESTER_MCP_ENV_ALLOWLIST);
});

test("browser-tester provider run injects only its bounded Playwright MCP and strips unrelated credentials", async () => {
    const f = fixture();
    try {
        writeFileSync(
            join(f.root, ".codex", "config.toml"),
            [
                "[mcp_servers.lsp]",
                "enabled = true",
                "[mcp_servers.playwright]",
                "enabled = false",
                "[mcp_servers.playtest]",
                "enabled = false",
                'command = "bash"',
                'args = ["-lc", "exec \\"${CODEX_HOME:-$HOME/.codex}/hooks/run-autodev-mcp.sh\\" playtest"]',
                "[mcp_servers.codex_app]",
                "enabled = true",
                "[mcp_servers.unexpected]",
                "enabled = true"
            ].join("\n") + "\n"
        );
        const credentialFile = join(f.root, "browser-provider.env");
        writeFileSync(
            credentialFile,
            [
                "AUTODEV_CONTROL_API_TOKEN=general-secret",
                "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=runner-secret",
                "OPENAI_API_KEY=provider-secret",
                "AUTODEV_MEMORY_DATABASE_URL=memory-secret"
            ].join("\n") + "\n"
        );
        const calls: Array<{ args: string[]; environment: NodeJS.ProcessEnv }> = [];
        const result = await runProviderAgent(
            [
                "--role",
                "browser-tester",
                "--cwd",
                join(f.root, "workspace"),
                "--prompt",
                "Inspect the authorized rendered UI without changing state."
            ],
            { ...f.env, CODEX_ENV_FILE: credentialFile },
            {
                runCodex: (_binary, arguments_, environment) => {
                    calls.push({ args: arguments_, environment });
                    return 0;
                }
            }
        );

        assert.equal(result, 0);
        assert.equal(calls.length, 1);
        const call = calls[0];
        assert.ok(call);
        for (const disabled of ["lsp", "playtest", "codex_app", "unexpected"]) assert.ok(call.args.includes(`mcp_servers.${disabled}.enabled=false`));
        assert.ok(call.args.includes("mcp_servers.playwright.enabled=true"));
        assert.ok(call.args.includes("features.shell_tool=false"));
        assert.ok(call.args.includes("agents.enabled=false"));
        assert.ok(call.args.includes("features.multi_agent=false"));
        assert.ok(call.args.includes('web_search="disabled"'));
        const toolsArgument = call.args.find((argument) => argument.startsWith("mcp_servers.playwright.enabled_tools="));
        assert.ok(toolsArgument);
        const tools = parseToml(toolsArgument) as {
            mcp_servers: { playwright: { enabled_tools: string[] } };
        };
        assert.deepEqual(tools.mcp_servers.playwright.enabled_tools, BROWSER_TESTER_TOOL_ALLOWLIST);
        const environmentVariablesArgument = call.args.find((argument) => argument.startsWith("mcp_servers.playwright.env_vars="));
        assert.ok(environmentVariablesArgument);
        const environmentVariables = parseToml(environmentVariablesArgument) as {
            mcp_servers: { playwright: { env_vars: string[] } };
        };
        assert.deepEqual(environmentVariables.mcp_servers.playwright.env_vars, BROWSER_TESTER_MCP_ENV_ALLOWLIST);
        // The browser reaches its backend through the shared gateway, so the
        // role does not replace the base configuration's launch with one of
        // its own.
        assert.equal(
            call.args.some((argument) => argument.startsWith("mcp_servers.playwright.command=")),
            false
        );
        assert.equal(
            call.args.some((argument) => argument.startsWith("mcp_servers.playwright.args=")),
            false
        );
        assert.equal(call.environment.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(call.environment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined);
        assert.equal(call.environment.OPENAI_API_KEY, undefined);
        assert.equal(call.environment.AUTODEV_MEMORY_DATABASE_URL, undefined);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("the playtester role subagent declares its exact read-only MCP contract", () => {
    const role = roleSubagent("playtester", repositoryRoot);
    assert.equal(role.readOnly, true);
    assert.equal(role.shell, false);
    assert.equal(role.hooks, false);
    assert.equal(role.webResearch, undefined);
    assert.deepEqual(Object.keys(role.mcp), ["playtest"]);
    assert.equal(role.mcp.playtest?.approval, "approve");
    assert.deepEqual(role.mcp.playtest?.tools, PLAYTESTER_TOOL_ALLOWLIST);
    assert.deepEqual(role.mcp.playtest?.envVars, PLAYTESTER_MCP_ENV_ALLOWLIST);
    const runnerEnvironment = new Set<string>(role.mcp.playtest?.envVars);
    assert.equal(runnerEnvironment.has("AUTODEV_CONTROL_API_TOKEN"), false);
    assert.equal(runnerEnvironment.has("OPENAI_API_KEY"), false);
});

test("playtester provider run enables only the exact episode-tool Playtesting MCP override and disables unrelated servers", async () => {
    const f = fixture();
    try {
        writeFileSync(
            join(f.root, ".codex", "config.toml"),
            [
                "[mcp_servers.lsp]",
                "enabled = true",
                "[mcp_servers.playtest]",
                "enabled = false",
                "args = []",
                "[mcp_servers.codex_app]",
                "enabled = true",
                "[mcp_servers.unexpected]",
                "enabled = true"
            ].join("\n") + "\n"
        );
        const calls: Array<{ args: string[]; environment: NodeJS.ProcessEnv }> = [];
        const environment = playtesterEnvironment(f);

        const result = await runProviderAgent(
            ["--role", "playtester", "--cwd", join(f.root, "workspace"), "--prompt", "Run only the approved session."],
            environment,
            {
                runCodex: (_binary, arguments_, processEnvironment) => {
                    calls.push({ args: arguments_, environment: processEnvironment });
                    return 0;
                }
            }
        );

        assert.equal(result, 0);
        assert.equal(calls.length, 1);
        const call = calls[0];
        assert.ok(call);
        assert.ok(call.args.includes("features.shell_tool=false"));
        assert.ok(call.args.includes('web_search="disabled"'));
        assert.ok(call.args.includes("mcp_servers.lsp.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.codex_app.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.unexpected.enabled=false"));
        assert.ok(call.args.includes("mcp_servers.playtest.enabled=true"));
        assert.ok(call.args.includes('mcp_servers.playtest.command="bash"'));
        const fallbackArguments = ["-lc", 'exec "${CODEX_HOME:-$HOME/.codex}/hooks/run-autodev-mcp.sh" playtest'];
        assert.ok(call.args.includes(`mcp_servers.playtest.args=${JSON.stringify(fallbackArguments)}`));
        assert.ok(call.args.includes("mcp_servers.playtest.startup_timeout_sec=60"));
        assert.ok(call.args.includes('mcp_servers.playtest.default_tools_approval_mode="approve"'));
        const enabledToolsArgument = call.args.find((argument) => argument.startsWith("mcp_servers.playtest.enabled_tools="));
        assert.ok(enabledToolsArgument);
        const enabledTools = parseToml(enabledToolsArgument) as {
            mcp_servers: { playtest: { enabled_tools: string[] } };
        };
        assert.deepEqual(enabledTools.mcp_servers.playtest.enabled_tools, PLAYTESTER_TOOL_ALLOWLIST);
        assert.ok(
            ["playtest.prepareReview", "playtest.submitDiscoveryReview"].every(
                (analystOnlyTool) => !enabledTools.mcp_servers.playtest.enabled_tools.includes(analystOnlyTool)
            ),
            "the player must never receive analyst-only review/write tools"
        );
        const environmentVariablesArgument = call.args.find((argument) => argument.startsWith("mcp_servers.playtest.env_vars="));
        assert.ok(environmentVariablesArgument);
        const environmentVariables = parseToml(environmentVariablesArgument) as {
            mcp_servers: { playtest: { env_vars: string[] } };
        };
        assert.deepEqual(environmentVariables.mcp_servers.playtest.env_vars, PLAYTESTER_MCP_ENV_ALLOWLIST);
        assert.equal(
            environmentVariables.mcp_servers.playtest.env_vars.includes("AUTODEV_CONTROL_API_TOKEN"),
            false,
            "the player must never receive the general Control API token"
        );
        assert.equal(
            environmentVariables.mcp_servers.playtest.env_vars.includes("OPENAI_API_KEY"),
            false,
            "the player must never receive provider API keys"
        );
        assert.equal(call.environment.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(call.environment.AUTODEV_MEMORY_DATABASE_URL, undefined);
        assert.equal(
            call.args.some((argument) => argument.startsWith("mcp_servers.autodev_memory.")),
            false,
            "the playtester must not receive the source-writing Memory MCP"
        );
        assert.equal(call.environment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined, "the player never holds a Playtesting service credential");
        assert.equal(call.environment.AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE, environment.AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("the run owner's player dispatch is the bounded playtester run, assembled without calling a provider", async () => {
    const f = fixture();
    try {
        const base = playtesterEnvironment(f);
        const capabilityFile = base.AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE!;
        const dispatch = playtestPlayerDispatch({
            episode: {
                workspaceId: "fixture/game",
                batchId: "batch-1",
                episodeId: "episode-1",
                persona: "first-time-player",
                areasOfFocus: null,
                sourceKind: "snapshot",
                capability: "episode-capability-fixture",
                timeoutMs: 60_000
            },
            workspace: join(f.root, "workspace"),
            capabilityFile,
            environment: { ...base, ANTHROPIC_API_KEY: "runtime-provider-secret", GITHUB_TOKEN: "runtime-github-secret" },
            configRoot: repositoryRoot
        });
        assert.equal(dispatch.command, process.execPath);
        assert.match(dispatch.arguments[0]!, /cli[\\/]provider-agent\.ts$/u);
        assert.deepEqual(dispatch.arguments.slice(1, 5), ["--role", "playtester", "--cwd", join(f.root, "workspace")]);
        assert.equal(dispatch.arguments[5], "--prompt");
        assert.match(dispatch.arguments[6]!, /first-time player/u);
        assert.equal(
            dispatch.arguments.join(" ").includes("episode-capability-fixture"),
            false,
            "the capability is passed in a private file, never on the command line"
        );
        const names = Object.keys(dispatch.environment);
        const allowed = new Set<string>([
            ...PLAYER_PROCESS_ENVIRONMENT_VARIABLES,
            "AUTODEV_REPO_ROOT",
            "AUTODEV_CONFIGURATION_ROOT",
            "AUTODEV_PLAYTEST_ROLE",
            "AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE",
            "AUTODEV_CONTROL_API_BASE_URL",
            "AUTODEV_MEMORY_MODE"
        ]);
        assert.deepEqual(
            names.filter((name) => !allowed.has(name) && !name.startsWith("OTEL_")),
            []
        );
        for (const secret of [
            "AUTODEV_CONTROL_API_TOKEN",
            "AUTODEV_PLAYTEST_CONTROL_API_TOKEN",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GITHUB_TOKEN",
            "AUTODEV_MEMORY_DATABASE_URL"
        ]) {
            assert.equal(dispatch.environment[secret], undefined, secret);
        }
        assert.equal(dispatch.environment.AUTODEV_PLAYTEST_ROLE, "playtester");
        assert.equal(dispatch.environment.AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE, capabilityFile);
        assert.equal(dispatch.environment.AUTODEV_CONTROL_API_BASE_URL, "http://127.0.0.1:4101");

        // The provider-agent that command starts runs the playtester role with
        // only the episode's MCP tools. Codex itself is replaced.
        const calls: Array<{ args: string[]; environment: NodeJS.ProcessEnv }> = [];
        const result = await runProviderAgent(dispatch.arguments.slice(1), dispatch.environment, {
            runCodex: (_binary, arguments_, processEnvironment) => {
                calls.push({ args: arguments_, environment: processEnvironment });
                return 0;
            }
        });
        assert.equal(result, 0);
        const [call] = calls;
        assert.ok(call);
        assert.ok(call.args.includes("features.shell_tool=false"));
        assert.ok(call.args.includes("mcp_servers.playtest.enabled=true"));
        const enabledToolsArgument = call.args.find((argument) => argument.startsWith("mcp_servers.playtest.enabled_tools="));
        assert.ok(enabledToolsArgument);
        const enabledTools = parseToml(enabledToolsArgument) as { mcp_servers: { playtest: { enabled_tools: string[] } } };
        assert.deepEqual(enabledTools.mcp_servers.playtest.enabled_tools, PLAYTESTER_TOOL_ALLOWLIST);
        assert.equal(call.environment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN, undefined);
        assert.equal(call.environment.OPENAI_API_KEY, undefined);
        assert.equal(call.environment.AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE, capabilityFile);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("playtester dispatch fails closed without the episode capability Runtime opened", async () => {
    const f = fixture();
    try {
        writeFileSync(join(f.root, ".codex", "config.toml"), "");
        const calls: unknown[] = [];
        await assert.rejects(
            () =>
                runProviderAgent(["--role", "playtester", "--cwd", join(f.root, "workspace"), "--prompt", "Run only the approved session."], f.env, {
                    runCodex: (_binary, arguments_, environment) => {
                        calls.push({ args: arguments_, environment });
                        return 0;
                    }
                }),
            /episode capability Runtime opened/u
        );
        assert.equal(calls.length, 0);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("bounded role dispatch fails closed when the role subagent is not bounded", async () => {
    const f = fixture();
    try {
        // A checkout whose playtester declaration grants a shell.
        const checkout = join(f.root, "checkout");
        const subagents = join(checkout, ".rulesync", "subagents");
        mkdirSync(join(checkout, "runtime"), { recursive: true });
        mkdirSync(subagents, { recursive: true });
        writeFileSync(join(checkout, "runtime", "package.json"), "{}\n");
        const declaration = readFileSync(join(repositoryRoot, ".rulesync", "subagents", "playtester.md"), "utf8");
        assert.match(declaration, /^ {2}shell: false$/mu);
        writeFileSync(join(subagents, "playtester.md"), declaration.replace(/^ {2}shell: false$/mu, "  shell: true"));
        writeFileSync(join(f.root, ".codex", "config.toml"), "");
        const calls: unknown[] = [];
        await assert.rejects(
            () =>
                runProviderAgent(
                    ["--role", "playtester", "--cwd", join(f.root, "workspace"), "--prompt", "Run only the approved session."],
                    { ...playtesterEnvironment(f), AUTODEV_REPO_ROOT: checkout },
                    {
                        runCodex: (_binary, arguments_, environment) => {
                            calls.push({ args: arguments_, environment });
                            return 0;
                        }
                    }
                ),
            /The playtester role must be read-only, shell- and hook-disabled/u
        );
        assert.equal(calls.length, 0);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("provider-agent forwards Runtime termination to Codex and waits for its exit", () => {
    const modulePath = fileURLToPath(new URL("../../runtime/src/cli/provider-agent.ts", import.meta.url));
    const moduleUrl = pathToFileURL(modulePath).href;
    const script = [
        `import { runCodex } from ${JSON.stringify(moduleUrl)};`,
        "const result = runCodex(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.env, false);",
        "setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50);",
        "process.stdout.write(String(await result));"
    ].join("\n");
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
    assert.equal(output, "143");
});

test("[host] provider-agent retains ownership through repeated termination signals until Codex exits", () => {
    const modulePath = fileURLToPath(new URL("../../runtime/src/cli/provider-agent.ts", import.meta.url));
    const moduleUrl = pathToFileURL(modulePath).href;
    // The child signals the launcher (not its detached supervisor) after
    // installing its handler, then repeats the signal while flushing output.
    // The real process-tree launch gate requires native host observation.
    const childScript = [
        "const keepAlive = setInterval(() => {}, 1000);",
        "process.once('SIGTERM', () => {",
        "    process.kill(Number(process.argv[1]), 'SIGTERM');",
        String.raw`    setTimeout(() => { clearInterval(keepAlive); process.stdout.write('child settled\n'); }, 150);`,
        "});",
        "process.kill(Number(process.argv[1]), 'SIGTERM');"
    ].join("\n");
    const script = [
        `import { runCodex } from ${JSON.stringify(moduleUrl)};`,
        `const result = await runCodex(process.execPath, ['-e', ${JSON.stringify(childScript)}, String(process.pid)], process.env, false);`,
        "process.stdout.write(String(result));"
    ].join("\n");
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
    assert.equal(output, "child settled\n143");
});

test("provider agent rejects obsolete provider selection and invalid roles", () => {
    const f = fixture();
    try {
        assert.throws(() => parseProviderAgentArguments(["--provider", "claude"], f.env), /obsolete/);
        assert.throws(() => parseProviderAgentArguments(["--role", "unknown"], f.env), /Unsupported role/);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("provider-agent help is a successful typed CLI path", () => {
    const module = fileURLToPath(new URL("../../runtime/src/cli/provider-agent.ts", import.meta.url));
    const output = execFileSync(process.execPath, [module, "--help"], {
        encoding: "utf8"
    });
    assert.match(output, /Usage: run-provider-agent\.sh/);
});

test("[host] the provider agent never carries a remote MCP credential into the model process", async () => {
    const f = fixture();
    try {
        const promptFile = join(f.root, "prompt.txt");
        writeFileSync(promptFile, "check library docs");
        const credentialFile = join(f.root, "provider.env");
        writeFileSync(
            credentialFile,
            [
                "MINIMAX_API_KEY=minimax-from-file",
                "CONTEXT7_API_KEY=ctx7-from-file",
                "GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY=google-from-file",
                "AUTODEV_CHATGPT_TUNNEL_API_KEY=tunnel-from-file"
            ].join("\n") + "\n",
            { mode: 0o600 }
        );
        const calls: Array<{ env: NodeJS.ProcessEnv }> = [];
        const dependencies: ProviderAgentDependencies = {
            runCodex: (_binary, _arguments, runtimeEnvironment) => {
                calls.push({ env: runtimeEnvironment });
                return 0;
            }
        };
        const baseEnvironment: NodeJS.ProcessEnv = {
            ...f.env,
            MINIMAX_API_KEY: undefined,
            CONTEXT7_API_KEY: undefined,
            GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY: undefined,
            AUTODEV_CHATGPT_TUNNEL_API_KEY: undefined,
            CODEX_ENV_FILE: credentialFile
        };
        assert.equal(
            await runProviderAgent(
                ["--role", "docs-researcher", "--cwd", join(f.root, "workspace"), "--prompt-file", promptFile],
                baseEnvironment,
                dependencies
            ),
            0
        );
        // The shared gateway resolves the remote servers' credentials in its
        // own environment. A model process never holds one, even for the role
        // whose contract grants that server.
        assert.equal(calls[0]?.env.CONTEXT7_API_KEY, undefined);
        assert.equal(calls[0]?.env.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY, undefined);
        assert.equal(calls[0]?.env.MINIMAX_API_KEY, undefined);
        assert.equal(calls[0]?.env.AUTODEV_CHATGPT_TUNNEL_API_KEY, undefined);

        if (process.platform === "darwin") {
            const keychain = join(f.root, "provider-agent.keychain-db");
            execFileSync("/usr/bin/security", ["create-keychain", "-p", "test-pass", keychain]);
            execFileSync("/usr/bin/security", ["unlock-keychain", "-p", "test-pass", keychain]);
            writeFileSync(credentialFile, "# Provider secrets live in the Keychain.\n", {
                mode: 0o600
            });
            const kcEnvironment: NodeJS.ProcessEnv = {
                ...baseEnvironment,
                USER: "autodev-tester",
                AUTODEV_DISABLE_KEYCHAIN: "0",
                AUTODEV_KEYCHAIN_FILE: keychain
            };
            writeKeychainSecret("MINIMAX_API_KEY", "minimax-from-keychain", kcEnvironment);
            writeKeychainSecret("CONTEXT7_API_KEY", "ctx7-from-keychain", kcEnvironment);
            writeKeychainSecret("AUTODEV_CHATGPT_TUNNEL_API_KEY", "tunnel-from-keychain", kcEnvironment);
            assert.equal(
                await runProviderAgent(
                    ["--role", "docs-researcher", "--cwd", join(f.root, "workspace"), "--prompt-file", promptFile],
                    kcEnvironment,
                    dependencies
                ),
                0
            );
            assert.equal(calls[1]?.env.CONTEXT7_API_KEY, undefined);
            assert.equal(calls[1]?.env.MINIMAX_API_KEY, undefined);
            assert.equal(calls[1]?.env.AUTODEV_CHATGPT_TUNNEL_API_KEY, undefined);

            // An explicit override in the environment does not reach the model
            // process either.
            assert.equal(
                await runProviderAgent(
                    ["--role", "docs-researcher", "--cwd", join(f.root, "workspace"), "--prompt-file", promptFile],
                    { ...kcEnvironment, CONTEXT7_API_KEY: "ctx7-explicit-override" },
                    dependencies
                ),
                0
            );
            assert.equal(calls[2]?.env.CONTEXT7_API_KEY, undefined);
        }
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("standalone role launch obtains the authoritative model and shares worker capacity", async () => {
    const f = fixture();
    const socketPath = routerSharedStateSocketPath(ingressControlSocketPath(f.env.CODEX_HOME!));
    const socketDirectory = dirname(socketPath);
    mkdirSync(socketDirectory, { recursive: true, mode: 0o700 });
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => join(f.root, "router-state.json"),
        isActiveGeneration: (id) => id === "fixture-worker"
    });
    const worker = new SharedRouterStateClient({
        socketPath,
        generationId: "fixture-worker",
        onSync: () => {}
    });
    const argv = ["--role", "smart", "--cwd", join(f.root, "workspace"), "--prompt", "PONG"];
    let calls = 0;
    const run = () =>
        runProviderAgentImpl(
            argv,
            {
                ...f.env,
                AUTODEV_ROUTER_SHARED_STATE_SOCKET: socketPath,
                AUTODEV_ROUTER_WORKER_GENERATION: "fixture-worker"
            },
            {
                runCodex: async (_binary, arguments_, environment) => {
                    calls += 1;
                    assert.equal(arguments_[arguments_.indexOf("--model") + 1], "gpt-6-luna");
                    assert.ok(arguments_.includes('model_reasoning_effort="low"'));
                    assert.equal(environment.AUTODEV_ROUTER_SHARED_STATE_SOCKET, undefined);
                    assert.equal(environment.AUTODEV_ROUTER_WORKER_GENERATION, undefined);
                    assert.deepEqual(
                        await worker.call("reserve_managed_turn", {
                            id: randomUUID(),
                            role: "worker",
                            pid: process.pid,
                            provider: "codex",
                            model: "gpt-6-luna",
                            subject: "other",
                            sessionId: "other"
                        }),
                        { reason: "agent_limit_across_sessions" }
                    );
                    return 0;
                }
            }
        );
    try {
        await seedMatureNativeEvidence(join(f.root, "router-state.json"));
        await server.listen();
        await worker.connectAndSync();
        await worker.call("patch_routing_policy", {
            routingPolicy: {
                roleAssignments: {
                    codex: {
                        subagent: {
                            priority: 1,
                            model: "gpt-6-luna",
                            reasoningEffort: "low"
                        }
                    }
                },
                providerLimits: { codex: { perSession: null, acrossSessions: 1 } },
                disabledProviders: ["codex"]
            }
        });
        await assert.rejects(run(), /Canonical Router allocation unavailable/u);
        assert.equal(calls, 0);
        await worker.call("patch_routing_policy", {
            routingPolicy: { disabledProviders: [] }
        });
        assert.equal(await run(), 0);
        assert.equal(calls, 1);
        const id = randomUUID();
        const reservation = await worker.call("reserve_managed_turn", {
            id,
            role: "worker",
            pid: process.pid,
            provider: "codex",
            model: "gpt-6-luna",
            subject: "other",
            sessionId: "other"
        });
        assert.ok(reservation && typeof reservation === "object" && "reason" in reservation && "receiptPath" in reservation);
        assert.equal(reservation.reason, null);
        assert.ok(typeof reservation.receiptPath === "string");
        const fd = openManagedTurnReceipt(reservation.receiptPath, id);
        try {
            authorizeManagedTurnReceipt(fd);
            await assert.rejects(run(), /agent_limit_across_sessions/u);
            assert.equal(calls, 1);
            settleManagedTurnReceipt(fd, true);
        } finally {
            closeSync(fd);
        }
        assert.deepEqual(await worker.call("release_managed_turn", { id }), { ok: true });

        const now = Date.now();
        await worker.applyCooldownDelta({
            cooldowns: {
                upsert: {
                    codex: {
                        kind: "hard",
                        failureClass: "quota_exhausted",
                        since: now,
                        until: now + 60_000,
                        resetsAt: new Date(now + 60_000).toISOString()
                    }
                },
                remove: []
            },
            modelCooldowns: { upsert: {}, remove: [] },
            probeCooldowns: { upsert: {}, remove: [] },
            failureStreaks: { upsert: {}, remove: [] },
            probeStreaks: { upsert: {}, remove: [] }
        });
        await assert.rejects(run(), /cooling down/u);
        assert.equal(calls, 1);
        await worker.call("reset_concurrency_telemetry", {});
        const analyst = analystDispatchFixture(f);
        let analystCalls = 0;
        assert.equal(
            await runProviderAgentImpl(analyst.arguments_, analyst.environment, {
                runCodex: (_binary, arguments_, environment) => {
                    analystCalls += 1;
                    assert.equal(arguments_[arguments_.indexOf("--model") + 1], "gpt-6-luna");
                    assert.notEqual(environment.CODEX_HOME, analyst.sourceCodexHome);
                    assert.equal(environment.AUTODEV_ROUTER_SHARED_STATE_SOCKET, undefined);
                    return 0;
                }
            }),
            0
        );
        assert.equal(analystCalls, 1);

        const standalone = new SharedRouterStateClient({
            socketPath,
            generationId: "fixture-standalone",
            clientKind: "standalone-allocation",
            onSync: () => {}
        });
        try {
            await standalone.connectAndSync();
            await assert.rejects(
                standalone.call("patch_routing_policy", {
                    routingPolicy: { disabledProviders: ["codex"] }
                }),
                /cannot mutate Router state/u
            );
            await assert.rejects(standalone.call("hello", { generationId: "fixture-worker" }), /cannot mutate Router state/u);
            await assert.rejects(
                standalone.call("reserve_managed_turn", {
                    id: "unapproved",
                    role: "worker",
                    provider: "codex",
                    model: "gpt-6-luna",
                    subject: "other",
                    sessionId: "other"
                }),
                /cannot mutate Router state/u
            );
            const granted = (await standalone.call("reserve_specialized_turn", {
                role: "smart",
                subject: "standalone",
                sessionId: "standalone"
            })) as { id: string };
            assert.deepEqual(await worker.call("release_managed_turn", { id: granted.id }), { ok: false });
            assert.deepEqual(await standalone.call("release_managed_turn", { id: granted.id }), { ok: true });
        } finally {
            standalone.close();
        }
    } finally {
        worker.close();
        await server.close();
        rmSync(socketDirectory, { recursive: true, force: true });
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("a lost specialized allocation release acknowledgement does not turn a completed execution into a retry", async () => {
    const f = fixture();
    try {
        let calls = 0;
        let releases = 0;
        const result = await runProviderAgent(["--role", "smart", "--cwd", join(f.root, "workspace"), "--prompt", "do the task"], f.env, {
            allocate: async () => ({
                model: "gpt-6-sol",
                reasoningEffort: "high",
                signal: new AbortController().signal,
                release: async () => {
                    releases += 1;
                    throw new Error("release acknowledgement lost");
                }
            }),
            runCodex: () => {
                calls += 1;
                return 0;
            }
        });
        assert.equal(result, 0);
        assert.equal(calls, 1);
        assert.equal(releases, 1);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
