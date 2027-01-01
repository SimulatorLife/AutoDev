/**
`run_script`: one Commands tool that runs a workspace's own declared scripts.

The catalogue profile supplies only the *runner* -- the package manager and
its fixed argument prefix (`pnpm run {script} --`). The scripts come from the
workspace's tracked `autodev.jsonc` (`commands.scripts`). Each declared script
becomes its own fully validated command definition: the runner's argv with the script's
fixed arguments appended, and the script's own execution class, timeout and,
for `host_install`, host write roots and post-settle action. The model only
ever picks a script by name.

A script whose entry declares a `scope` also gives one canonical command --
`test`, `lint`, `lint_fix`, `format_check` or `format_fix` -- the shared
`paths` selector (and, for `test`, `testNamePattern`) in a profile whose
command has no selectors of its own. A scoped call runs that script with the
selected files as trailing `./`-relative arguments; an unscoped call runs the
profile's command unchanged. The scoped form keeps the canonical command's
execution class, so the role that holds the command may scope it whether or
not it holds `run_script`.
*/
import {
    compareStrings,
    MAX_WORKSPACE_SCRIPT_WORKERS,
    type WorkspaceConfig,
    type WorkspaceScriptEntry,
    type WorkspaceScriptScope
} from "@simulatorlife/autodev-core";
import { readWorkspaceConfig } from "@simulatorlife/autodev-data/workspaces";

import { type CommandDefinition, parseCommandDefinition } from "./commands-catalogue.ts";

export const RUN_SCRIPT_COMMAND_ID = "run_script";
const SCRIPT_PARAMETER = "script";
const TEST_NAME_PATTERN_PARAMETER = "testNamePattern";
const WORKERS_PARAMETER = "workers";
// 1 to MAX_WORKSPACE_SCRIPT_WORKERS.
const WORKER_COUNT_PATTERN = String.raw`^(?:[1-9]|[1-5]\d|6[0-4])$`;

/**
The runner's `script` option, which every script definition narrows to one
value. A runner without a required string `script` option runs nothing.
*/
function runnerScriptParameter(runner: CommandDefinition) {
    const parameter = Object.hasOwn(runner.parameters, SCRIPT_PARAMETER) ? runner.parameters[SCRIPT_PARAMETER] : undefined;
    return parameter?.type === "string" && !parameter.optional ? parameter : null;
}

/**
The command definition one declared script runs as.
*/
function workspaceScriptDefinition(runner: CommandDefinition, name: string, entry: WorkspaceScriptEntry): CommandDefinition {
    const parameter = runnerScriptParameter(runner);
    if (!parameter) throw new Error(`The ${RUN_SCRIPT_COMMAND_ID} runner must declare a required string "${SCRIPT_PARAMETER}" option.`);
    const isHostInstall = entry.executionClass === "host_install";
    return parseCommandDefinition({
        description: entry.description,
        executable: runner.executable,
        args: [...runner.args, ...entry.args, ...(entry.scope?.workers ? [entry.scope.workers.option + entry.scope.workers.default] : [])],
        parameters: { [SCRIPT_PARAMETER]: { ...parameter, enum: [name] } },
        timeoutMs: entry.timeoutMs ?? runner.timeoutMs,
        executionClass: entry.executionClass,
        concurrency: "exclusive",
        ...(isHostInstall && {
            hostWriteRoots: entry.hostWriteRoots,
            // An installer resolves packages (a Runtime dependency closure,
            // for one), and the registry proxy is the only network
            // peer any confined command may reach.
            requiresPackageRegistry: true
        }),
        ...(entry.postSettle !== null && { postSettle: entry.postSettle })
    });
}

/**
The durable tool contract is the granted runner's name input, not a snapshot
of a mutable manifest. Cached MCP/CLI schemas remain valid across workspace
edits; each invocation must resolve the current exact script definition.
*/
export function runScriptAdvertisedDefinition(runner: CommandDefinition): CommandDefinition | null {
    const parameter = runnerScriptParameter(runner);
    if (!parameter) return null;
    return parseCommandDefinition({
        ...runner,
        description:
            "Run a script declared in the assigned workspace's autodev.jsonc, such as a repository check or an installation of the checkout. commands.scripts there holds the current names and execution classes; an undeclared name is refused with the list of declared ones.",
        parameters: {
            ...runner.parameters,
            [SCRIPT_PARAMETER]: { ...parameter, description: "A script declared in the selected workspace's autodev.jsonc." }
        }
    });
}

/**
The refusal of a name the workspace does not declare. It lists the names it
does declare, so a caller that guessed can pick one without another read.
*/
export function undeclaredScriptMessage(declared: ReadonlyMap<string, CommandDefinition> | undefined): string {
    const names = [...(declared?.keys() ?? [])].sort(compareStrings);
    return `The workspace declares no such script. Declared scripts: ${names.length > 0 ? names.join(", ") : "none"}.`;
}

export type WorkspaceConfigReader = (workspace: string) => WorkspaceConfig | null;

/**
A tracked workspace may narrow a non-Git validation command's readable inputs.
Use execution-private cache so the same independently enforced boundary can be
projected into a goal freshness proof. No coalescing is enabled by this opt-in.
A malformed present manifest must not silently widen a declared boundary.
*/
export function workspaceValidationCommand(definition: CommandDefinition, workspace: string): CommandDefinition {
    if (definition.executionClass !== "validation" || definition.executable === "git") return definition;
    const read = readWorkspaceConfig(workspace);
    if (read.status === "invalid") throw new Error("The workspace's AutoDev command configuration is invalid.");
    const declared = read.status === "valid" ? (read.config.commands?.isolatedValidationPaths ?? []) : [];
    if (declared.length === 0) return definition;
    const paths = [...new Set([...(definition.isolatedPaths ?? []), ...declared])].sort(compareStrings);
    const isolatedPaths = paths.filter((entry, index) => paths.slice(0, index).every((parent) => !entry.startsWith(`${parent}/`)));
    return parseCommandDefinition({ ...definition, cacheScope: "execution", isolatedPaths });
}

