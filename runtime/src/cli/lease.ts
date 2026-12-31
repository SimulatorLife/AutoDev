/**
The operator's view of the workspace leases the Runtime holds.

A lease is taken when a command starts and released when it finishes. A
server that dies in between leaves the lease behind, and the workspace it
protects stays closed until somebody proves the command is gone. The Incur
lease operations below this module use this backend to inspect or release it.
*/
import { homedir } from "node:os";

import { type CommandLeaseReport, commandRunDirectories, inspectCommandLeaseRoots, releaseCommandLease } from "../mcp/commands-main.ts";

/**
The run directory and lease effects the canonical Incur commands use.
*/
export interface LeaseCommandBackend {
    readonly location: string;
    list(): readonly string[];
    release(workspaceKey: string, isForced: boolean): { readonly released: boolean; readonly reason: string };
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
    const nonlaunch = report.launchProvenNotStarted ? "  no launch proven" : "";
    return `${report.workspaceKey}  ${report.state}  holder ${holder}  ${processLabel} ${command}  settlement ${report.settlement}${nonlaunch}${recovery}`;
}

/**
Creates the host-backed lease reader and release operation. The factory
accepts an environment and home so tests can keep every state file isolated.
*/
export function createLeaseCommandBackend(
    environment: NodeJS.ProcessEnv = process.env,
    home = environment.HOME?.trim() || homedir()
): LeaseCommandBackend {
    const directories = commandRunDirectories(environment, home);
    const inspect = () =>
        inspectCommandLeaseRoots(environment, home).flatMap((root) => {
            if (root.status === "unreadable") throw new Error("Command state directory could not be inspected safely.");
            return root.leases.map((report) => ({ directory: root.directory, report }));
        });
    return {
        location: directories.join(", "),
        list: () => inspect().map(({ report }) => describeLease(report)),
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
