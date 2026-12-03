import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import {
    ConfigError,
    parseArgs,
    renderAgentDirectory,
    renderExecutionContract,
    requiredArg,
    runBridgeMcpCatalogue,
    runExecutionContract
} from "@simulatorlife/autodev-runtime/config";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { requireSupportedNodeRuntime } from "../config/node-runtime.ts";
import { unsupportedChoice } from "./command-choice.ts";
import { runDiagnosticsCommand } from "./diagnostics.ts";
import {
    dispatchGatewayCommand,
    EXTERNAL_SUBCOMMAND_USAGE,
    EXTERNAL_SUBCOMMANDS,
    GATEWAY_COMMANDS,
    type GatewayCommandBackend,
    GOAL_TABS_SUBCOMMAND_USAGE,
    GOAL_TABS_SUBCOMMANDS,
    GOALS_SUBCOMMAND_USAGE,
    GOALS_SUBCOMMANDS
} from "./gateway.ts";
import { dispatchHookCommand, HOOK_NAMES, type HookCommandBackend } from "./hook.ts";
import { dispatchInstallCommand, type InstallCommandBackend } from "./install.ts";
import { dispatchLeaseCommand, LEASE_SUBCOMMANDS, type LeaseCommandBackend } from "./lease.ts";
import { defaultPlaytestBackend, dispatchPlaytestCommand, type PlaytestCommandBackend, PLAYTESTS_SUBCOMMANDS } from "./playtest.ts";
import { dispatchProviderCommand, PROVIDER_NAMES, type ProviderCommandBackend } from "./provider.ts";
import { dispatchRepositoryCommand, REPO_SUBCOMMANDS, type RepositoryCommandBackend } from "./repository.ts";
import { dispatchRouterCommand, ROUTER_COMMANDS, type RouterCommandBackend } from "./router.ts";
import { dispatchXacpxRecoveryCommand, XACPX_RECOVERY_COMMANDS } from "./xacpx-recovery.ts";

/**
The render vocabulary, owned here and consumed by validation, help, and
errors. The dispatch is a `switch` over these values rather than a narrowing
guard, so this list is what `default` rejects against.
*/
export const RENDER_TARGETS = ["agents", "contract", "mcp"] as const;

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));
const defaults = {
    agents: path.join(repositoryRoot, "agents/roles"),
    prompts: path.join(repositoryRoot, "agents/prompts"),
    mcp: path.join(repositoryRoot, ".rulesync/mcp.jsonc"),
    rootConfig: path.join(repositoryRoot, ".rulesync/mcp.jsonc"),
    contract: path.join(repositoryRoot, "config/execution-contract.json")
};

function assertPath(target: string, label: string): void {
    if (!existsSync(target)) throw new ConfigError(`${label} is missing: ${target}`);
}

function checkRepository(): number {
    requireSupportedNodeRuntime(repositoryRoot);
    for (const [label, target] of [
        ["agent sources", defaults.agents],
        ["prompt sources", defaults.prompts],
        ["execution contract", defaults.contract],
        ["portable configuration", defaults.rootConfig]
    ] as const)
        assertPath(target, label);
    const diffCheck = runCommandSync("git", ["diff", "--check"], {
        cwd: repositoryRoot,
        stdio: "ignore"
    });
    if (diffCheck.status !== 0) {
        throw diffCheck.error ?? new Error("git diff --check failed");
    }
    writeLine(`AutoDev check passed on Node ${process.versions.node}`);
    return 0;
}

