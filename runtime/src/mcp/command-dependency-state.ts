/**
The broker's durable dependency-install boundary. pnpm's native verification
checks manifests and lockfiles before running scripts, but an interrupted
install can leave missing package files even when those metadata agree.

The caller holds the workspace's exclusive command lease for the entire
installation. Record an incomplete install before any child can mutate the
tree. The marker is recovery state, not a command interlock: all other
commands run with their normal verification and report their actual results.
A full install after an interruption enables pnpm's native repair mode; a
filtered install can run normally but cannot certify the whole tree.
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

/**
Only the trusted broker sees this state root. It is not part of the
workspace, the command's writable cache, or its per-execution scratch.
*/
export async function runWithDependencyState(
    stateRoot: string | undefined,
    definition: CommandDefinition,
    selection: CommandSelection | null,
    run: (isRepair: boolean) => Promise<CommandResult>
): Promise<CommandResult> {
    if (!stateRoot || definition.executable !== "pnpm" || definition.executionClass !== "dependency_install") return run(false);

    const wasIncomplete = isIncomplete(stateRoot);
    const isFullInstall = selection === null;
    if (!wasIncomplete) mkdirSync(incompleteMarker(stateRoot), { mode: 0o700 });
    const result = await run(wasIncomplete && isFullInstall);
    if (
        (result.status === "succeeded" && result.exitCode === 0 && (!wasIncomplete || isFullInstall)) ||
        (!wasIncomplete && result.status === "startup_failure")
    ) {
        rmdirSync(incompleteMarker(stateRoot));
    }
    return result;
}
