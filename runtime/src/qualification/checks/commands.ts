/**
The Commands area: the durable receipts of executed commands, and how fresh
the gateway's published command-scheduler evidence is.

A receipt is the record that a command's execution settled. An unsettled or
unverifiable receipt is quarantined work: it is neither a success nor a
failure, and it is never replayed. Freshness is separate: evidence that is
stale says nothing about the current state, so it is untested rather than
healthy.
*/
import { readMcpGatewayRuntimeEvidence } from "../../platform/mcp-gateway-service.ts";
import { collectRecoveryDiagnostics } from "../../router/recovery-diagnostics.ts";

import { blocked, failed, passed, untested, type QualificationCheck } from "../types.ts";

/**
How old the gateway's published evidence may be before it stops describing
the current state.
*/
export const COMMAND_EVIDENCE_FRESHNESS_MS = 15 * 60 * 1000;

export const commandsChecks: readonly QualificationCheck[] = [
    {
        id: "commands.receipts",
        area: "commands",
        title: "Every recorded command receipt settled",
        run: async (context) => {
            const report = collectRecoveryDiagnostics(context.codexHome);
            if (report.commandLeases.length === 0) {
                return untested("No command has been executed on this host, so no receipt could be qualified.");
            }
            const unsettled = report.commandLeases.filter(
                (lease) => lease.state === "unverifiable" || lease.settlement === "uncertain" || lease.settlement === "unreadable"
            );
            if (unsettled.length > 0) {
                return failed(
                    `${String(unsettled.length)} command receipt(s) did not settle: ${unsettled.map((lease) => lease.workspaceKey).join(", ")}.`,
                    "Inspect the quarantined command leases; unsettled work is never replayed."
                );
            }
            return passed(`All ${String(report.commandLeases.length)} recorded command receipts settled.`);
        }
    },
    {
        id: "commands.freshness",
        area: "commands",
        title: "The gateway's published command evidence is fresh",
        run: async (context) => {
            const evidence = readMcpGatewayRuntimeEvidence(context.codexHome);
            if (!evidence) {
                return untested("The gateway has published no runtime evidence on this host.");
            }
            const publishedAt = Date.parse(evidence.publishedAt);
            if (!Number.isFinite(publishedAt)) {
                return untested("The gateway's published evidence carries no readable timestamp.");
            }
            const age = context.now().getTime() - publishedAt;
            if (age > COMMAND_EVIDENCE_FRESHNESS_MS) {
                return untested(
                    `The gateway's published evidence is ${Math.round(age / 1000)}s old, so it does not describe the current state.`
                );
            }
            if (!evidence.commandScheduler) {
                return untested("The gateway has published no command-scheduler evidence on this host.");
            }
            return passed(
                `The gateway's command evidence is ${Math.round(age / 1000)}s old with ${String(evidence.commandScheduler.activeExecutions)} active execution(s).`
            );
        }
    }
];
