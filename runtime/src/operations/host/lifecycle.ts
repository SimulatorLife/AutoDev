import { installCommandOptionsSchema } from "@simulatorlife/autodev-runtime/platform";
import { Cli, z } from "incur";

import { createInstallCommandBackend, type InstallCommandBackend } from "../../cli/install.ts";
import { createLeaseCommandBackend, type LeaseCommandBackend } from "../../cli/lease.ts";
import { createRouterCommandBackend, type RouterCommandBackend } from "../../cli/router.ts";
import { createXacpxRecoveryCommandBackend, type XacpxRecoveryCommandBackend } from "../../cli/xacpx-recovery.ts";
import { turnInspectInputSchema, turnInspectionSchema, turnSettleInputSchema } from "../../shared/turn-recovery-contract.ts";
import { operatorRecoveryInspectInputSchema, operatorRecoveryReconcileInputSchema } from "../../shared/xacpx-recovery-contract.ts";

const emptyOptionsSchema = z.strictObject({});
const exitCodeSchema = z.number().int().min(0).max(255);
const routerRollbackOutputSchema = z
    .object({
        activeGenerationId: z.string(),
        retiringGenerationId: z.string().nullable()
    })
    .strict();

/**
Build the Router CLI from its command contracts. Each handler can receive a
fake backend in tests, while normal calls retain the local ingress lifecycle.
*/
export function createRouterCli(backend: RouterCommandBackend = createRouterCommandBackend(), isMcpVisible = false) {
    return Cli.create("router", {
        description: "Manage the local model Router lifecycle."
    })
        .command("run", {
            description: "Start the local model Router.",
            options: emptyOptionsSchema,
            output: exitCodeSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: async () => {
                const exitCode = await backend.run();
                process.exitCode = exitCode;
                return exitCode;
            }
        })
        .command("ensure", {
            description: "Ensure the managed local model Router is running.",
            options: emptyOptionsSchema,
            output: exitCodeSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: async () => {
                const exitCode = await backend.ensure();
                process.exitCode = exitCode;
                return exitCode;
            }
        })
        .command("rollback", {
            description: "Reactivate the Router ingress's retained prior generation.",
            options: emptyOptionsSchema,
            output: routerRollbackOutputSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: () => backend.rollback()
        });
}

/**
Build the installer CLI from the shared Zod contract. Incur owns flag parsing,
defaults and cross-option validation; the platform receives parsed options.
*/
export function createInstallCli(backend: InstallCommandBackend = createInstallCommandBackend(), isMcpVisible = false) {
    return Cli.create("install", {
        description: "Install or check the local AutoDev integration.",
        options: installCommandOptionsSchema,
        output: exitCodeSchema,
        ...(!isMcpVisible && { mcp: false }),
        run: async ({ options }) => {
            const { check, ...installOptions } = options;
            const exitCode = check ? await backend.check() : await backend.install(installOptions);
            process.exitCode = exitCode;
            return exitCode;
        }
    });
}

function leaseListing(backend: LeaseCommandBackend): string {
    const leases = backend.list();
    if (leases.length === 0) return `Run directory: ${backend.location}\nNo workspace leases are held.`;
    return [`Run directory: ${backend.location}`, ...leases].join("\n");
}

/**
Build the operator lease commands from typed positional and option schemas.
The backend owns state discovery and safe release; this CLI owns its input
contract and presentation.
*/
export function createLeaseCli(backend: LeaseCommandBackend = createLeaseCommandBackend(), isMcpVisible = false) {
    return Cli.create("lease", {
        description: "Inspect or release local Runtime workspace leases."
    })
        .command("list", {
            description: "List workspace leases and their process state.",
            options: emptyOptionsSchema,
            output: z.string(),
            ...(!isMcpVisible && { mcp: false }),
            run: () => leaseListing(backend)
        })
        .command("release", {
            description: "Release one lease when it is provably abandoned, or with explicit operator force.",
            args: z.strictObject({
                workspaceKey: z.string().trim().min(1)
            }),
            options: z.strictObject({
                force: z.boolean().default(false)
            }),
            output: z.string(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args, options }) => {
                const outcome = backend.release(args.workspaceKey, options.force);
                if (!outcome.released) {
                    process.exitCode = 1;
                    return `The lease was not released: ${outcome.reason}.`;
                }
                return `The lease for ${args.workspaceKey} was released: ${outcome.reason}.`;
            }
        });
}

const xacpxListOptionsSchema = z.strictObject({
    dirty: z.boolean().default(false)
});

/**
Build local coordinator recovery commands. The offline/live authority and
exclusive journal lease remain in the injected backend; Incur owns names,
positional arguments and validation.
*/
export function createXacpxRecoveryCli(backend: XacpxRecoveryCommandBackend = createXacpxRecoveryCommandBackend(), isMcpVisible = false) {
    return Cli.create("xacpx", {
        description: "Inspect and reconcile local XACPX coordinator recovery state."
    })
        .command("list", {
            description: "List local coordinator journals, optionally limiting the result to journals needing recovery.",
            options: xacpxListOptionsSchema,
            output: z.array(z.unknown()).readonly(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options }) => backend.list(options.dirty)
        })
        .command("inspect", {
            description: "Read recovery evidence from the offline journal, using the authenticated live owner if it holds the lease.",
            args: operatorRecoveryInspectInputSchema,
            options: emptyOptionsSchema,
            output: z.unknown(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.inspect(args, "automatic")
        })
        .command("inspect-live", {
            description: "Read recovery evidence directly from the authenticated live ingress owner.",
            args: operatorRecoveryInspectInputSchema,
            options: emptyOptionsSchema,
            output: z.unknown(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.inspect(args, "live")
        })
        .command("inspect-offline", {
            description: "Read recovery evidence through the exclusive offline journal lease.",
            args: operatorRecoveryInspectInputSchema,
            options: emptyOptionsSchema,
            output: z.unknown(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.inspect(args, "offline")
        })
        .command("inspect-turn", {
            description: "Read the evidence behind one retained turn reservation, and whether an operator may settle it.",
            args: turnInspectInputSchema,
            options: emptyOptionsSchema,
            output: turnInspectionSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.inspectTurn(args.reservationId)
        })
        .command("settle-turn", {
            description: "Free the capacity of one inspected turn after you verified that nothing it started is still running.",
            args: turnSettleInputSchema,
            options: emptyOptionsSchema,
            output: z.string(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.settleTurn(args)
        })
        .command("reconcile", {
            description: "Reconcile the inspected checkpoint through the offline journal or its authenticated live owner.",
            args: operatorRecoveryReconcileInputSchema,
            options: emptyOptionsSchema,
            output: z.string(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.reconcile(args, "automatic")
        })
        .command("reconcile-live", {
            description: "Reconcile the inspected checkpoint through the authenticated live ingress owner.",
            args: operatorRecoveryReconcileInputSchema,
            options: emptyOptionsSchema,
            output: z.string(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.reconcile(args, "live")
        })
        .command("reconcile-offline", {
            description: "Reconcile the inspected checkpoint through the exclusive offline journal lease.",
            args: operatorRecoveryReconcileInputSchema,
            options: emptyOptionsSchema,
            output: z.string(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => backend.reconcile(args, "offline")
        });
}
