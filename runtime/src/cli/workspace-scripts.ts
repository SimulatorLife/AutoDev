/**
`autodev workspaces scripts <owner/repo> [list] [--path <checkout>]`

Read the scripts declared by the checkout's tracked `autodev.jsonc` and compare
them with the operator's current approval. Approvals are managed through the
canonical workspace command scripts operation.
*/
import path from "node:path";

import type { WorkspaceScriptEntry } from "@simulatorlife/autodev-core";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { readWorkspaceCommandScriptStatuses, WorkspaceCommandScriptsError } from "../operations/workspace-command-scripts.ts";

const USAGE = "Usage: autodev workspaces scripts <owner/repo> [list] [--path <checkout>]";

function describeEntry(entry: WorkspaceScriptEntry): string {
    return [
        `class=${entry.executionClass}`,
        `args=${JSON.stringify(entry.args)}`,
        ...(entry.hostWriteRoots.length > 0 ? [`hostWriteRoots=${entry.hostWriteRoots.map((root) => `~/${root}`).join(",")}`] : []),
        ...(entry.postSettle ? [`postSettle=${entry.postSettle}`] : []),
        ...(entry.timeoutMs === null ? [] : [`timeoutMs=${entry.timeoutMs}`])
    ].join(" ");
}

function parseArguments(arguments_: readonly string[]): { readonly workspaceId: string; readonly checkoutPath?: string } {
    const [workspaceId, ...rest] = arguments_;
    if (!workspaceId || workspaceId.startsWith("--")) throw new ConfigError(USAGE);
    let checkoutPath: string | undefined;
    for (let index = 0; index < rest.length; index += 1) {
        const argument = rest[index]!;
        if (argument === "list") continue;
        if (argument === "--path") {
            checkoutPath = rest[index + 1];
            if (!checkoutPath) throw new ConfigError(USAGE);
            index += 1;
            continue;
        }
        throw new ConfigError(USAGE);
    }
    return { workspaceId, ...(checkoutPath !== undefined && { checkoutPath }) };
}

export function printWorkspaceScriptsCommand(arguments_: readonly string[]): number {
    const { workspaceId, checkoutPath } = parseArguments(arguments_);
    let statuses;
    try {
        statuses = readWorkspaceCommandScriptStatuses(path.resolve(resolveRuntimeSourceRoot(import.meta.dirname)), process.env, {
            workspaceId,
            ...(checkoutPath !== undefined && { checkoutPath })
        });
    } catch (error) {
        if (error instanceof WorkspaceCommandScriptsError) throw new ConfigError(error.message);
        throw error;
    }
    if (statuses.length === 0) {
        writeLine(`${workspaceId} declares no commands.scripts.`);
        return 0;
    }
    for (const status of statuses) {
        writeLine(`${status.name} [${status.state}] ${describeEntry(status.declared)}`);
        if (status.state === "pending_approval" && status.approved) writeLine(`    approved: ${describeEntry(status.approved)}`);
    }
    return 0;
}
