import { createHash } from "node:crypto";
import path from "node:path";

import type { ChangeAttributionLedgerRecord } from "@simulatorlife/autodev-core";
import { readChangeAttributionLedger } from "@simulatorlife/autodev-data/diagnostics";

import { appendChangeAttributionRecord, changeAttributionLedgerPath } from "../telemetry/change-attribution-ledger.ts";
import type { ChatgptGoalScope, ChatgptGoalStore } from "./chatgpt-goals.ts";

function goalProgressReceiptIdentity(record: ChangeAttributionLedgerRecord): string {
    return createHash("sha256").update("ledger:").update(record.eventId).digest("hex");
}

/**
Only operation-confirmed receipts marked at authenticated goal admission may
earn credit. Old diagnostic-only events are deliberately not backfilled: their
identity cannot be joined to historical goal progress fingerprints.
*/
function isGoalProgressReceipt(record: ChangeAttributionLedgerRecord, goalId: string): boolean {
    return (
        record.goalProgressReceipt === true &&
        record.goalId === goalId &&
        (record.kind === "git_commit" ? record.filesChanged > 0 : record.lineStatus !== "unavailable")
    );
}

export function appendGoalMutationReceipt(
    record: ChangeAttributionLedgerRecord,
    goal: { readonly scope: ChatgptGoalScope; readonly goalId: string } | undefined,
    goals: ChatgptGoalStore | undefined,
    codexHome: string | undefined
): void {
    const receipt: ChangeAttributionLedgerRecord = goal && record.goalId === goal.goalId ? { ...record, goalProgressReceipt: true } : record;
    const outcome = appendChangeAttributionRecord(receipt, { codexHome });
    if (outcome === "written" && goal && goals && isGoalProgressReceipt(receipt, goal.goalId)) {
        goals.recordWorkspaceMutation(goal.scope, {
            expectedGoalId: goal.goalId,
            observedAt: receipt.timestamp,
            observedProgress: goalProgressReceiptIdentity(receipt)
        });
    }
}

/**
Repair a crash between durable receipt append and goal credit, including
settled delegated work whose tool response never reached the parent. Only the
existing private ledger supplies evidence; task success and elapsed time do not.
*/
export function reconcileGoalMutationReceipts(goals: ChatgptGoalStore, scope: ChatgptGoalScope, expectedGoalId: string, codexHome?: string): void {
    const goal = goals.get(scope).goal;
    if (goal?.id !== expectedGoalId || goal.status !== "open") return;
    const known = new Set(goal.workspaceProgressOperations);
    const ledgerPath = changeAttributionLedgerPath(codexHome);
    const stateHome = path.dirname(path.dirname(ledgerPath));
    const ledger = readChangeAttributionLedger(stateHome);
    for (const record of ledger.records) {
        if (!isGoalProgressReceipt(record, expectedGoalId)) continue;
        const signature = goalProgressReceiptIdentity(record);
        if (known.has(signature)) continue;
        if (goals.recordWorkspaceMutation(scope, { expectedGoalId, observedAt: record.timestamp, observedProgress: signature })) {
            known.add(signature);
        }
    }
}
