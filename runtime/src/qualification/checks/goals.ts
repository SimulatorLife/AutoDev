/**
The goals area: the recorded goal lifecycle and the recovery evidence around
delegated goal work.

A goal's evidence is what says whether its criteria were met. An outstanding
observation is work that has not settled: it is not a completed goal, and it
is never quietly counted as one.
*/
import { listGatewayOperatorGoals } from "../../mcp/chatgpt-goal-operator.ts";
import { goalPersistedStatusSchema } from "../../mcp/chatgpt-goals.ts";
import { collectRecoveryDiagnostics } from "../../router/recovery-diagnostics.ts";
import { blocked, failed, passed, type QualificationCheck, untested } from "../types.ts";

export const goalChecks: readonly QualificationCheck[] = [
    {
        id: "goals.lifecycle",
        area: "goals",
        title: "The recorded goals' evidence has settled",
        run: (context) => {
            const goals = listGatewayOperatorGoals(context.codexHome);
            if (goals.length === 0) {
                return untested("No goal has been recorded on this host.");
            }
            let outstanding = 0;
            let pending = 0;
            let clearBlocked = 0;
            const byStatus = goalPersistedStatusSchema.options.map((status) => {
                const matching = goals.filter((goal) => goal.goal.status === status);
                const failedChecks = matching.reduce((sum, goal) => sum + goal.evidence.outstanding.length, 0);
                const pendingChecks = matching.reduce((sum, goal) => sum + goal.evidence.pending.length, 0);
                const blockedCount = matching.filter((goal) => goal.clearBlockedReason !== null).length;
                outstanding += failedChecks;
                pending += pendingChecks;
                clearBlocked += blockedCount;
                return `${status}: ${String(matching.length)} goal(s), ${String(failedChecks)} failed check(s), ${String(pendingChecks)} unfinished, ${String(blockedCount)} that cannot be cleared`;
            });
            const detail = `Saved goals: ${String(goals.length)}. Their checks: ${String(outstanding)} failed or interrupted, ${String(pending)} unfinished. Goals that cannot be cleared: ${String(clearBlocked)}. ${byStatus.join("; ")}. This describes saved results, not whether a goal is continuing now.`;
            const inspect = "Inspect exact goal records with get-chatgpt-goal-status; do not clear or replay uncertain work.";
            if (outstanding > 0) {
                return failed(detail, inspect);
            }
            if (pending > 0 || clearBlocked > 0) {
                return blocked(detail, inspect);
            }
            return passed(detail);
        }
    },
    {
        id: "goals.recovery",
        area: "goals",
        title: "Retained supervised turn reservations have verified settlement",
        run: (context) => {
            const { specializedTurns } = collectRecoveryDiagnostics(context.codexHome, { environment: context.environment, home: context.home });
            const inspect = "Inspect the retained reservations with get-recovery-diagnostics; never replay an uncertain turn.";
            if (specializedTurns.status === "unreadable") {
                return blocked("The retained supervised-turn recovery index is unreadable; settlement cannot be verified.", inspect);
            }
            const { reservations } = specializedTurns;
            if (reservations.length === 0) {
                return untested(
                    "No supervised turn reservation is retained on this host; ordinary ChatGPT-web continuation is not qualified by this check."
                );
            }
            const unverified = reservations.filter((reservation) => reservation.state === "unverified").length;
            const settled = reservations.filter((reservation) => reservation.state === "settled_pending_reclaim").length;
            const active = reservations.length - settled - unverified;
            const detail = `Retained supervised turns: ${String(settled)} verified settled pending reclaim, ${String(active)} active or awaiting registration, ${String(unverified)} unverified.`;
            if (unverified > 0) return blocked(detail, inspect);
            if (active > 0) return blocked(detail, "Wait for the owning turn to settle; do not interrupt or replay active work.");
            return passed(detail + " This is retained settlement evidence, not ordinary ChatGPT-web continuation qualification.");
        }
    }
];
