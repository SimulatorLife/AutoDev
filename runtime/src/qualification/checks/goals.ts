/**
The goals area: the recorded goal lifecycle and the recovery evidence around
delegated goal work.

A goal's evidence is what says whether its criteria were met. An outstanding
observation is work that has not settled: it is not a completed goal, and it
is never quietly counted as one.
*/
import { listGatewayOperatorGoals } from "../../mcp/chatgpt-goal-operator.ts";
import { collectRecoveryDiagnostics } from "../../router/recovery-diagnostics.ts";

import { blocked, failed, passed, untested, type QualificationCheck } from "../types.ts";

export const goalChecks: readonly QualificationCheck[] = [
    {
        id: "goals.lifecycle",
        area: "goals",
        title: "The recorded goals' evidence has settled",
        run: async (context) => {
            const goals = listGatewayOperatorGoals(context.codexHome);
            if (goals.length === 0) {
                return untested("No goal has been recorded on this host.");
            }
            const outstanding = goals.flatMap((goal) => goal.evidence.outstanding);
            if (outstanding.length > 0) {
                return failed(
                    `${String(outstanding.length)} goal observation(s) are outstanding: ${outstanding
                        .map((observation) => observation.name)
                        .join(", ")}.`,
                    "Resolve the outstanding observations; a goal does not complete on a pending check."
                );
            }
            const blockedGoals = goals.filter((goal) => goal.clearBlockedReason !== null);
            if (blockedGoals.length > 0) {
                return blocked(
                    `${String(blockedGoals.length)} goal(s) cannot be cleared: ${blockedGoals
                        .map((goal) => goal.clearBlockedReason ?? "unknown")
                        .join(", ")}.`
                );
            }
            const open = goals.filter((goal) => goal.goal.status === "open").length;
            return passed(`${String(goals.length)} goal(s) are recorded with settled evidence (${String(open)} still open).`);
        }
    },
    {
        id: "goals.recovery",
        area: "goals",
        title: "The supervised turn reservations have settled",
        run: async (context) => {
            const report = collectRecoveryDiagnostics(context.codexHome);
            const unverified = report.specializedTurns.reservations.filter((reservation) => reservation.state === "unverified");
            if (unverified.length > 0) {
                return failed(
                    `${String(unverified.length)} supervised turn reservation(s) have no verified settlement.`,
                    "Inspect the retained reservations; an uncertain turn is never replayed."
                );
            }
            if (report.specializedTurns.reservations.length === 0) {
                return untested("No supervised turn reservation is retained on this host.");
            }
            return passed(`All ${String(report.specializedTurns.reservations.length)} retained turn reservations have settled.`);
        }
    }
];
