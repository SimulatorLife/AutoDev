import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    ConfigError,
    parseArguments,
    renderExecutionContract,
    requiredArgument,
    runBridgeMcpCatalogue,
    runExecutionContract
} from "@simulatorlife/autodev-runtime/config";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { requireSupportedNodeRuntime } from "../config/node-runtime.ts";
import { createAutoDevelopmentCli } from "../operations/autodev.ts";
import { unsupportedChoice } from "./command-choice.ts";
import { CONFIG_SUBCOMMANDS, dispatchConfigCommand } from "./config.ts";
import { runDiagnosticsCommand } from "./diagnostics.ts";
import {
    CONVERSATIONS_SUBCOMMAND_USAGE,
    CONVERSATIONS_SUBCOMMANDS,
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
import { dispatchQualifyCommand, type QualifyCommandBackend } from "./qualify.ts";
import { dispatchRepositoryCommand, REPO_SUBCOMMANDS, type RepositoryCommandBackend } from "./repository.ts";
import { dispatchRouterCommand, ROUTER_COMMANDS, type RouterCommandBackend } from "./router.ts";
import { dispatchWorkspacesCommand, WORKSPACE_SUBCOMMANDS } from "./workspaces.ts";
import { dispatchXacpxRecoveryCommand, XACPX_RECOVERY_COMMANDS } from "./xacpx-recovery.ts";

/**
The render vocabulary, owned here and consumed by validation, help, and
errors. The dispatch is a `switch` over these values rather than a narrowing
guard, so this list is what `default` rejects against.
*/
export const RENDER_TARGETS = ["contract", "mcp"] as const;

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));
const defaults = {
    subagents: path.join(repositoryRoot, SUBAGENTS_SOURCE),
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
        ["role subagents", defaults.subagents],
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
    const { values, flags } = parseArguments(argv);
    switch (kind) {
        case "contract": {
            const subagentsDirectory = values["subagents-dir"] ?? defaults.subagents;
            const rootConfig = values["root-config"] ?? defaults.rootConfig;
            const contract = values.contract ?? defaults.contract;
            const output = requiredArgument(values, "output");
            if (flags.has("check")) {
                const expected = `${JSON.stringify(renderExecutionContract(subagentsDirectory, rootConfig, contract), null, 2)}\n`;
                if (!existsSync(output) || readFileSync(output, "utf8") !== expected) {
                    writeErrorLine(`execution contract drift detected: ${output}`);
                    return 1;
                }
                writeLine(`execution contract check passed: ${output}`);
                return 0;
            }
            return runExecutionContract(subagentsDirectory, rootConfig, contract, output);
        }
        case "mcp": {
            const source = requiredArgument(values, "mcp-source");
            const output = requiredArgument(values, "output");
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
    ["operations", ""],
    ["config", CONFIG_SUBCOMMANDS.join("|")],
    ["workspaces", WORKSPACE_SUBCOMMANDS.join("|")],
    ["render", RENDER_TARGETS.join("|")],
    ["router", ROUTER_COMMANDS.join("|")],
    ["provider", PROVIDER_NAMES.join("|")],
    ["hook", HOOK_NAMES.join("|")],
    ["repo", REPO_SUBCOMMANDS.join("|")],
    ["diagnostics", ""],
    ["qualify", ""],
    ["playtest", PLAYTESTS_SUBCOMMANDS.join("|")],
    ["install", ""],
    ["lease", LEASE_SUBCOMMANDS.join("|")],
    ["gateway", GATEWAY_COMMANDS.join("|")],
    ["xacpx", XACPX_RECOVERY_COMMANDS.join("|")]
];

const RENDER_ARGUMENTS: Record<(typeof RENDER_TARGETS)[number], { readonly required: string; readonly optional: string }> = {
    contract: {
        required: "--output <file>",
        optional: "[--subagents-dir <dir>] [--root-config <file>] [--contract <file>] [--check]"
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
            `    Defaults (checkout-relative): --subagents-dir ${SUBAGENTS_SOURCE},`,
            "      --root-config .rulesync/mcp.jsonc, --contract config/execution-contract.json.",
            "",
            'Lease arguments (after "lease"):',
            "    list",
            "    release <workspace-key> [--force]",
            "      --force releases a lease that cannot be verified as abandoned.",
            "",
            'Gateway arguments (after "gateway"):',
            "    check-tasks, check-tools, check-xacpx",
            ...EXTERNAL_SUBCOMMANDS.map((subcommand) => `    ${EXTERNAL_SUBCOMMAND_USAGE[subcommand]}`),
            ...CONVERSATIONS_SUBCOMMANDS.map((subcommand) => `    ${CONVERSATIONS_SUBCOMMAND_USAGE[subcommand]}`),
            ...GOALS_SUBCOMMANDS.map((subcommand) => `    ${GOALS_SUBCOMMAND_USAGE[subcommand]}`),
            ...GOAL_TABS_SUBCOMMANDS.map((subcommand) => `    ${GOAL_TABS_SUBCOMMAND_USAGE[subcommand]}`),
            "",
            'XACPX recovery (after "xacpx"):',
            "    inspect <coordinator-session> <absolute-workspace>",
            "    reconcile <coordinator-session> <absolute-workspace> <checkpoint-digest> <verified-cleanup-evidence>",
            "      Automatically use the exclusive offline journal lease or authenticated live owner.",
            "      Optional -live or -offline suffix forces that recovery path.",
            "      Reconciliation requires independent operator verification.",
            "",
            'Consumer config arguments (after "config"):',
            "    show [--json]",
            "    init [--automation-repo <owner/repo>] [--default-owner <owner>] [--org-name <name>] [--org-slug <slug>] [--command-profile <profile>] [--root <abs-path>]",
            "    set <key> <value>",
            "    validate [--json]",
            "    import --file <bundle.json>",
            "",
            'Workspace registry arguments (after "workspaces"):',
            "    list [--json]",
            "    discover [--root <dir>]... [--register] [--json]",
            "    add <owner/repo|local/slug> [--base-branch <branch>] [--disabled] [--kind github|local] [--local-path <abs-path>] [--command-profile <profile>] [--validation-profile <profile>]",
            "    remove <owner/repo|local/slug>",
            "    enable <owner/repo|local/slug>",
            "    disable <owner/repo|local/slug>",
            "",
            'Qualification arguments (after "qualify"):',
            "    [--area <area>]... [--json] [--no-resume]",
            "      --area limits the run to one area; repeat it to cover several.",
            "      --json prints the recorded run as JSON.",
            "      --no-resume ignores an interrupted run and re-runs every check.",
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
    qualify?: QualifyCommandBackend;
}

/**
A command family that takes no positional argument of its own.
*/
function dispatchFamilyCommand(
    family: string,
    subcommand: string | undefined,
    rest: readonly string[],
    dispatch: (subcommand: string) => number | Promise<number>
): number | Promise<number> {
    if (rest.length > 0) throw new ConfigError(`${family} commands do not accept positional arguments`);
    return dispatch(subcommand ?? "");
}

export function runMain(argv: string[] | undefined, backends: CliBackends = {}): number | Promise<number> {
    const commandArguments = argv ?? process.argv.slice(2);
    // pnpm forwards its argument separator to the script; it is not a command.
    const [command, subcommand, ...rest] = commandArguments[0] === "--" ? commandArguments.slice(1) : commandArguments;
    if (!command || command === "--help" || command === "-h") {
        usage();
        return 0;
    }
    if (command === "check") return checkRepository();
    if (command === "operations") {
        const hasGatewayScope = [
            process.env.AUTODEV_AGENT_ROLE,
            process.env.AUTODEV_MCP_WORKSPACE,
            process.env.AUTODEV_INTERNAL_REPO_ROOT,
            process.env.AUTODEV_XACPX_COORDINATOR_SESSION
        ].some((value) => value !== undefined);
        const repositoryRoot =
            process.env.AUTODEV_INTERNAL_REPO_ROOT ?? resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);
        const environment: NodeJS.ProcessEnv = hasGatewayScope
            ? process.env
            : {
                ...process.env,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: process.cwd(),
                AUTODEV_INTERNAL_REPO_ROOT: repositoryRoot,
                AUTODEV_XACPX_COORDINATOR_SESSION: `autodev-cli-${process.pid}`
            };
        const operationArguments = [subcommand, ...rest].filter((value): value is string => value !== undefined);
        const served = createAutoDevelopmentCli({ environment }).serve(operationArguments);
        return (async () => {
            await served;
            return Number(process.exitCode ?? 0);
        })();
    }
    if (command === "config") {
        return dispatchConfigCommand(subcommand ?? "", rest);
    }
    if (command === "workspaces") {
        return dispatchWorkspacesCommand(subcommand ?? "", rest);
    }
    // No `&& subcommand` guard: a family invoked bare must reach its own
    // validation so it can name the values it accepts, rather than falling
    // through to the unknown-command branch below and being reported as a command
    // that does not exist.
    if (command === "render") return renderCommand(subcommand ?? "", rest);
    if (command === "router") {
        return dispatchFamilyCommand("router", subcommand, rest, (name) => dispatchRouterCommand(name, backends.router));
    }
    if (command === "provider") {
        return dispatchFamilyCommand("provider", subcommand, rest, (name) => dispatchProviderCommand(name, backends.provider));
    }
    if (command === "hook") {
        return dispatchFamilyCommand("hook", subcommand, rest, (name) => dispatchHookCommand(name, backends.hook));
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
    if (command === "qualify") {
        // The command takes flags only, so every argument arrives in the
        // subcommand slot and after it.
        const arguments_ = [subcommand, ...rest].filter((value): value is string => value !== undefined);
        return dispatchQualifyCommand(arguments_, backends.qualify);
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

function reportAutodevStatus(status: number): void {
    process.exitCode = status;
}

function reportAutodevFailure(error: unknown): void {
    writeErrorLine(`autodev: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
}

async function runEntryPoint(): Promise<void> {
    try {
        const status = await runMain(process.argv.slice(2));
        reportAutodevStatus(status);
    } catch (error) {
        reportAutodevFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
