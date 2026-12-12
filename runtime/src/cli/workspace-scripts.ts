/**
`autodev workspaces scripts <owner/repo> [list|approve|revoke] [--path <checkout>]`

The operator's side of `run_script`: review the scripts a workspace's tracked
`autodev.jsonc` declares, and approve or revoke exactly those entries. An
approval is stored by Workspaces outside the repository and covers each entry
field for field, so any later change to the declaration is pending again.
*/
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import {
    WORKSPACE_CONFIG_FILE,
    type WorkspaceCommandsSection,
    type WorkspaceScriptEntry,
    workspaceScriptStatuses
} from "@simulatorlife/autodev-core";
import { ConfigRepository, readRepositoryWorkspaceId, readWorkspaceConfig } from "@simulatorlife/autodev-data";
import { WorkspaceCommandScriptsApprovalRepository } from "@simulatorlife/autodev-data/workspaces";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

export const WORKSPACE_SCRIPTS_ACTIONS = ["list", "approve", "revoke"] as const;
const USAGE = `Usage: autodev workspaces scripts <owner/repo> [${WORKSPACE_SCRIPTS_ACTIONS.join("|")}] [--path <checkout>]`;

export interface WorkspaceScriptsDependencies {
    readonly approvals: WorkspaceCommandScriptsApprovalRepository;
    readonly catalogLocalPath: (workspaceId: string) => string | null;
    readonly cwd: () => string;
    readonly now: () => Date;
}

function defaultDependencies(): WorkspaceScriptsDependencies {
    return {
        approvals: new WorkspaceCommandScriptsApprovalRepository(),
        catalogLocalPath(workspaceId) {
            const read = new ConfigRepository(path.resolve(resolveRuntimeSourceRoot(import.meta.dirname))).readWorkspaceCatalog();
            if (read.status !== "valid") return null;
            return read.workspaces.find((entry) => entry.id === workspaceId)?.localPath ?? null;
        },
        cwd: () => process.cwd(),
        now: () => new Date()
    };
}

/**
The checkout to read: `--path`, the catalogue's local path, or the current
directory when it is a clone of the workspace.
*/
function resolveCheckout(workspaceId: string, explicitPath: string | undefined, dependencies: WorkspaceScriptsDependencies): string {
    if (explicitPath) return realpathSync(explicitPath);
    const cataloged = dependencies.catalogLocalPath(workspaceId);
    if (cataloged) return realpathSync(cataloged);
    const cwd = dependencies.cwd();
    if (readRepositoryWorkspaceId(cwd, [workspaceId]) === workspaceId) return realpathSync(cwd);
    throw new ConfigError(`No local checkout is known for ${workspaceId}; pass --path <checkout>.`);
}

function readDeclaration(checkout: string): WorkspaceCommandsSection | null {
    const read = readWorkspaceConfig(checkout);
    if (read.status === "invalid") throw new ConfigError(`${path.join(checkout, WORKSPACE_CONFIG_FILE)}: ${read.message}`);
    return read.status === "valid" ? read.config.commands : null;
}

/**
Script names the checkout's own manifest defines, or null when it has no
manifest the CLI can read (only package.json is checked).
*/
function manifestScripts(checkout: string): ReadonlySet<string> | null {
    const manifest = path.join(checkout, "package.json");
    if (!existsSync(manifest)) return null;
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, unknown> };
    return new Set(Object.keys(parsed.scripts ?? {}));
}

function describeEntry(entry: WorkspaceScriptEntry): string {
    return [
        `class=${entry.executionClass}`,
        `args=${JSON.stringify(entry.args)}`,
        ...(entry.hostWriteRoots.length > 0 ? [`hostWriteRoots=${entry.hostWriteRoots.map((root) => `~/${root}`).join(",")}`] : []),
        ...(entry.postSettle ? [`postSettle=${entry.postSettle}`] : []),
        ...(entry.timeoutMs === null ? [] : [`timeoutMs=${entry.timeoutMs}`])
    ].join(" ");
}

function parseArguments(arguments_: readonly string[]): { workspaceId: string; action: string; explicitPath?: string } {
    const [workspaceId, ...rest] = arguments_;
    if (!workspaceId || workspaceId.startsWith("--")) throw new ConfigError(USAGE);
    let action = "list";
    let explicitPath: string | undefined;
    for (let index = 0; index < rest.length; index += 1) {
        const argument = rest[index]!;
        if (argument === "--path") {
            explicitPath = rest[index + 1];
            if (!explicitPath) throw new ConfigError(USAGE);
            index += 1;
        } else if ((WORKSPACE_SCRIPTS_ACTIONS as readonly string[]).includes(argument)) {
            action = argument;
        } else {
            throw new ConfigError(USAGE);
        }
    }
    return { workspaceId, action, ...(explicitPath && { explicitPath }) };
}

export function dispatchWorkspaceScriptsCommand(
    arguments_: readonly string[],
    dependencies: WorkspaceScriptsDependencies = defaultDependencies()
): number {
    const { workspaceId, action, explicitPath } = parseArguments(arguments_);
    if (action === "revoke") {
        const removed = dependencies.approvals.revoke(workspaceId);
        writeLine(removed ? `Revoked the command script approval of ${workspaceId}.` : `${workspaceId} had no command script approval.`);
        return 0;
    }
    const checkout = resolveCheckout(workspaceId, explicitPath, dependencies);
    const declared = readDeclaration(checkout);
    if (action === "approve") {
        if (!declared || Object.keys(declared.scripts).length === 0) {
            throw new ConfigError(`${path.join(checkout, WORKSPACE_CONFIG_FILE)} declares no commands.scripts to approve.`);
        }
        const known = manifestScripts(checkout);
        const missing = known ? Object.keys(declared.scripts).filter((name) => !known.has(name)) : [];
        if (missing.length > 0) throw new ConfigError(`package.json defines no script named ${missing.join(", ")}.`);
        dependencies.approvals.approve(workspaceId, declared.scripts, dependencies.now().toISOString());
        for (const [name, entry] of Object.entries(declared.scripts)) writeLine(`approved ${name}: ${describeEntry(entry)}`);
        return 0;
    }
    const statuses = workspaceScriptStatuses(declared, dependencies.approvals.read(workspaceId));
    if (statuses.length === 0) {
        writeLine(`${path.join(checkout, WORKSPACE_CONFIG_FILE)} declares no commands.scripts.`);
        return 0;
    }
    for (const status of statuses) {
        writeLine(`${status.name} [${status.state}] ${describeEntry(status.declared)}`);
        if (status.state === "pending_approval" && status.approved) writeLine(`    approved: ${describeEntry(status.approved)}`);
    }
    return 0;
}
