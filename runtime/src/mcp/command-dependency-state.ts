/**
The broker's durable dependency-install boundary. pnpm's native verification
checks manifests and lockfiles before running scripts, but an interrupted
install can leave missing package files even when those metadata agree.

The caller holds the workspace's exclusive command lease for the entire
transition. Mark an install incomplete before any child can mutate the
tree; clear that marker only after a successful, settled installation.
A failed or interrupted install requires an unfiltered repair.
*/
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import path from "node:path";

import type { CommandSelection } from "./command-invocation.ts";
import type { CommandDefinition, CommandResult } from "./commands-catalogue.ts";

function incompleteMarker(root: string): string {
    return path.join(root, "incomplete");
}

function isIncomplete(root: string): boolean {
    const marker = lstatSync(incompleteMarker(root), { throwIfNoEntry: false });
    if (marker && !marker.isDirectory()) throw new Error("Command dependency state is invalid.");
    return marker !== undefined;
}

function repairRequired(commandId: string): CommandResult {
    return {
        commandId,
        status: "startup_failure",
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "A previous dependency installation did not complete. Run install_dependencies without workspace selectors before running pnpm commands.",
        outputTruncated: false
    };
}

/**
Only the trusted broker sees this state root. It is not part of the
workspace, the command's writable cache, or its per-execution scratch.
*/
export async function runWithDependencyState(
    stateRoot: string | undefined,
    commandId: string,
    definition: CommandDefinition,
    selection: CommandSelection | null,
    run: (isRepair: boolean) => Promise<CommandResult>
): Promise<CommandResult> {
    if (!stateRoot || definition.executable !== "pnpm" || definition.executionClass === "host_install") return run(false);

    const isInstall = definition.executionClass === "dependency_install";
    const isRepairRequired = isIncomplete(stateRoot);
    if (isRepairRequired && (!isInstall || selection !== null)) return repairRequired(commandId);
    if (!isInstall) return run(false);

    if (!isRepairRequired) mkdirSync(incompleteMarker(stateRoot), { mode: 0o700 });
    const result = await run(isRepairRequired);
    if (result.status === "succeeded" && result.exitCode === 0) rmdirSync(incompleteMarker(stateRoot));
    return result;
}
