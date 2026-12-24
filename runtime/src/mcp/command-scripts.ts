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
import { compareStrings, isRecord, type WorkspaceConfig, type WorkspaceScriptEntry, type WorkspaceScriptScope } from "@simulatorlife/autodev-core";
import { readWorkspaceConfig } from "@simulatorlife/autodev-data/workspaces";

import { type CommandDefinition, parseCommandDefinition } from "./commands-catalogue.ts";

export const RUN_SCRIPT_COMMAND_ID = "run_script";
const SCRIPT_PARAMETER = "script";
const TEST_NAME_PATTERN_PARAMETER = "testNamePattern";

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
export function workspaceScriptDefinition(runner: CommandDefinition, name: string, entry: WorkspaceScriptEntry): CommandDefinition {
    const parameter = runnerScriptParameter(runner);
    if (!parameter) throw new Error(`The ${RUN_SCRIPT_COMMAND_ID} runner must declare a required string "${SCRIPT_PARAMETER}" option.`);
    const isHostInstall = entry.executionClass === "host_install";
    return parseCommandDefinition({
        description: entry.description,
        executable: runner.executable,
        args: [...runner.args, ...entry.args],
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
The definition `run_script` is advertised with: the runner, its `script`
option narrowed to the declared names, and a description listing them.
*/
export function runScriptAdvertisedDefinition(runner: CommandDefinition, scripts: ReadonlyMap<string, CommandDefinition>): CommandDefinition {
    const parameter = runnerScriptParameter(runner);
    if (!parameter || scripts.size === 0) throw new Error(`${RUN_SCRIPT_COMMAND_ID} has no declared scripts to advertise.`);
    const listing = scripts
        .entries()
        .map(([name, definition]) => `${name} (${definition.executionClass}): ${definition.description}`)
        .toArray()
        .join("; ");
    return parseCommandDefinition({
        ...runner,
        description: `${runner.description} Scripts: ${listing}`.slice(0, 500),
        parameters: { ...runner.parameters, [SCRIPT_PARAMETER]: { ...parameter, enum: scripts.keys().toArray() } }
    });
}

/**
An unbound catalogue is not the selected workspace. Do not present its
repository-specific script choices as a global allowlist. The bound server
still advertises and validates the exact set of declared scripts.
*/
export function unboundCommandListing(reply: Record<string, unknown> | null): Record<string, unknown> | null {
    if (!reply || !isRecord(reply.result) || !Array.isArray(reply.result.tools)) return reply;
    const tools = reply.result.tools.map((tool: unknown) => {
        if (!isRecord(tool) || tool.name !== RUN_SCRIPT_COMMAND_ID || !isRecord(tool.inputSchema)) return tool;
        const schema = tool.inputSchema;
        if (!isRecord(schema.properties) || !isRecord(schema.properties.script)) return tool;
        const { enum: _workspaceScripts, ...script } = schema.properties.script;
        return {
            ...tool,
            description:
                "Run a script declared in the assigned workspace's autodev.jsonc. Inspect that manifest for script names and execution classes; a script not declared in the selected workspace is refused.",
            inputSchema: {
                ...schema,
                properties: { ...schema.properties, script: { ...script, description: "A script declared in the selected workspace." } }
            }
        };
    });
    return { ...reply, result: { ...reply.result, tools } };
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
export function scopedCommandDefinition(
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
    const pattern = entry.scope.testNamePatternOption;
    const runnerArguments = runner.args.map((argument) => (argument === `{${SCRIPT_PARAMETER}}` ? name : argument));
    if (runnerArguments.some((argument) => typeof argument !== "string" || argument.includes("{"))) return null;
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
                        // Node's test runner stops reading options at its first
                        // positional test file. Keep the filter before every file.
                        ...(pattern === null ? [] : [{ each: TEST_NAME_PATTERN_PARAMETER, prefix: pattern }]),
                        { each: "paths", prefix: "./" }
                    ],
                    otherwise: definition.args
                }
            ],
            selectors: {
                paths: {
                    description: "Workspace-relative files or directories to run on.",
                    kinds: ["file", "directory"],
                    mustExist: true
                }
            },
            ...(pattern !== null && {
                parameters: {
                    [TEST_NAME_PATTERN_PARAMETER]: {
                        type: "string",
                        optional: true,
                        description: "Run only tests whose names match this pattern.",
                        minLength: 1,
                        maxLength: 200,
                        pattern: String.raw`^[^\u0000-\u001F\u007F]+$`,
                        forbidLeadingDash: true
                    }
                }
            })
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
