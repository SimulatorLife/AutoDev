/**
Read-only recovery diagnostics snapshot combining XACPX coordinator journals and
Commands MCP workspace leases for the Control API and CLI.
*/
import { homedir } from "node:os";
import path from "node:path";

import type { RecoveryDiagnosticsReportContract } from "@simulatorlife/autodev-core";

import { classifyRetainedCommandLease, inspectCommandLeaseRoots } from "../mcp/commands-main.ts";
import { inspectSpecializedTurns, specializedTurnRecoveryDirectory } from "./specialized-turn-recovery.ts";
import { coordinatorJournalDirectory, isDirtyCoordinatorJournal, listCoordinatorJournalSummaries } from "./xacpx-journal.ts";

interface RecoveryDiagnosticsOptions {
    readonly dirtyOnly?: boolean;
    readonly environment?: NodeJS.ProcessEnv;
    readonly home?: string;
}

export function collectRecoveryDiagnostics(codexHome: string, options: RecoveryDiagnosticsOptions = {}): RecoveryDiagnosticsReportContract {
    const { dirtyOnly = false, environment = process.env, home = environment.HOME?.trim() || homedir() } = options;
    const allCoordinators = listCoordinatorJournalSummaries(coordinatorJournalDirectory(codexHome));
    const xacpxCoordinators = dirtyOnly ? allCoordinators.filter(isDirtyCoordinatorJournal) : allCoordinators;
    let roots: ReturnType<typeof inspectCommandLeaseRoots> | null;
    try {
        roots = inspectCommandLeaseRoots(environment, home, codexHome);
    } catch {
        // Unsafe configuration is not proof of absence, and does not erase
        // the independently observed coordinator and turn evidence.
        roots = null;
    }
    const groups = roots?.map((root, index) => ({
        rootIndex: index + 1,
        status: root.status,
        leases: root.leases.map((lease) => ({
            ...lease,
            rootIndex: index + 1,
            processEvidence: classifyRetainedCommandLease(lease)
        }))
    }));
    const commandLeases = groups?.flatMap((root) => root.leases) ?? [];
    const commandLeaseRoots =
        groups?.map(({ rootIndex, status, leases }) => ({
            rootIndex,
            status,
            active: leases.filter((lease) => lease.processEvidence === "active").length,
            unresolved: leases.filter((lease) => lease.processEvidence === "unresolved").length,
            notLaunched: leases.filter((lease) => lease.processEvidence === "not_launched").length,
            settled: leases.filter((lease) => lease.processEvidence === "settled").length
        })) ?? null;
    // A held lease with an interrupted reclamation guard is unresolved,
    // whereas active ordinary work is not a recovery blocker.
    const blockedLeases = commandLeases.filter((lease) => lease.processEvidence === "unresolved");
    const specializedTurns = inspectSpecializedTurns(
        specializedTurnRecoveryDirectory(environment.CODEX_ROUTER_STATE_FILE ?? path.join(codexHome, "codex-router-state.json"))
    );
    return {
        summary: {
            totalCoordinators: allCoordinators.length,
            blockedCoordinators: allCoordinators.filter((entry) => entry.recoveryState !== "none").length,
            totalCommandLeases: commandLeases.length,
            blockedCommandLeases: blockedLeases.length
        },
        xacpxCoordinators,
        commandLeaseRoots,
        commandLeases: dirtyOnly ? commandLeases.filter((lease) => lease.state !== "held" || lease.processEvidence === "unresolved") : commandLeases,
        specializedTurns: dirtyOnly
            ? { ...specializedTurns, reservations: specializedTurns.reservations.filter((entry) => entry.state === "unverified") }
            : specializedTurns
    };
}
