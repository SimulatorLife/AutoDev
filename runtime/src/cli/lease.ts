/**
The operator's view of the workspace leases the Runtime holds.

A lease is taken when a command starts and released when it finishes. A
server that dies in between leaves the lease behind, and the workspace it
protects stays closed until somebody proves the command is gone. This
command is how that proof -- or the operator's own judgement -- reaches the
lease.
*/
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { autodevRunDirectory } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { type CommandLeaseReport, inspectCommandLeases, releaseCommandLease } from "../mcp/commands-main.ts";
import { unsupportedChoice } from "./command-choice.ts";

/*
The repo vocabulary, owned here and consumed by validation and errors.
*/
export const LEASE_SUBCOMMANDS = ["list", "release"] as const;

export interface LeaseCommandBackend {
    /**
  The run directory the leases were read from, so the operator can see which
  state home answered rather than wondering why nothing is listed.
  */
    readonly location: string;
    list(): readonly string[];
    release(workspaceKey: string, isForced: boolean): { readonly released: boolean; readonly reason: string };
}

/**
The run directory the leases live in, resolved the way the Runtime resolves
it: from the Runtime's own state home, never from the caller's workspace.
*/
export function leaseRunDirectories(environment: NodeJS.ProcessEnv = process.env, home = environment.HOME?.trim() || homedir()): string[] {
    // The installed gateway projects CODEX_HOME explicitly. The operator's
    // CLI may instead default to AUTODEV_HOME. Until state ownership is
    // migrated, inspect both without moving or deleting recovery evidence.
    const gatewayHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    return [
        ...new Set(
            [autodevRunDirectory(environment, home), autodevRunDirectory({ CODEX_HOME: gatewayHome }, home)].map((directory) => {
                if (!path.isAbsolute(directory)) throw new ConfigError("Command state directory must be absolute.");
                return path.normalize(directory);
            })
        )
    ];
}

/**
One lease, as one line of the operator's listing.

The state is the point of the listing: `held` is a workspace that is busy,
`abandoned` is one whose command has finished and whose lease was never
released, and `unverifiable` is one that cannot be judged and needs the
operator's own eyes.
*/
function describeLease(report: CommandLeaseReport): string {
    const holder = report.holder === null ? "unknown" : `${report.holder}${report.isHolderAlive ? " (running)" : " (gone)"}`;
    const command = report.command === null ? "not recorded" : `${report.command}${report.isCommandAlive ? " (running)" : " (gone)"}`;
    const recovery = report.recoveryGuardPresent ? "  recovery guard present" : "";
    const processLabel = report.supervised ? "supervisor" : "command";
    return `${report.workspaceKey}  ${report.state}  holder ${holder}  ${processLabel} ${command}  settlement ${report.settlement}${recovery}`;
}

export function createLeaseCommandBackend(
    environment: NodeJS.ProcessEnv = process.env,
    home = environment.HOME?.trim() || homedir()
): LeaseCommandBackend {
    const directories = leaseRunDirectories(environment, home);
    const inspect = () =>
        directories.flatMap((directory) => {
            // An absent state root is normal; an unreadable or redirected one
            // must not be presented as evidence that no command is active.
            try {
                lstatSync(directory);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
                throw error;
            }
            return inspectCommandLeases(directory).map((report) => ({
                directory,
                report
            }));
        });
    return {
        location: directories.join(", "),
        list: () => inspect().map(({ directory, report }) => `${describeLease(report)}  [${directory}]`),
        release(workspaceKey, isForced) {
            const matches = inspect().filter(({ report }) => report.workspaceKey === workspaceKey);
            if (matches.length !== 1) {
                return {
                    released: false,
                    reason:
                        matches.length === 0
                            ? "no matching lease in the inspected run directories"
                            : "matching leases exist in multiple run directories; reconcile both explicitly before releasing"
                };
            }
            return releaseCommandLease(matches[0]!.directory, workspaceKey, {
                force: isForced
            });
        }
    };
}

export function dispatchLeaseCommand(
    subcommand: string,
    arguments_: readonly string[],
    backend: LeaseCommandBackend = createLeaseCommandBackend()
): number {
    if (subcommand === "list") return listLeases(backend);
    if (subcommand === "release") return releaseLease(arguments_, backend);
    throw unsupportedChoice("lease subcommand", subcommand, LEASE_SUBCOMMANDS);
}

function listLeases(backend: LeaseCommandBackend): number {
    const leases = backend.list();
    writeLine(`Run directory: ${backend.location}`);
    if (leases.length === 0) {
        writeLine("No workspace leases are held.");
        return 0;
    }
    for (const lease of leases) writeLine(lease);
    return 0;
}

function releaseLease(arguments_: readonly string[], backend: LeaseCommandBackend): number {
    const isForced = arguments_.includes("--force");
    const workspaceKey = arguments_.find((argument) => !argument.startsWith("--"));
    if (!workspaceKey) {
        throw new ConfigError("lease release requires a workspace key.");
    }
    const outcome = backend.release(workspaceKey, isForced);
    if (!outcome.released) {
        writeErrorLine(`The lease was not released: ${outcome.reason}.`);
        return 1;
    }
    writeLine(`The lease for ${workspaceKey} was released: ${outcome.reason}.`);
    return 0;
}