function readValidWorkspaceConfig(workspace: string): WorkspaceConfig | null {
    const read = readWorkspaceConfig(workspace);
    return read.status === "valid" ? read.config : null;
}

/**
The definitions of the workspace's declared scripts. A script whose entry
cannot form a valid definition is left out.
*/
export function workspaceScriptCommands(
    runner: CommandDefinition | undefined,
    workspace: string,
    readConfig: WorkspaceConfigReader = readValidWorkspaceConfig
): ReadonlyMap<string, CommandDefinition> {
    const definitions = new Map<string, CommandDefinition>();
    if (!runner) return definitions;
    const declared = readConfig(workspace)?.commands?.scripts ?? {};
    for (const [name, entry] of Object.entries(declared)) {
        try {
            definitions.set(name, workspaceScriptDefinition(runner, name, entry));
        } catch {
            // An entry the catalogue's own rules refuse is never runnable.
        }
    }
    return definitions;
}

/**
The canonical command `definition` as a declared scoped script widens it, or
null when the two cannot form one command: the profile already scopes the
command, the runner launches another executable, or the script's class is
not the command's.
*/
function scopedCommandDefinition(
    definition: CommandDefinition,
    runner: CommandDefinition,
    name: string,
    entry: WorkspaceScriptEntry & { readonly scope: WorkspaceScriptScope }
): CommandDefinition | null {
    const hasOwnScope = definition.selectors !== undefined || Object.keys(definition.parameters).length > 0;
    if (
        hasOwnScope ||
        runner.executable !== definition.executable ||
        entry.executionClass !== definition.executionClass ||
        !runnerScriptParameter(runner)
    ) {
        return null;
    }
    const { testNamePatternOption: pattern, workers } = entry.scope;
    const runnerArguments = runner.args.map((argument) => (argument === `{${SCRIPT_PARAMETER}}` ? name : argument));
    if (runnerArguments.some((argument) => typeof argument !== "string" || argument.includes("{"))) return null;
    const workerArguments = workers
        ? [{ when: [WORKERS_PARAMETER], args: [{ each: WORKERS_PARAMETER, prefix: workers.option }], otherwise: [workers.option + workers.default] }]
        : [];
    try {
        return parseCommandDefinition({
            ...definition,
            description:
                `${definition.description} Pass paths${pattern === null ? "" : " or testNamePattern"} to run the workspace's "${name}" script on just those files.`.slice(
                    0,
                    500
                ),
            args: [
                {
                    when: pattern === null ? ["paths"] : ["paths", TEST_NAME_PATTERN_PARAMETER],
                    args: [
                        ...runnerArguments,
                        ...entry.args,
                        ...workerArguments,
                        // Node's test runner stops reading options at its first
                        // positional test file. Keep the filter before every file.
                        ...(pattern === null ? [] : [{ each: TEST_NAME_PATTERN_PARAMETER, prefix: pattern }]),
                        { each: "paths", prefix: "./" }
                    ],
                    // A script with a worker budget is the whole command's own script.
                    otherwise: workers ? [...runnerArguments, ...workerArguments] : definition.args
                }
            ],
            selectors: {
                paths: {
                    description: "Workspace-relative files or directories to run on.",
                    kinds: ["file", "directory"],
                    mustExist: true
                }
            },
            parameters: {
                ...(pattern !== null && {
                    [TEST_NAME_PATTERN_PARAMETER]: {
                        type: "string",
                        optional: true,
                        description: "Run only tests whose names match this pattern.",
                        minLength: 1,
                        maxLength: 200,
                        pattern: String.raw`^[^\u0000-\u001F\u007F]+$`,
                        forbidLeadingDash: true
                    }
                }),
                ...(workers && {
                    [WORKERS_PARAMETER]: {
                        type: "string",
                        optional: true,
                        description: `Worker processes this run may start, from 1 to ${MAX_WORKSPACE_SCRIPT_WORKERS}. Default ${workers.default}. It never changes which tests run.`,
                        minLength: 1,
                        maxLength: 2,
                        pattern: WORKER_COUNT_PATTERN,
                        resourceBudget: true
                    }
                })
            }
        });
    } catch {
        return null;
    }
}

/**
The canonical commands the workspace's scoped scripts widen, keyed
by command id. `commands` are the role's granted canonical commands and
`runner` the profile's script runner, whoever holds it.
*/
export function workspaceScopedCommands(
    commands: ReadonlyMap<string, CommandDefinition>,
    runner: CommandDefinition | undefined,
    workspace: string,
    readConfig: WorkspaceConfigReader = readValidWorkspaceConfig
): ReadonlyMap<string, CommandDefinition> {
    const scoped = new Map<string, CommandDefinition>();
    if (!runner) return scoped;
    const declared = readConfig(workspace)?.commands?.scripts ?? {};
    for (const [name, entry] of Object.entries(declared)) {
        const definition = entry.scope ? commands.get(entry.scope.command) : undefined;
        const widened = definition && entry.scope ? scopedCommandDefinition(definition, runner, name, { ...entry, scope: entry.scope }) : null;
        if (widened) scoped.set(entry.scope!.command, widened);
    }
    return scoped;
}
