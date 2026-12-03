/** Local operator-only recovery. Live requests go through the private
authenticated ingress management socket, never an MCP or coordinator RPC.
*/
import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { ingressControlSocketPath, readIngressControlSecret } from "@simulatorlife/autodev-runtime/platform";

import { writeLine } from "../shared/output.ts";
import { requestLiveXacpxRecovery } from "../shared/router-ingress-client.ts";
import { operatorRecoveryRequestSchema, type XacpxOperatorRecoveryRequest } from "../shared/xacpx-recovery-contract.ts";
import {
    hasXacpxCoordinatorJournal,
    inspectCoordinatorCheckpoint,
    listCoordinatorJournals,
    openXacpxCoordinatorJournal,
    reconcileCoordinatorCheckpoint,
    XacpxJournalLeaseUnavailable
} from "../xacpx/coordinator-journal.ts";
import { unsupportedChoice } from "./command-choice.ts";

export const XACPX_RECOVERY_COMMANDS = [
    "list",
    "inspect",
    "reconcile",
    "inspect-live",
    "reconcile-live",
    "inspect-offline",
    "reconcile-offline"
] as const;

const RECONCILED = "Coordinator reconciled by recorded operator attestation; original receipt evidence preserved and no task replayed.";

async function requestOwnerRecovery(request: XacpxOperatorRecoveryRequest): Promise<unknown> {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
    const token = readIngressControlSecret(codexHome);
    if (!token) throw new ConfigError("Router ingress control secret is not installed.");
    return requestLiveXacpxRecovery(ingressControlSocketPath(codexHome), token, request);
}

export function dispatchXacpxRecoveryCommand(
    command: string,
    arguments_: readonly string[],
    root = path.join(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex"), "run", "xacpx-coordinators"),
    requestOwner = requestOwnerRecovery
): number | Promise<number> {
    if (XACPX_RECOVERY_COMMANDS.every((choice) => choice !== command))
        throw unsupportedChoice("xacpx recovery command", command, XACPX_RECOVERY_COMMANDS);
    if (command === "list") {
        const isDirtyOnly = arguments_.includes("--dirty");
        if (arguments_.some((argument) => argument !== "--dirty") || arguments_.length > 1) {
            throw new ConfigError("xacpx list accepts only an optional --dirty flag.");
        }
        const journals = listCoordinatorJournals(root);
        const filtered = isDirtyOnly ? journals.filter((entry) => entry.mayHaveExecuted || entry.recoveryState !== "none") : journals;
        writeLine(JSON.stringify(filtered, null, 2));
        return 0;
    }
    const isInspect = command.startsWith("inspect");
    const [session, workspace, digest, evidence] = arguments_;
    if (
        !session ||
        !workspace ||
        !path.isAbsolute(workspace) ||
        (isInspect ? arguments_.length !== 2 : arguments_.length !== 4 || !digest || !evidence?.trim())
    )
        throw new ConfigError(
            "xacpx recovery requires <coordinator-session> <absolute-workspace>; reconcile also requires <checkpoint-digest> <verified-cleanup-evidence>."
        );

    const live = async (): Promise<number> => {
        const request = operatorRecoveryRequestSchema.parse(
            isInspect
                ? { action: "inspect", coordinatorSession: session, workspace }
                : {
                      action: "reconcile",
                      coordinatorSession: session,
                      workspace,
                      checkpointDigest: digest,
                      evidence
                  }
        );
        const result = await requestOwner(request);
        if (
            !result ||
            typeof result !== "object" ||
            !("coordinatorSession" in result) ||
            result.coordinatorSession !== session ||
            (!isInspect && (!("reconciled" in result) || result.reconciled !== true))
        ) {
            throw new ConfigError("Invalid live XACPX recovery response; inspect again before retrying.");
        }
        writeLine(isInspect ? JSON.stringify(result, null, 2) : RECONCILED);
        return 0;
    };

    if (command.endsWith("-live")) return live();
    if (!hasXacpxCoordinatorJournal(root, session)) throw new ConfigError("No existing journal for that coordinator.");

    // The exclusive lease is the authoritative ownership check. Prefer the
    // offline path when available; only lease contention routes to the live
    // owner. A corrupt checkpoint or failed reconciliation is never retried
    // against a second authority.
    let journal: ReturnType<typeof openXacpxCoordinatorJournal>;
    try {
        journal = openXacpxCoordinatorJournal(root, session, workspace);
    } catch (error) {
        if (error instanceof XacpxJournalLeaseUnavailable && !command.endsWith("-offline")) return live();
        throw error;
    }
    try {
        const snapshot = journal.previous;
        if (!snapshot) throw new ConfigError("No coordinator checkpoint.");
        if (isInspect) {
            const report = inspectCoordinatorCheckpoint(snapshot, journal.inspectTickets(snapshot.recoveryTickets));
            writeLine(JSON.stringify({ ...report, liveOwner: false }, null, 2));
            return 0;
        }
        reconcileCoordinatorCheckpoint(journal, snapshot, digest!, evidence!);
        writeLine(RECONCILED);
        return 0;
    } finally {
        journal.close();
    }
}
