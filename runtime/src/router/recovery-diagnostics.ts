/**
Read-only recovery diagnostics snapshot combining XACPX coordinator journals and
Commands MCP workspace leases for the Control API and CLI.
*/
import { lstatSync } from "node:fs";
import path from "node:path";

import type { SpecializedTurnRecoveryReportContract } from "@simulatorlife/autodev-core";

import { type CommandLeaseReport, inspectCommandLeases } from "../mcp/commands-main.ts";
import { inspectSpecializedTurns, specializedTurnRecoveryDirectory } from "./specialized-turn-recovery.ts";
import {
    coordinatorJournalDirectory,
    type CoordinatorJournalSummary,
    isDirtyCoordinatorJournal,
    listCoordinatorJournalSummaries
} from "./xacpx-journal.ts";

export interface RecoveryDiagnosticsReport {
    readonly summary: {
        readonly totalCoordinators: number;
        readonly blockedCoordinators: number;
        readonly totalCommandLeases: number;
        readonly blockedCommandLeases: number;
    };
    readonly xacpxCoordinators: readonly CoordinatorJournalSummary[];
    readonly commandLeases: readonly CommandLeaseReport[];
    readonly specializedTurns: SpecializedTurnRecoveryReportContract;
}

export function collectRecoveryDiagnostics(codexHome: string, isDirtyOnly = false): RecoveryDiagnosticsReport {
    const runDirectory = path.join(codexHome, "run");
    const allCoordinators = listCoordinatorJournalSummaries(coordinatorJournalDirectory(codexHome));
    const xacpxCoordinators = isDirtyOnly ? allCoordinators.filter(isDirtyCoordinatorJournal) : allCoordinators;
    let commandLeases: CommandLeaseReport[] = [];
    try {
        if (lstatSync(runDirectory).isDirectory()) {
            commandLeases = inspectCommandLeases(runDirectory);
        }
    } catch {
        // An absent run directory has no command leases.
    }
    const filteredLeases = isDirtyOnly ? commandLeases.filter((lease) => lease.state !== "held") : commandLeases;
    const specializedTurns = inspectSpecializedTurns(
        specializedTurnRecoveryDirectory(process.env.CODEX_ROUTER_STATE_FILE ?? path.join(codexHome, "codex-router-state.json"))
    );
    return {
        summary: {
            totalCoordinators: allCoordinators.length,
            blockedCoordinators: allCoordinators.filter((entry) => entry.recoveryState !== "none").length,
            totalCommandLeases: commandLeases.length,
            blockedCommandLeases: commandLeases.filter((lease) => lease.state === "unverifiable").length
        },
        xacpxCoordinators,
        commandLeases: filteredLeases,
        specializedTurns: isDirtyOnly
            ? { ...specializedTurns, reservations: specializedTurns.reservations.filter((entry) => entry.state === "unverified") }
            : specializedTurns
    };
}
