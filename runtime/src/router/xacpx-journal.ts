/**
The router layer's gateway to the XACPX coordinator journal.

The architecture policy keeps the CLI and the Control API off the XACPX layer:
only the router layer may depend on `runtime-xacpx`. This module is that one
place in the router layer, so it owns the operator-facing journal operations
those two callers need -- listing journals, inspecting and reconciling a
coordinator checkpoint, and reading retained task evidence -- while the XACPX
layer keeps owning the journal itself. The journal handle, its lease and its
checkpoint format stay behind this surface.
*/
import type { DelegatedTaskEvidence, DelegatedTaskList, DelegatedTaskLookup } from "@simulatorlife/autodev-core";
import { countSessionHookDenials, readScopedCodexTurnDiagnostics } from "@simulatorlife/autodev-data/diagnostics";

import type { ScopedCoordinatorTaskLookup } from "../shared/scoped-task-evidence.ts";
import {
    type CoordinatorJournalSummary,
    hasXacpxCoordinatorJournal,
    inspectCoordinatorCheckpoint,
    listCoordinatorJournals,
    listCoordinatorTasks,
    lookupCoordinatorTask,
    lookupScopedCoordinatorTaskEvidence,
    openXacpxCoordinatorJournal,
    reconcileCoordinatorCheckpoint,
    searchCoordinatorTasks,
    xacpxCoordinatorJournalDirectory,
    XacpxJournalLeaseUnavailable
} from "../xacpx/coordinator-journal.ts";

/**
The summary of one persisted coordinator journal.

The XACPX layer owns the journal's read model; the router re-exports the type
so the router layer reaches the XACPX layer through this module alone.
*/
export type { ScopedCoordinatorTaskLookup } from "../shared/scoped-task-evidence.ts";
export type { CoordinatorJournalSummary } from "../xacpx/coordinator-journal.ts";

/**
The operator's view of one coordinator checkpoint.
*/
export type CoordinatorCheckpointReport = ReturnType<typeof inspectCoordinatorCheckpoint>;

/**
The journal's exclusive lease belongs to a live owner.

Only lease contention may be routed to the live owner; every other failure is
the offline path's own answer and is never retried against a second authority.
*/
export class CoordinatorJournalLeaseUnavailable extends Error {
    constructor() {
        super("XACPX coordinator journal still has a live owner or its lease is unavailable.");
    }
}

/**
Where the coordinator journals of one Codex home live.
*/
export function coordinatorJournalDirectory(codexHome: string): string {
    return xacpxCoordinatorJournalDirectory(codexHome);
}

/**
Every persisted coordinator journal under the root.
*/
export function listCoordinatorJournalSummaries(root: string): readonly CoordinatorJournalSummary[] {
    return listCoordinatorJournals(root);
}

/**
Whether a coordinator journal still needs operator attention.

A journal is dirty when it may have executed, or when its recovery state is
anything other than a clean "none".
*/
export function isDirtyCoordinatorJournal(summary: CoordinatorJournalSummary): boolean {
    return summary.mayHaveExecuted || summary.recoveryState !== "none";
}

/**
Whether a coordinator session has a journal at all.

This is the one journal question that must be answerable without creating
anything: opening a journal creates its directory, so the existence check has
to come first.
*/
export function hasCoordinatorJournal(root: string, session: string): boolean {
    return hasXacpxCoordinatorJournal(root, session);
}

/**
Open the journal the operator owns, or report that a live owner holds it.
*/
function openOwnedCoordinatorJournal(root: string, session: string, workspace: string): ReturnType<typeof openXacpxCoordinatorJournal> {
    try {
        return openXacpxCoordinatorJournal(root, session, workspace);
    } catch (error) {
        if (error instanceof XacpxJournalLeaseUnavailable) throw new CoordinatorJournalLeaseUnavailable();
        throw error;
    }
}

