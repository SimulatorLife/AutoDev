/**
The Commands area: retained workspace lease/process-settlement evidence and
freshness of the gateway command-scheduler publication. A lease is not a
terminal command-task receipt. Never infer command execution success, or
absence of historical execution, from a reclaimed or missing lease.
*/
import { readMcpGatewayRuntimeEvidence } from "@simulatorlife/autodev-runtime/platform";

import { classifyRetainedCommandLease, commandRunDirectories, inspectCommandLeaseRoots } from "../../mcp/commands-main.ts";
import { describeHostedCommandIndexUsage, inspectHostedCommandIndexes } from "../../mcp/hosted-command-index.ts";
import { blocked, passed, type QualificationCheck, untested } from "../types.ts";

/**
How old the gateway's published evidence may be before it stops describing
the current state.
*/
const COMMAND_EVIDENCE_FRESHNESS_MS = 15 * 60 * 1000;

export const commandsChecks: readonly QualificationCheck[] = [
    {
        id: "commands.receipts",
        area: "commands",
        title: "Retained command workspace leases have verified process settlement",
        run: (context) => {
            let roots: ReturnType<typeof inspectCommandLeaseRoots>;
            try {
                roots = inspectCommandLeaseRoots(context.environment, context.home, context.codexHome);
            } catch {
                return blocked(
                    "Command state root configuration could not be resolved safely.",
                    "Inspect the configured AutoDev and gateway state roots."
                );
            }
            const unreadableRoots = roots.filter((root) => root.status === "unreadable").length;
            const leases = roots.flatMap((root) => root.leases);
            const counts = { settled: 0, not_launched: 0, active: 0, unresolved: 0 };
            for (const lease of leases) {
                counts[classifyRetainedCommandLease(lease)] += 1;
            }
            const { settled, not_launched: notStarted, active, unresolved } = counts;
            const detail = `Retained command leases: ${String(settled)} verified settled, ${String(notStarted)} proven not launched, ${String(active)} active, ${String(unresolved)} unresolved; ${String(unreadableRoots)} unreadable run directories.`;
            if (unresolved > 0 || unreadableRoots > 0) {
                return blocked(detail, "Inspect the retained workspace leases with pnpm autodev -- lease list; never replay uncertain work.");
            }
            if (active > 0) return blocked(detail, "Wait for the owning commands to settle; active work is not a failed command.");
            if (settled === 0)
                return untested(
                    detail + " No retained execution-settlement evidence was observed; completed commands may have released their leases."
                );
            return passed(detail + " This is process/lease evidence, not terminal MCP command-task results.");
        }
    },
    {
        id: "commands.hosted-capacity",
        area: "commands",
        title: "Hosted commands have room for another submission",
        run: ({ environment, home, codexHome }) => {
            let indexes: ReturnType<typeof inspectHostedCommandIndexes>;
            try {
                indexes = inspectHostedCommandIndexes(commandRunDirectories(environment, home, codexHome));
            } catch {
                return blocked("The hosted command records could not be read safely.", "Inspect the AutoDev run directory's owner and permissions.");
            }
            if (indexes.length === 0) return untested("No hosted command has been submitted on this host.");
            const unreadable = indexes.filter((index) => index === null).length;
            const full = indexes.filter((index) => index?.isFull === true);
            const summary = `${String(indexes.length)} hosted command scopes: ${String(full.length)} full, ${String(unreadable)} unreadable.`;
            if (full.length > 0) {
                const held = full.map((index) => (index ? `One holds ${describeHostedCommandIndexUsage(index)}.` : "")).join(" ");
                return blocked(
                    `${summary} ${held}`,
                    "Collect or cancel the commands in progress; records with an unknown outcome are never removed to make room."
                );
            }
            if (unreadable > 0) return blocked(summary, "Inspect the unreadable records; new hosted commands in those scopes are refused.");
            return passed(summary);
        }
    },
    {
        id: "commands.freshness",
        area: "commands",
        title: "The gateway's published command evidence is fresh",
        run: (context) => {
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
                return untested(`The gateway's published evidence is ${Math.round(age / 1000)}s old, so it does not describe the current state.`);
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
