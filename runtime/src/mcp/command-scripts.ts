/**
`run_script`: one Commands tool that runs a workspace's own approved scripts.

The catalogue profile supplies only the *runner* -- the package manager and
its fixed argument prefix (`pnpm run {script} --`). The scripts come from the
workspace's tracked `autodev.jsonc` (`commands.scripts`) and are exposed only
where the operator approved that exact entry. Each approved script becomes its
own fully validated command definition: the runner's argv with the script's
fixed arguments appended, and the script's own execution class, timeout and,
for `host_install`, host write roots and post-settle action. The model only
ever picks a script by name.
*/
import {
    approvedWorkspaceScripts,
    type WorkspaceCommandScriptsApproval,
    type WorkspaceConfig,
    type WorkspaceScriptEntry
} from "@simulatorlife/autodev-core";
import { readWorkspaceConfig, WorkspaceCommandScriptsApprovalRepository } from "@simulatorlife/autodev-data/workspaces";

import { type CommandDefinition, parseCommandDefinition } from "./commands-catalogue.ts";

export const RUN_SCRIPT_COMMAND_ID = "run_script";
const SCRIPT_PARAMETER = "script";

/**
The runner's `script` option, which every script definition narrows to one
value. A runner without a required string `script` option runs nothing.
*/
function runnerScriptParameter(runner: CommandDefinition) {
    const parameter = Object.hasOwn(runner.parameters, SCRIPT_PARAMETER) ? runner.parameters[SCRIPT_PARAMETER] : undefined;
    return parameter?.type === "string" && !parameter.optional ? parameter : null;
}

/**
The command definition one approved script runs as.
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
            // for one), and the approved registry proxy is the only network
            // peer any confined command may reach.
            requiresPackageRegistry: true
        }),
        ...(entry.postSettle !== null && { postSettle: entry.postSettle })
    });
}

/**
The definition `run_script` is advertised with: the runner, its `script`
option narrowed to the approved names, and a description listing them.
*/
export function runScriptAdvertisedDefinition(runner: CommandDefinition, scripts: ReadonlyMap<string, CommandDefinition>): CommandDefinition {
    const parameter = runnerScriptParameter(runner);
    if (!parameter || scripts.size === 0) throw new Error(`${RUN_SCRIPT_COMMAND_ID} has no approved scripts to advertise.`);
    const listing = scripts
        .entries()
        .map(([name, definition]) => `${name} (${definition.executionClass}): ${definition.description}`)
        .toArray()
        .join("; ");
    return parseCommandDefinition({
        ...runner,
        description: `${runner.description} Approved scripts: ${listing}`.slice(0, 500),
        parameters: { ...runner.parameters, [SCRIPT_PARAMETER]: { ...parameter, enum: scripts.keys().toArray() } }
    });
}

export interface WorkspaceScriptSources {
    readonly readConfig: (workspace: string) => WorkspaceConfig | null;
    readonly readApproval: (workspaceId: string) => WorkspaceCommandScriptsApproval | null;
}

export function defaultWorkspaceScriptSources(approvals = new WorkspaceCommandScriptsApprovalRepository()): WorkspaceScriptSources {
    return {
        readConfig(workspace) {
            const read = readWorkspaceConfig(workspace);
            return read.status === "valid" ? read.config : null;
        },
        readApproval: (workspaceId) => approvals.read(workspaceId)
    };
}

/**
The definitions of the workspace's declared and exactly approved scripts.

A script whose entry cannot form a valid definition is left out; nothing a
workspace declares can widen what the runner and the approval allow.
*/
export function workspaceScriptCommands(
    runner: CommandDefinition | undefined,
    workspace: string,
    workspaceId: string | null,
    sources: WorkspaceScriptSources
): ReadonlyMap<string, CommandDefinition> {
    const definitions = new Map<string, CommandDefinition>();
    if (!runner || !workspaceId) return definitions;
    const approved = approvedWorkspaceScripts(sources.readConfig(workspace)?.commands ?? null, sources.readApproval(workspaceId));
    for (const [name, entry] of Object.entries(approved)) {
        try {
            definitions.set(name, workspaceScriptDefinition(runner, name, entry));
        } catch {
            // An entry the catalogue's own rules refuse is never runnable.
        }
    }
    return definitions;
}

/**
Whether two script definitions are the same grant.
*/
export function isSameScriptDefinition(left: CommandDefinition, right: CommandDefinition): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}