/**
Inspect the checkpoint of a coordinator journal the operator owns.
*/
export function inspectCoordinatorJournal(root: string, session: string, workspace: string): CoordinatorCheckpointReport {
    const journal = openOwnedCoordinatorJournal(root, session, workspace);
    try {
        const snapshot = journal.previous;
        if (!snapshot) throw new Error("No coordinator checkpoint.");
        return inspectCoordinatorCheckpoint(snapshot, journal.inspectTickets(snapshot.recoveryTickets));
    } finally {
        journal.close();
    }
}

/**
Reconcile a coordinator checkpoint the operator owns, by operator attestation.

Only the exact inspected checkpoint can be reconciled, and the receipts of that
inspection are what the attestation is bound to.
*/
export function reconcileCoordinatorJournal(root: string, session: string, workspace: string, digest: string, evidence: string): void {
    const journal = openOwnedCoordinatorJournal(root, session, workspace);
    try {
        const snapshot = journal.previous;
        if (!snapshot) throw new Error("No coordinator checkpoint.");
        reconcileCoordinatorCheckpoint(journal, snapshot, digest, evidence);
    } finally {
        journal.close();
    }
}

/**
Read retained task evidence from the coordinator journals.

Only the task's own metadata is exposed: no prompt, output, worker handle or
journal internals reach the caller, and an incomplete scan cannot establish a
missing or unique identity.
*/
export function lookupRetainedTaskEvidence(root: string, taskId: string): DelegatedTaskLookup {
    return lookupCoordinatorTask(root, taskId);
}

/**
No qualified native evidence for a task: unknown, never zero.
*/
export const UNAVAILABLE_TASK_DIAGNOSTICS = {
    diagnostics: { coverage: "unavailable", metrics: null },
    hookDenials: { coverage: "unavailable", byPolicy: null }
} as const;

/**
Read one task's retained lifecycle metadata under the current trusted
coordinator/binding scope. Never fall back to the operator's global lookup.
Diagnostics are numeric evidence from the task's own native session and from
the hook log under `diagnosticsHome`; null leaves them out.
*/
export function lookupRetainedScopedTaskEvidence(
    root: string,
    scope: ScopedCoordinatorTaskLookup,
    taskId: string,
    diagnosticsHome: string | null = null
): DelegatedTaskLookup {
    const { lifecycle, diagnostic, nativeOrigin } = lookupScopedCoordinatorTaskEvidence(root, scope, taskId, diagnosticsHome !== null);
    if (diagnosticsHome === null || lifecycle.status !== "resolved") return lifecycle;
    if (!diagnostic || !nativeOrigin || diagnostic.interval.status !== "candidate") {
        return { ...lifecycle, ...UNAVAILABLE_TASK_DIAGNOSTICS };
    }
    const { startExclusive, endExclusive } = diagnostic.interval;
    return {
        ...lifecycle,
        diagnostics: readScopedCodexTurnDiagnostics({
            nativeRoot: nativeOrigin.nativeRoot,
            nativeThreadId: nativeOrigin.nativeThreadId,
            cwd: nativeOrigin.cwd,
            rolloutPath: nativeOrigin.rolloutPath,
            startExclusive,
            endExclusive
        }),
        hookDenials: countSessionHookDenials(diagnosticsHome, {
            session: diagnostic.workerSession,
            role: lifecycle.task.role,
            startExclusive,
            endExclusive
        })
    };
}

/**
List the newest retained tasks with totals: one authenticated scope's own, or
every coordinator's for the operator when `scope` is null.
*/
export function listRetainedTaskEvidence(root: string, scope: ScopedCoordinatorTaskLookup | null, limit: number): DelegatedTaskList {
    return listCoordinatorTasks(root, scope, limit);
}

/**
Search retained task metadata across coordinator journals without exposing
prompts, output, worker handles, or journal internals.
*/
export function searchRetainedTaskEvidence(root: string, query: string, limit: number): readonly DelegatedTaskEvidence[] {
    return searchCoordinatorTasks(root, query, limit);
}
