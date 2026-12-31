/**
Local operator recovery through the journal or private ingress socket.
*/
import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { ingressControlSocketPath } from "@simulatorlife/autodev-runtime/platform";

import {
    coordinatorJournalDirectory,
    CoordinatorJournalLeaseUnavailable,
    hasCoordinatorJournal,
    inspectCoordinatorJournal,
    isDirtyCoordinatorJournal,
    listCoordinatorJournalSummaries,
    reconcileCoordinatorJournal
} from "../router/xacpx-journal.ts";
import { readIngressControlSecret, requestLiveXacpxRecovery, requestTurnRecovery } from "../shared/router-ingress-client.ts";
import {
    type TurnInspection,
    turnInspectionSchema,
    type TurnRecoveryRequest,
    turnSettledSchema,
    type TurnSettlement
} from "../shared/turn-recovery-contract.ts";
import { operatorRecoveryRequestSchema, type XacpxOperatorRecoveryRequest } from "../shared/xacpx-recovery-contract.ts";

type XacpxRecoveryTarget = {
    readonly coordinatorSession: string;
    readonly workspace: string;
};

type XacpxRecoveryReconciliation = XacpxRecoveryTarget & {
    readonly checkpointDigest: string;
    readonly evidence: string;
};

type XacpxRecoveryMode = "automatic" | "live" | "offline";

/**
The recovery effects used by the canonical Incur command definitions. A
caller may inject the journal root and live owner request for isolated tests.
*/
export interface XacpxRecoveryCommandBackend {
    list(isDirtyOnly: boolean): readonly unknown[];
    inspect(target: XacpxRecoveryTarget, mode: XacpxRecoveryMode): Promise<unknown>;
    reconcile(target: XacpxRecoveryReconciliation, mode: XacpxRecoveryMode): Promise<string>;
    inspectTurn(reservationId: string): Promise<TurnInspection>;
    settleTurn(settlement: TurnSettlement): Promise<string>;
}

const RECONCILED = "Coordinator reconciled by recorded operator attestation; original receipt evidence preserved and no task replayed.";

/**
Send one request over the private control socket with the operator's own secret.
*/
function askIngress<Request>(send: (socket: string, token: string, request: Request) => Promise<unknown>): (request: Request) => Promise<unknown> {
    return (request) => {
        const codexHome = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
        const token = readIngressControlSecret(codexHome);
        if (!token) throw new ConfigError("Router ingress control secret is not installed.");
        return send(ingressControlSocketPath(codexHome), token, request);
    };
}

function validateLiveRecoveryResponse(result: unknown, target: XacpxRecoveryTarget, isReconcile: boolean): void {
    if (
        !result ||
        typeof result !== "object" ||
        !("coordinatorSession" in result) ||
        result.coordinatorSession !== target.coordinatorSession ||
        (isReconcile && (!("reconciled" in result) || result.reconciled !== true))
    ) {
        throw new ConfigError("Invalid live XACPX recovery response; inspect again before retrying.");
    }
}

/**
Creates the local recovery backend. Automatic recovery prefers the exclusive
offline journal lease and reaches the live owner only on lease contention.
Corrupt evidence and failed reconciliation are never retried against another
authority.
*/
export function createXacpxRecoveryCommandBackend(
    root = coordinatorJournalDirectory(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex")),
    requestOwner: (request: XacpxOperatorRecoveryRequest) => Promise<unknown> = askIngress(requestLiveXacpxRecovery),
    requestTurn: (request: TurnRecoveryRequest) => Promise<unknown> = askIngress(requestTurnRecovery)
): XacpxRecoveryCommandBackend {
    const inspectLive = async (target: XacpxRecoveryTarget): Promise<unknown> => {
        const request = operatorRecoveryRequestSchema.parse({ action: "inspect", ...target });
        const result = await requestOwner(request);
        validateLiveRecoveryResponse(result, target, false);
        return result;
    };

    const reconcileLive = async (target: XacpxRecoveryReconciliation): Promise<string> => {
        const request = operatorRecoveryRequestSchema.parse({ action: "reconcile", ...target });
        const result = await requestOwner(request);
        validateLiveRecoveryResponse(result, target, true);
        return RECONCILED;
    };

    return {
        list: (isDirtyOnly) => {
            const journals = listCoordinatorJournalSummaries(root);
            return isDirtyOnly ? journals.filter(isDirtyCoordinatorJournal) : journals;
        },
        inspect(target, mode) {
            return Promise.try(() => {
                if (mode === "live") return inspectLive(target);
                if (!hasCoordinatorJournal(root, target.coordinatorSession)) throw new ConfigError("No existing journal for that coordinator.");
                try {
                    return {
                        ...inspectCoordinatorJournal(root, target.coordinatorSession, target.workspace),
                        liveOwner: false
                    };
                } catch (error) {
                    if (mode === "automatic" && error instanceof CoordinatorJournalLeaseUnavailable) return inspectLive(target);
                    throw error;
                }
            });
        },
        inspectTurn: async (reservationId) => turnInspectionSchema.parse(await requestTurn({ action: "inspect", reservationId })),
        settleTurn: async (settlement) => {
            turnSettledSchema.parse(await requestTurn({ action: "settle", ...settlement }));
            return `Turn ${settlement.reservationId} settled on your recorded statement; the capacity it held is free and nothing was replayed.`;
        },
        reconcile(target, mode) {
            return Promise.try(() => {
                if (mode === "live") return reconcileLive(target);
                if (!hasCoordinatorJournal(root, target.coordinatorSession)) throw new ConfigError("No existing journal for that coordinator.");
                try {
                    reconcileCoordinatorJournal(root, target.coordinatorSession, target.workspace, target.checkpointDigest, target.evidence);
                    return RECONCILED;
                } catch (error) {
                    if (mode === "automatic" && error instanceof CoordinatorJournalLeaseUnavailable) return reconcileLive(target);
                    throw error;
                }
            });
        }
    };
}