function checkRenderedFiles(sourceDirectory: string, promptDirectory: string, outputDirectory: string, mcpSource: string): number {
    if (!existsSync(outputDirectory)) {
        writeErrorLine(`agent render output is missing: ${outputDirectory}`);
        return 1;
    }
    const temporary = mkdtempSync(path.join(outputDirectory, ".autodev-render-check-"));
    try {
        const expected = renderAgentDirectory(sourceDirectory, promptDirectory, temporary, mcpSource);
        for (const source of expected) {
            const target = path.join(outputDirectory, source.slice(temporary.length + 1));
            if (!existsSync(target) || readFileSync(source, "utf8") !== readFileSync(target, "utf8")) {
                writeErrorLine(`agent render drift detected: ${target}`);
                return 1;
            }
        }
        writeLine(`agent render check passed for ${expected.length} role files`);
        return 0;
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

/**
Runs one render target.

Every target `RENDER_TARGETS` declares is handled here, and `default` is the
single place an unusable one is rejected -- including the empty string from
`autodev render` with no target, which is why the command no longer needs a
guard above the switch. Keeping one rejection site means the accepted values
cannot be listed in one message and validated in another.

`tests/cli/command-usage.test.ts` is what holds the three lists together: it
walks the `--help` output and drives every value advertised there through
dispatch, so adding a target to `RENDER_TARGETS` without handling it here
fails the suite instead of silently falling through to `default`.
*/
function renderCommand(kind: string, argv: string[]): number {
    const { values, flags } = parseArgs(argv);
    switch (kind) {
        case "agents": {
            const sourceDirectory = values["source-dir"] ?? defaults.agents;
            const promptDirectory = values["prompt-dir"] ?? defaults.prompts;
            const mcpSource = requiredArg(values, "mcp-source");
            const outputDirectory = requiredArg(values, "output-dir");
            return flags.has("check")
                ? checkRenderedFiles(sourceDirectory, promptDirectory, outputDirectory, mcpSource)
                : (renderAgentDirectory(sourceDirectory, promptDirectory, outputDirectory, mcpSource), 0);
        }
        case "contract": {
            const sourceDirectory = values["source-dir"] ?? defaults.agents;
            const rootConfig = values["root-config"] ?? defaults.rootConfig;
            const contract = values.contract ?? defaults.contract;
            const output = requiredArg(values, "output");
            if (flags.has("check")) {
                const expected = `${JSON.stringify(renderExecutionContract(sourceDirectory, rootConfig, contract), null, 2)}\n`;
                if (!existsSync(output) || readFileSync(output, "utf8") !== expected) {
                    writeErrorLine(`execution contract drift detected: ${output}`);
                    return 1;
                }
                writeLine(`execution contract check passed: ${output}`);
                return 0;
            }
            return runExecutionContract(sourceDirectory, rootConfig, contract, output);
        }
        case "mcp": {
            const source = requiredArg(values, "mcp-source");
            const output = requiredArg(values, "output");
            return runBridgeMcpCatalogue(source, output, flags.has("check"));
        }
        default: {
            throw unsupportedChoice("render target", kind, RENDER_TARGETS);
        }
    }
}

/**
The command families `--help` advertises, in the order it lists them, each
paired with the values its subcommand accepts.

Assembled from the same lists the dispatchers validate against. It used to
be one string literal with the subcommands typed out a second time, so
nothing connected the help to the validators: a command could be advertised
here and rejected there, which is exactly how `render` ended up described as
unimplemented while `--help` listed it. `render`, `router`, `provider`,
`hook`, and `repo` now expand their alternatives automatically, so the two
families whose values were previously undiscoverable -- `provider` and
`hook` -- name what they accept instead of showing a bare `<name>`, and
reading `--help` is enough rather than running a command to fail.
*/
const COMMAND_ROWS: readonly (readonly [string, string])[] = [
    ["check", ""],
    ["render", RENDER_TARGETS.join("|")],
    ["router", ROUTER_COMMANDS.join("|")],
    ["provider", PROVIDER_NAMES.join("|")],
    ["hook", HOOK_NAMES.join("|")],
    ["repo", REPO_SUBCOMMANDS.join("|")],
    ["diagnostics", ""],
    ["playtest", PLAYTESTS_SUBCOMMANDS.join("|")],
    ["install", ""],
    ["lease", LEASE_SUBCOMMANDS.join("|")],
    ["gateway", GATEWAY_COMMANDS.join("|")],
    ["xacpx", XACPX_RECOVERY_COMMANDS.join("|")]
];

const RENDER_ARGUMENTS: Record<(typeof RENDER_TARGETS)[number], { readonly required: string; readonly optional: string }> = {
    agents: {
        required: "--mcp-source <toml> --output-dir <dir>",
        optional: "[--source-dir <dir>] [--prompt-dir <dir>] [--check]"
    },
    contract: {
        required: "--output <file>",
        optional: "[--source-dir <dir>] [--root-config <file>] [--contract <file>] [--check]"
    },
    mcp: {
        required: "--mcp-source <toml> --output <file>",
        optional: "[--check]"
    }
};

function usage(): void {
    writeLine(
        [
            "Usage: pnpm autodev -- <command> [subcommand] [options]",
            "",
            "Commands:",
            ...COMMAND_ROWS.map(([name, choices]) => `  ${name}${choices.length > 0 ? ` ${choices}` : ""}`),
            "",
            'Render target arguments (after "render"):',
            "    Bracketed options are optional; --check verifies generated output.",
            "    --mcp-source expects Codex TOML generated from the RuleSync MCP catalog.",
            ...RENDER_TARGETS.flatMap((target) => {
                const { required, optional } = RENDER_ARGUMENTS[target];
                return [`    ${target} ${required}`, `      ${optional}`];
            }),
            "    Defaults (checkout-relative): --source-dir agents/roles,",
            "      --prompt-dir agents/prompts, --root-config config/config.autodev.toml,",
            "      --contract config/execution-contract.json.",
            "",
            'Lease arguments (after "lease"):',
            "    list",
            "    release <workspace-key> [--force]",
            "      --force releases a lease that cannot be verified as abandoned.",
            "",
            'Gateway arguments (after "gateway"):',
            "    check-tasks, check-tools, check-xacpx",
            ...EXTERNAL_SUBCOMMANDS.map((subcommand) => `    ${EXTERNAL_SUBCOMMAND_USAGE[subcommand]}`),
            ...GOALS_SUBCOMMANDS.map((subcommand) => `    ${GOALS_SUBCOMMAND_USAGE[subcommand]}`),
            ...GOAL_TABS_SUBCOMMANDS.map((subcommand) => `    ${GOAL_TABS_SUBCOMMAND_USAGE[subcommand]}`),
            "",
            'XACPX recovery (after "xacpx"):',
            "    inspect <coordinator-session> <absolute-workspace>",
            "    reconcile <coordinator-session> <absolute-workspace> <checkpoint-digest> <verified-cleanup-evidence>",
            "      Automatically use the exclusive offline journal lease or authenticated live owner.",
            "      Optional -live or -offline suffix forces that recovery path.",
            "      Reconciliation requires independent operator verification.",
            ""
        ].join("\n")
    );
}

export interface CliBackends {
    router?: RouterCommandBackend;
    provider?: ProviderCommandBackend;
    hook?: HookCommandBackend;
    repo?: RepositoryCommandBackend;
    install?: InstallCommandBackend;
    playtest?: PlaytestCommandBackend;
    lease?: LeaseCommandBackend;
    gateway?: GatewayCommandBackend;
}

export function runMain(argv: string[] = process.argv.slice(2), backends: CliBackends = {}): number | Promise<number> {
    // pnpm forwards its argument separator to the script; it is not a command.
    const [command, subcommand, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
    if (!command || command === "--help" || command === "-h") {
        usage();
        return 0;
    }
    if (command === "check") return checkRepository();
    // No `&& subcommand` guard: a family invoked bare must reach its own
    // validation so it can name the values it accepts, rather than falling
    // through to the unknown-command branch below and being reported as a command
    // that does not exist.
    if (command === "render") return renderCommand(subcommand ?? "", rest);
    if (command === "router") {
        if (rest.length > 0) throw new ConfigError("router commands do not accept positional arguments");
        return dispatchRouterCommand(subcommand ?? "", backends.router);
    }
    if (command === "provider") {
        if (rest.length > 0) throw new ConfigError("provider commands do not accept positional arguments");
        return dispatchProviderCommand(subcommand ?? "", backends.provider);
    }
    if (command === "hook") {
        if (rest.length > 0) throw new ConfigError("hook commands do not accept positional arguments");
        return dispatchHookCommand(subcommand ?? "", backends.hook);
    }
    if (command === "repo") {
        return dispatchRepositoryCommand(subcommand ?? "", rest, backends.repo);
    }
    if (command === "playtest") {
        return dispatchPlaytestCommand(subcommand ?? "", rest, backends.playtest ?? defaultPlaytestBackend);
    }
    if (command === "diagnostics") {
        // The session id is positional, so it arrives as the subcommand slot.
        const arguments_ = [subcommand, ...rest].filter((value): value is string => value !== undefined);
        return runDiagnosticsCommand(arguments_);
    }
    if (command === "lease") {
        return dispatchLeaseCommand(subcommand ?? "", rest, backends.lease);
    }
    if (command === "xacpx") {
        return dispatchXacpxRecoveryCommand(subcommand ?? "", rest);
    }
    if (command === "gateway") {
        return dispatchGatewayCommand(subcommand ?? "", rest, backends.gateway);
    }
    if (command === "install") {
        const arguments_ = [subcommand, ...rest].filter((value): value is string => value !== undefined);
        return dispatchInstallCommand(backends.install, arguments_);
    }
    throw unsupportedChoice(
        "command",
        command,
        COMMAND_ROWS.map(([name]) => name)
    );
}

if (isEntryPoint(import.meta.url)) {
    try {
        process.exitCode = await runMain();
    } catch (error) {
        writeErrorLine(`autodev: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 2;
    }
}
