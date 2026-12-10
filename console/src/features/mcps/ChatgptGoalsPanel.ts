import type {
    ChatgptGoalBrowserRecoveryView,
    ChatgptGoalBrowserTabView,
    ChatgptGoalCheckpointView,
    ChatgptGoalDispatchAttemptView,
    ChatgptGoalEvidenceView,
    ChatgptGoalObservationReferenceView,
    ChatgptGoalObservedCheckView,
    ChatgptGoalOperatorView,
    ChatgptGoalProbeEvidence,
    ChatgptGoalsStatus,
    ChatgptGoalStatusView
} from "@simulatorlife/autodev-core";
import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { TextField } from "../../components/forms/TextField.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import {
    NOT_OBSERVED_LABEL,
    NOT_OBSERVED_STATUS,
    NOT_OBSERVED_VALUE,
    StatusBadge,
    type StatusBadgeStatus
} from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ACTION_LINK_CLASS, MONO_META_CLASS, MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";

export interface ChatgptGoalsPanelProperties {
    readonly goals: ChatgptGoalsStatus | null;
}

const ACTION = "/api/mcp-gateway/goals";

function panelStatus(goals: ChatgptGoalsStatus | null): {
    readonly status: StatusBadgeStatus;
    readonly label: string;
} {
    if (goals === null) return { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL };
    const orphanedCount = goals.goals.filter((goal) => goal.orphaned).length;
    const activeCount = goals.goals.filter((goal) => !goal.orphaned && goal.status !== "completed" && goal.status !== "cancelled").length;
    // A badge speaks the Console's word, so the count carries the state word
    // the panel is about rather than the gateway's adjective.
    const activeLabel = activeCount === 0 ? "No active goals" : `${String(activeCount)} Active goal${activeCount === 1 ? "" : "s"}`;
    return orphanedCount > 0
        ? { status: "warning", label: `${activeLabel} · ${String(orphanedCount)} Orphaned goal${orphanedCount === 1 ? "" : "s"}` }
        : { status: "ready", label: activeLabel };
}

/**
The Console's word for a goal's state.

The persisted status belongs to the gateway. A badge that shows it verbatim
puts the stored contract in front of the operator, so every state is named the
way the Console names a state everywhere else.
*/
const GOAL_STATUS_LABEL: Record<ChatgptGoalStatusView, string> = {
    open: "In progress",
    paused: "Paused",
    blocked: "Blocked",
    completed: "Completed",
    cancelled: "Cancelled"
};

function goalBadgeStatus(status: ChatgptGoalOperatorView["status"]): StatusBadgeStatus {
    if (status === "completed") return "ready";
    if (status === "open") return "info";
    if (status === "paused") return "warning";
    return "error";
}

/**
The evidence badge summarizes what the gateway itself observed: outstanding
results the agent must explain, runs still settling, or only passes.
*/
function evidenceBadge(evidence: ChatgptGoalEvidenceView): { readonly status: StatusBadgeStatus; readonly label: string } {
    if (evidence.outstanding.length > 0) return { status: "warning", label: `Observed: ${String(evidence.outstanding.length)} outstanding` };
    if (evidence.pending.length > 0) return { status: "info", label: `Observed: ${String(evidence.pending.length)} pending` };
    if (evidence.passed.length > 0) return { status: "ready", label: `Observed: ${String(evidence.passed.length)} passing` };
    return { status: NOT_OBSERVED_STATUS, label: "Observed: none" };
}

function hiddenField(name: string, value: string): React.ReactElement {
    return React.createElement("input", { type: "hidden", name, value });
}

function actionForm(
    goal: ChatgptGoalOperatorView,
    action: "pause" | "resume" | "cancel" | "clear",
    label: string,
    variant: "secondary" | "destructive" = "secondary"
): React.ReactElement {
    return React.createElement(
        "form",
        {
            method: "POST",
            action: ACTION,
            key: action,
            // A form is a landmark, and a landmark a reader cannot name is one
            // they cannot jump to.
            "aria-label": `${label} the goal`
        },
        hiddenField("action", action),
        hiddenField("recordKey", goal.recordKey),
        hiddenField("expectedRevision", String(goal.revision)),
        action === "clear"
            ? React.createElement(TextField, {
                  id: `goal-settlement-${goal.recordKey}`,
                  name: "reason",
                  label: "How did you verify the goal’s work settled?",
                  maxLength: 300,
                  required: true
              })
            : null,
        React.createElement(Button, { type: "submit", variant }, label)
    );
}

function reconcileForm(goal: ChatgptGoalOperatorView, dispatchId: string, outcome: "acknowledged" | "cancelled", label: string): React.ReactElement {
    return React.createElement(
        "form",
        {
            method: "POST",
            action: ACTION,
            key: `reconcile-${outcome}`,
            // A form is a landmark, and a landmark a reader cannot name is one
            // they cannot jump to.
            "aria-label": `${label} the ambiguous dispatch`
        },
        hiddenField("action", "reconcile_ambiguous"),
        hiddenField("recordKey", goal.recordKey),
        hiddenField("expectedRevision", String(goal.revision)),
        hiddenField("dispatchId", dispatchId),
        hiddenField("outcome", outcome),
        React.createElement(Button, { type: "submit", variant: "secondary" }, label)
    );
}

function goalActions(goal: ChatgptGoalOperatorView): React.ReactElement[] {
    const actions: React.ReactElement[] = [];
    const inFlight = goal.inFlightDispatch;
    const isDispatchUnresolved = inFlight?.status === "claimed" || inFlight?.status === "ambiguous";
    if (goal.recordVersion === 2 && !goal.orphaned) {
        if (goal.status === "open") {
            actions.push(actionForm(goal, "pause", "Pause"));
        }
        const canResume =
            (goal.status === "paused" || goal.status === "blocked") &&
            goal.remainingBudget.continuationsRemaining > 0 &&
            goal.remainingBudget.wallTimeMinutesRemaining > 0 &&
            !isDispatchUnresolved &&
            goal.clearBlockedReason === null;
        if (canResume) {
            actions.push(actionForm(goal, "resume", "Resume"));
        }
        if (goal.status !== "cancelled" && goal.status !== "completed") {
            actions.push(actionForm(goal, "cancel", "Cancel", "destructive"));
        }
    }
    if (goal.recordVersion === 2 && inFlight?.status === "ambiguous") {
        actions.push(
            reconcileForm(goal, inFlight.dispatchId, "acknowledged", "Reconcile as delivered"),
            reconcileForm(goal, inFlight.dispatchId, "cancelled", "Reconcile as not delivered")
        );
    } else if (!isDispatchUnresolved && goal.clearBlockedReason === null) {
        actions.push(actionForm(goal, "clear", "Clear", "destructive"));
    }
    return actions;
}

function observationLabel(observation: ChatgptGoalObservationReferenceView): string {
    const scope = observation.scope ? ` (${observation.scope})` : "";
    const freshness = observation.freshness === "fresh" ? "" : ` [${observation.freshness}]`;
    return `${observation.name}${scope}${freshness}`;
}

function formatEvidence(evidence: ChatgptGoalEvidenceView): string {
    const parts: string[] = [];
    if (evidence.outstanding.length > 0) {
        parts.push(`outstanding: ${evidence.outstanding.map((entry) => `${observationLabel(entry)} ${entry.outcome}`).join(", ")}`);
    }
    if (evidence.pending.length > 0) {
        parts.push(`pending: ${evidence.pending.map(observationLabel).join(", ")}`);
    }
    if (evidence.passed.length > 0) {
        parts.push(`passed: ${evidence.passed.map(observationLabel).join(", ")}`);
    }
    return parts.length > 0 ? parts.join(" · ") : "None observed yet";
}

function goalCardHeader(goal: ChatgptGoalOperatorView): React.ReactElement {
    const badges = React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-2" },
        React.createElement("strong", { className: "text-sm" }, goal.title),
        React.createElement(StatusBadge, {
            status: goalBadgeStatus(goal.status),
            label: GOAL_STATUS_LABEL[goal.status]
        }),
        React.createElement(StatusBadge, evidenceBadge(goal.evidence)),
        goal.orphaned
            ? React.createElement(StatusBadge, {
                  status: "warning",
                  label: goal.recordVersion === 1 ? "Orphaned legacy v1" : "Orphaned binding"
              })
            : null
    );
    const revisionTag = React.createElement("span", { className: MONO_META_CLASS }, `rev ${String(goal.revision)} · v${String(goal.recordVersion)}`);
    return React.createElement("div", { className: "flex flex-wrap items-center justify-between gap-2" }, badges, revisionTag);
}

function delegatedWorkDetails(work: ChatgptGoalOperatorView["delegatedWork"]): React.ReactNode {
    if (!work) return "No coordinator checkpoint available";
    const unobserved =
        work.unobservedTasks > 0
            ? React.createElement(
                  "li",
                  { key: "unobserved" },
                  `${String(work.unobservedTasks)} coordinator task(s) have no observed goal association`
              )
            : null;
    const unobservedPeers =
        work.peers.unobserved > 0
            ? React.createElement(
                  "li",
                  { key: "unobserved-peers" },
                  `${String(work.peers.unobserved)} peer request(s) have no observed goal association`
              )
            : null;
    if (!unobserved && !unobservedPeers && work.totalTasks === 0 && work.peers.total === 0) return "No tasks attributed to this goal";
    const remaining = work.totalTasks - work.tasks.length;
    const remainingPeers = work.peers.total - work.peers.requests.length;
    return React.createElement(
        "ul",
        { className: "space-y-1 break-words" },
        unobserved,
        ...work.tasks.map((task) => {
            const agent = task.agent === task.role ? task.agent : `${task.agent} (${task.role})`;
            return React.createElement(
                "li",
                { key: task.taskId, title: task.updatedAt },
                `${agent} · ${task.status.replaceAll("_", " ")} · `,
                React.createElement(
                    NavigationLink,
                    { href: `/usage?${new URLSearchParams({ taskId: task.taskId })}`, className: ACTION_LINK_CLASS },
                    task.taskId
                )
            );
        }),
        remaining > 0 ? React.createElement("li", { key: "remaining" }, `${String(remaining)} more in the coordinator journal`) : null,
        unobservedPeers,
        ...work.peers.requests.map((peer) =>
            React.createElement(
                "li",
                { key: `peer:${peer.requestId}`, title: peer.updatedAt },
                `Peer → ${peer.target} · ${peer.status.replaceAll("_", " ")} · ${peer.requestId}`
            )
        ),
        remainingPeers > 0
            ? React.createElement("li", { key: "remaining-peers" }, `${String(remainingPeers)} more peer request(s) in the coordinator journal`)
            : null
    );
}

const COMMANDS_RECOVERY_LABELS = {
    busy: "A recovery lease protects an active execution",
    unavailable: "Command cleanup could not be verified",
    idle: "No active recovery guard observed"
} as const satisfies Record<NonNullable<ChatgptGoalOperatorView["commandsRecovery"]>, string>;

function formatLiveness(goal: ChatgptGoalOperatorView): React.ReactNode {
    const liveness = goal.liveness;
    // Liveness is kept on the goal record and written once a continuation is
    // tracked. A goal that never dispatched one has no liveness to report,
    // which the record states; only a goal that did dispatch and carries none
    // leaves its liveness unobserved.
    // A completed or cancelled goal will not be continued again, so it has
    // no liveness to report; its record may also predate liveness tracking.
    if (!liveness) {
        if (goal.status === "completed" || goal.status === "cancelled") return "Not applicable (goal settled)";
        return goal.observedUsage.continuationsDispatched === 0 ? "No continuation tracked yet" : NOT_OBSERVED_VALUE;
    }
    const parts: React.ReactNode[] = [];
    if (liveness.waitReason) {
        const label = liveness.waitDetail ? `${liveness.waitReason}: ${liveness.waitDetail}` : liveness.waitReason;
        parts.push(liveness.overdue ? `Overdue · ${label}` : label);
    } else if (liveness.pendingTurnKey) {
        parts.push(liveness.overdue ? "Overdue pending continuation" : "Pending continuation");
    } else {
        parts.push("Idle");
    }
    if (liveness.prerequisiteIds.length > 0) {
        parts.push(` · waiting on ${liveness.prerequisiteIds.join(", ")}`);
    }
    if (liveness.nextRecoveryAction) {
        parts.push(` · next: ${liveness.nextRecoveryAction}`);
    }
    if (liveness.lastSettlementAt) {
        parts.push(" · last settlement ", React.createElement(InstantDisplay, { value: liveness.lastSettlementAt, label: "Last settlement" }));
        if (liveness.lastSettlementSummary) parts.push(` (${liveness.lastSettlementSummary})`);
    }
    if (liveness.lastObservedAt) {
        parts.push(" · observed ", React.createElement(InstantDisplay, { value: liveness.lastObservedAt, label: "Last observed" }));
    }
    return React.createElement(React.Fragment, null, ...parts);
}

function formatProviderWait(wait: NonNullable<ChatgptGoalOperatorView["providerWait"]>): React.ReactNode {
    const label = {
        pending: "Awaiting Router verdict",
        waiting: "No eligible provider",
        available: "Eligible at last check",
        unobservable: "Router readiness unavailable"
    }[wait.state];
    return React.createElement(
        React.Fragment,
        null,
        `${wait.role} · ${label}`,
        " · requested ",
        React.createElement(InstantDisplay, { value: wait.requestedAt, label: "Resource wait requested" }),
        wait.lastCheckedAt
            ? React.createElement(
                  React.Fragment,
                  null,
                  " · checked ",
                  React.createElement(InstantDisplay, { value: wait.lastCheckedAt, label: "Provider readiness checked" })
              )
            : null,
        wait.nextCheckAt
            ? React.createElement(
                  React.Fragment,
                  null,
                  " · next check ",
                  React.createElement(InstantDisplay, { value: wait.nextCheckAt, label: "Next provider readiness check" })
              )
            : null
    );
}

function formatProgressEvidence(goal: ChatgptGoalOperatorView): string {
    const evidence = goal.progressEvidence;
    if (!evidence) return NOT_OBSERVED_LABEL;
    const summary = `${String(evidence.workspaceMutations)} workspace · ${String(evidence.delegatedDeliverables)} delegated · ${String(evidence.validationChecks)} checks`;
    const last = evidence.lastEvaluation;
    return last ? `${summary} · last: ${last.outcome} (${last.reason})` : summary;
}

function goalDetailGrid(goal: ChatgptGoalOperatorView): React.ReactElement {
    const activeMinutes = Math.round(goal.remainingBudget.activeElapsedMs / 60_000);
    const progressText = goal.progressSummary ? `${String(goal.progressPercent)}% — ${goal.progressSummary}` : `${String(goal.progressPercent)}%`;
    const accepted = goal.observedUsage.continuationsDispatched;
    const reserved = goal.budget.maxContinuations - accepted - goal.remainingBudget.continuationsRemaining;
    const held = reserved > 0 ? ` · ${String(reserved)} reserved` : "";
    const budgetText = `${String(accepted)}/${String(goal.budget.maxContinuations)} turns used${held} · ${String(activeMinutes)}/${String(goal.budget.maxWallTimeMinutes)} min · ${String(goal.observedUsage.consecutiveNoProgress)}/${String(goal.budget.maxNoProgressContinuations)} no-progress`;
    const checksText = formatEvidence(goal.evidence);
    const requirementsText = goal.userRequirements.length > 0 ? goal.userRequirements.join("; ") : "None recorded";
    const criteriaText = goal.acceptanceCriteria.length > 0 ? goal.acceptanceCriteria.join("; ") : "None recorded";
    const remainingText = goal.remainingWork.length > 0 ? goal.remainingWork.join("; ") : "None recorded";

    const conversationSpan = React.createElement("span", { className: "font-mono text-sm" }, goal.conversationKey ?? "Unattributed");
    const workspaceSpan = React.createElement("span", { className: "break-all font-mono text-sm" }, goal.workspace ?? "Not bound");

    return React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Conversation" }, conversationSpan),
        React.createElement(DetailValue, { label: "Workspace" }, workspaceSpan),
        goal.objective && goal.objective !== goal.title ? React.createElement(DetailValue, { label: "Original objective" }, goal.objective) : null,
        React.createElement(DetailValue, { label: "Role" }, goal.role ?? NOT_OBSERVED_VALUE),
        React.createElement(DetailValue, { label: "Reported progress" }, progressText),
        React.createElement(DetailValue, { label: "Continuation budget" }, budgetText),
        goal.liveness === undefined ? null : React.createElement(DetailValue, { label: "Continuation liveness" }, formatLiveness(goal)),
        goal.providerWait ? React.createElement(DetailValue, { label: "Required delegated role" }, formatProviderWait(goal.providerWait)) : null,
        goal.progressEvidence === undefined
            ? null
            : React.createElement(DetailValue, { label: "Observed progress evidence" }, formatProgressEvidence(goal)),
        React.createElement(DetailValue, { label: "Gateway-observed checks" }, checksText),
        React.createElement(DetailValue, { label: "User requirements" }, requirementsText),
        React.createElement(DetailValue, { label: "Acceptance criteria" }, criteriaText),
        React.createElement(DetailValue, { label: "Remaining work" }, remainingText),
        React.createElement(
            DetailValue,
            { label: "Commands recovery" },
            goal.commandsRecovery ? COMMANDS_RECOVERY_LABELS[goal.commandsRecovery] : NOT_OBSERVED_VALUE
        ),
        React.createElement(DetailValue, { label: "Workspace session delegation" }, delegatedWorkDetails(goal.delegatedWork))
    );
}

function historyRow(key: string, label: string, metadata: React.ReactNode, detail?: string | null): React.ReactElement {
    return React.createElement(
        "li",
        { key, className: "space-y-1 rounded border border-border p-2" },
        React.createElement("div", { className: "font-medium" }, label),
        React.createElement("div", { className: MUTED_BODY_CLASS }, metadata),
        detail ? React.createElement("p", { className: "break-words" }, detail) : null
    );
}

function checkpointRow(checkpoint: ChatgptGoalCheckpointView): React.ReactElement {
    const status = checkpoint.status.replaceAll("_", " ");
    return historyRow(
        `${checkpoint.revision}:${checkpoint.recordedAt}`,
        `Revision ${String(checkpoint.revision)} · ${status} · ${String(checkpoint.progressPercent)}% reported`,
        // A moment is shown through the Console's one toggle: the reader hears
        // "2 hours ago" and can open the full date in their own zone.
        React.createElement(
            React.Fragment,
            null,
            React.createElement(InstantDisplay, { value: checkpoint.recordedAt, label: "Checkpoint recorded" }),
            ` · Remaining items ${String(checkpoint.remainingWorkCount)} · Passing checks ${String(checkpoint.passedCheckCount)}`
        ),
        checkpoint.progressSummary
    );
}

const deliveryEvidenceLabel = {
    acknowledgment: "acknowledged, delivery not observed",
    observed_turn: "delivery observed in enrolled tab",
    authenticated_lookup: "delivery confirmed by authenticated conversation lookup",
    operator: "operator-reconciled"
} as const satisfies Record<NonNullable<ChatgptGoalDispatchAttemptView["deliveryEvidence"]>, string>;

function dispatchRow(attempt: ChatgptGoalDispatchAttemptView): React.ReactElement {
    const mode = attempt.mode === "automatic" ? "Automatic" : "User-confirmed";
    // Every moment is shown through the Console's one toggle, so the reader
    // hears "2 hours ago" and can open the full date in their own zone.
    const times: React.ReactNode[] = ["Requested ", React.createElement(InstantDisplay, { value: attempt.requestedAt, label: "Dispatch requested" })];
    if (attempt.claimedAt) {
        times.push(" · Claimed ", React.createElement(InstantDisplay, { value: attempt.claimedAt, label: "Dispatch claimed" }));
    }
    if (attempt.settledAt) {
        times.push(" · Settled ", React.createElement(InstantDisplay, { value: attempt.settledAt, label: "Dispatch settled" }));
    }
    times.push(" · ", attempt.dispatchId);
    const evidence = attempt.deliveryEvidence ? ` · ${deliveryEvidenceLabel[attempt.deliveryEvidence]}` : "";
    return historyRow(attempt.dispatchId, `${mode} · ${attempt.status}${evidence} · revision ${String(attempt.revision)}`, times, attempt.reason);
}

function checkRow(check: ChatgptGoalObservedCheckView): React.ReactElement {
    const source = check.source === "gateway_command" ? "Commands" : "XACPX validator";
    const metadata = React.createElement(
        React.Fragment,
        null,
        "Observed ",
        React.createElement(InstantDisplay, { value: check.observedAt, label: "Check observed" }),
        check.invalidatedAt
            ? React.createElement(
                  React.Fragment,
                  null,
                  " · Invalidated ",
                  React.createElement(InstantDisplay, { value: check.invalidatedAt, label: "Check invalidated" })
              )
            : null,
        // The Commands task names the one run every observation of it updated.
        check.executionId ? ` · Task ${check.executionId}` : null
    );
    const stale = check.stale ? " · stale" : "";
    const scope = check.scope ? ` (${check.scope})` : "";
    return historyRow(check.id, `${check.name}${scope} · ${source} · ${check.outcome}${stale}`, metadata, check.detail);
}

/**
The completion record keeps the agent's assessment apart from what the
gateway observed: each criterion says whether observations back it.
*/
function completionRows(completion: NonNullable<ChatgptGoalOperatorView["completion"]>): React.ReactElement[] {
    const criteria = completion.criteria.map((entry, index) => {
        const origin = entry.origin === "user" ? "User requirement" : "Acceptance criterion";
        const basis = entry.basis === "observed" ? `backed by ${entry.observations.map(observationLabel).join(", ")}` : "agent assertion";
        return historyRow(
            `criterion:${String(index)}`,
            `${origin} · ${entry.status.replaceAll("_", " ")} · ${basis}`,
            entry.criterion,
            entry.evidence
        );
    });
    const failures = completion.failures.map((entry) =>
        historyRow(
            `failure:${entry.observation.id}`,
            `Explained ${entry.observation.outcome} · ${observationLabel(entry.observation)}`,
            "Outstanding at completion",
            entry.explanation
        )
    );
    const limitations = completion.limitations.map((text) => historyRow(`limitation:${text}`, "Limitation", "Reported by the agent", text));
    return [
        historyRow(
            "summary",
            "Summary",
            React.createElement(InstantDisplay, { value: completion.recordedAt, label: "Completion recorded" }),
            completion.summary
        ),
        ...criteria,
        ...failures,
        ...limitations
    ];
}

function historySection(title: string, rows: readonly React.ReactElement[]): React.ReactElement | null {
    if (rows.length === 0) return null;
    return React.createElement(
        "section",
        { className: "space-y-2" },
        // The panel's own heading is an `h2`, so these sections are one level
        // below it: a skip from `h2` to `h4` leaves the document's outline
        // broken for anyone reading it by heading.
        React.createElement("h3", { className: "font-medium" }, title),
        React.createElement("ul", { className: "space-y-2 break-words" }, rows)
    );
}

function goalHistory(goal: ChatgptGoalOperatorView): React.ReactElement | null {
    const dispatches = goal.recentDispatches.toReversed();
    if (goal.inFlightDispatch) dispatches.unshift(goal.inFlightDispatch);
    const reported = Array.from(new Set(goal.reportedEvidence), (text) => React.createElement("li", { key: text }, text));
    const sections = [
        historySection("Continuation attempts", dispatches.map(dispatchRow)),
        historySection("Checkpoint history", goal.checkpoints.toReversed().map(checkpointRow)),
        goal.completion ? historySection("Completion report", completionRows(goal.completion)) : null,
        historySection("Gateway check results", goal.observedChecks.toReversed().map(checkRow)),
        historySection("Reported evidence", reported)
    ];
    if (sections.every((section) => section === null)) return null;
    return React.createElement(
        "details",
        { className: "text-sm" },
        React.createElement("summary", { className: "cursor-pointer font-medium" }, "Goal history"),
        React.createElement("div", { className: "mt-2 space-y-4" }, ...sections)
    );
}

function goalCard(goal: ChatgptGoalOperatorView, isReadOnly = false): React.ReactElement {
    const description = goal.description ? React.createElement("p", { className: MUTED_BODY_CLASS }, goal.description) : null;
    const stopNotice = goal.stopReason
        ? React.createElement("p", { className: "text-sm" }, `Stopped (${goal.stopReason.code}): ${goal.stopReason.message}`)
        : null;
    const actionRow = isReadOnly ? null : React.createElement("div", { className: "flex flex-wrap justify-end gap-2" }, ...goalActions(goal));
    return React.createElement(
        "div",
        {
            key: goal.recordKey,
            className: "flex flex-col gap-3 rounded border border-border p-3",
            "data-chatgpt-goal": goal.recordKey
        },
        goalCardHeader(goal),
        isReadOnly
            ? null
            : React.createElement(
                  NavigationLink,
                  { href: `/usage?${new URLSearchParams({ goalId: goal.id })}`, className: ACTION_LINK_CLASS },
                  goal.id
              ),
        description,
        goalDetailGrid(goal),
        stopNotice,
        goal.clearBlockedReason ? React.createElement("p", { className: MUTED_BODY_CLASS }, goal.clearBlockedReason) : null,
        goalHistory(goal),
        actionRow
    );
}

const PROBE_NOT_RECORDED = "Not recorded";
const probeBridgeOutcomeLabel = {
    not_observed: PROBE_NOT_RECORDED,
    acknowledged: "Host acknowledgment reported",
    denied: "Host rejection reported",
    ambiguous: "Delivery uncertain",
    not_sent: "No message submitted"
} as const satisfies Record<ChatgptGoalProbeEvidence["widgetBridgeOutcome"], string>;

const probeAmbiguityLabel = {
    acknowledgment_timeout: "Host acknowledgment timed out",
    host_reported_failure: "Host reported a send failure",
    malformed_reply: "Malformed host reply",
    resource_teardown: "Widget closed during submission",
    tool_cancelled: "Tool cancelled during submission"
} as const satisfies Record<Exclude<NonNullable<ChatgptGoalProbeEvidence["widgetBridgeAmbiguity"]>["reason"], "rpc_error">, string>;

function probeTimestamp(timestamp: string | null | undefined): React.ReactNode {
    // A moment is shown through the Console's one toggle, never as the value
    // the service stored.
    return timestamp === null || timestamp === undefined || timestamp.trim() === ""
        ? PROBE_NOT_RECORDED
        : React.createElement(InstantDisplay, { value: timestamp, label: "Probe" });
}

function diagnosticProbeCard(probe: ChatgptGoalProbeEvidence): React.ReactElement {
    const deadline = probe.reportExpiresAt ?? probe.expiresAt;
    const ambiguity = probe.widgetBridgeAmbiguity;
    const details = React.createElement(
        DetailGrid,
        { columns: 2 },
        React.createElement(DetailValue, { label: "Role" }, probe.role),
        React.createElement(DetailValue, { label: "Issued" }, probeTimestamp(probe.issuedAt)),
        React.createElement(DetailValue, { label: "Widget claim" }, probeTimestamp(probe.claimedAt)),
        React.createElement(DetailValue, { label: probe.claimedAt ? "Report deadline" : "Permit expiry" }, probeTimestamp(deadline)),
        React.createElement(DetailValue, { label: "Widget bridge report" }, probeBridgeOutcomeLabel[probe.widgetBridgeOutcome]),
        ambiguity &&
            React.createElement(
                DetailValue,
                { label: "Widget-reported reason" },
                ambiguity.reason === "rpc_error" ? `Host RPC error ${String(ambiguity.rpcErrorCode)}` : probeAmbiguityLabel[ambiguity.reason]
            ),
        React.createElement(DetailValue, { label: "Widget report time" }, probeTimestamp(probe.widgetReportedAt)),
        React.createElement(DetailValue, { label: "Ordinary Chat delivery" }, NOT_OBSERVED_VALUE),
        React.createElement(DetailValue, { label: "Widget resource" }, probe.widgetResourceUri ?? PROBE_NOT_RECORDED)
    );
    return React.createElement(
        "li",
        { className: "rounded border border-border p-3", key: probe.probeId },
        React.createElement("code", { className: MONO_META_CLASS }, probe.probeId),
        details
    );
}

/**
The recovery state in words, with the next attempt when one is scheduled.
*/
function recoveryDescription(recovery: ChatgptGoalBrowserRecoveryView): React.ReactElement {
    return React.createElement(
        React.Fragment,
        null,
        `${recovery.state} (${String(recovery.attempts)} attempt${recovery.attempts === 1 ? "" : "s"}): ${recovery.reason}`,
        recovery.confirmedClosedAt
            ? React.createElement(
                  React.Fragment,
                  null,
                  " · confirmed closed ",
                  React.createElement(InstantDisplay, { value: recovery.confirmedClosedAt, label: "Confirmed browser closure" })
              )
            : null,
        recovery.nextAttemptAt
            ? React.createElement(
                  React.Fragment,
                  null,
                  " · next ",
                  React.createElement(InstantDisplay, { value: recovery.nextAttemptAt, label: "Next recovery attempt" })
              )
            : null
    );
}

/**
An enrollment record that holds no decision: the coordinator has not yet
decided anything for the tab, which the read record states.
*/
const NO_DECISION_LABEL = "No decision yet";

/**
The lifecycle of the turn behind a tab's latest decision. Most decisions are
made from a turn observation and carry its lifecycle; the transport and
enrollment decisions (a closed tab, a suspended or recovering transport, a
pending challenge) are made without reading a turn at all, so a lifecycle is
not applicable to them. Only a failed observation leaves the lifecycle
genuinely unobserved.
*/
function turnLifecycleLabel(decision: ChatgptGoalBrowserTabView["lastDecision"]): string {
    if (!decision) return NO_DECISION_LABEL;
    if (decision.lifecycle !== null) return decision.lifecycle;
    return decision.decision === "observation_failed" ? NOT_OBSERVED_LABEL : "Not applicable";
}

function browserTabCard(tab: ChatgptGoalBrowserTabView): React.ReactElement {
    const decision = tab.lastDecision;
    const recoveryDetail = tab.recovery ? React.createElement(DetailValue, { label: "Recovery" }, recoveryDescription(tab.recovery)) : null;
    const details = React.createElement(
        DetailGrid,
        { columns: 2 },
        React.createElement(DetailValue, { label: "Enrollment" }, tab.status),
        React.createElement(DetailValue, { label: "Origin" }, tab.origin === "goal_request" ? "Goal command" : "Operator recovery"),
        tab.activation &&
            React.createElement(
                DetailValue,
                { label: "Goal activation" },
                tab.activation.outcome ? `${tab.activation.state}: ${tab.activation.outcome}` : tab.activation.state
            ),
        React.createElement(DetailValue, { label: "Role" }, tab.role ?? PROBE_NOT_RECORDED),
        React.createElement(DetailValue, { label: "Conversation digest" }, tab.conversationKey ?? "Unverified"),
        React.createElement(DetailValue, { label: "Verified" }, probeTimestamp(tab.verifiedAt)),
        React.createElement(DetailValue, { label: "Turn lifecycle" }, turnLifecycleLabel(decision)),
        React.createElement(DetailValue, { label: "Last decision" }, decision ? `${decision.decision}: ${decision.reason}` : NO_DECISION_LABEL),
        React.createElement(DetailValue, { label: "Decided" }, probeTimestamp(decision?.observedAt)),
        React.createElement(DetailValue, { label: "In-flight dispatch" }, tab.inFlightDispatchId ?? "None"),
        recoveryDetail,
        tab.revokedReason && React.createElement(DetailValue, { label: "Revoked" }, tab.revokedReason)
    );
    return React.createElement(
        "li",
        { className: "rounded border border-border p-3", key: tab.enrollmentId },
        tab.browserConversationId
            ? React.createElement(
                  "a",
                  { className: MONO_META_CLASS, href: `https://chatgpt.com/c/${tab.browserConversationId}`, rel: "noreferrer", target: "_blank" },
                  `chatgpt.com/c/${tab.browserConversationId}`
              )
            : React.createElement("span", { className: MONO_META_CLASS }, `Awaiting browser identity · ${tab.enrollmentId}`),
        details
    );
}

function enrolledBrowserTabs(tabs: ChatgptGoalsStatus["browserTabs"]): React.ReactElement {
    if (tabs === null) {
        return React.createElement("p", { className: MUTED_BODY_CLASS }, "Enrolled browser tabs are unavailable.");
    }
    // Keep revocations the operator must act on: a closed/suspended tab or a failed /goal enrollment.
    const visible = tabs.filter(
        (tab) =>
            tab.status !== "revoked" ||
            tab.lastDecision?.decision === "tab_closed" ||
            tab.lastDecision?.decision === "transport_suspended" ||
            tab.activation?.state === "failed"
    );
    if (visible.length === 0) {
        return React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            "No enrolled browser tab. A goal command in an ordinary ChatGPT conversation enrolls its tab automatically."
        );
    }
    return React.createElement(
        "details",
        { open: true },
        React.createElement("summary", { className: "cursor-pointer font-medium" }, "Enrolled browser tabs"),
        React.createElement("ul", { className: "mt-2 flex flex-col gap-2" }, visible.map(browserTabCard))
    );
}

function diagnosticReceipts(probes: ChatgptGoalsStatus["diagnosticProbes"]): React.ReactElement {
    if (probes === null) {
        return React.createElement("p", { className: MUTED_BODY_CLASS }, "Automatic probe receipt history is unavailable.");
    }
    if (probes.length === 0) {
        return React.createElement("p", { className: MUTED_BODY_CLASS }, "No automatic probe receipts recorded.");
    }
    return React.createElement(
        "details",
        null,
        React.createElement("summary", { className: "cursor-pointer font-medium" }, "Automatic probe receipts"),
        React.createElement("ul", { className: "mt-2 flex flex-col gap-2" }, probes.map(diagnosticProbeCard))
    );
}

function goalsBody(goals: ChatgptGoalsStatus): React.ReactElement {
    const widgetStatus = goals.userConfirmedContinuationTransport;
    const widgetText =
        widgetStatus === "configured"
            ? `Configured for ${goals.userConfirmedContinuationRoles.join(", ")}. Ordinary Chat delivery unverified.`
            : widgetStatus === "unavailable"
              ? "Unavailable in the installed gateway"
              : "Installed configuration unavailable";
    const transportGrid = React.createElement(
        DetailGrid,
        { columns: 2 },
        React.createElement(DetailValue, { label: "Automatic continuation transport" }, goals.automaticContinuationTransport),
        React.createElement(DetailValue, { label: "User-confirmed continuation transport" }, widgetText)
    );
    const content =
        goals.goals.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No active or orphaned ChatGPT goals are currently persisted.")
            : React.createElement("div", { className: "flex flex-col gap-3" }, ...goals.goals.map((goal) => goalCard(goal)));
    return React.createElement(
        React.Fragment,
        null,
        transportGrid,
        enrolledBrowserTabs(goals.browserTabs),
        diagnosticReceipts(goals.diagnosticProbes),
        content
    );
}

export function ChatgptGoalDetail({ goal }: { readonly goal: ChatgptGoalOperatorView }): React.JSX.Element {
    return goalCard(goal, true);
}

export function ChatgptGoalsPanel({ goals }: ChatgptGoalsPanelProperties): React.JSX.Element {
    const verdict = panelStatus(goals);
    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3" },
        React.createElement(
            "h2",
            {
                id: "chatgpt-goals-heading",
                className: SECTION_HEADING_CLASS
            },
            "ChatGPT Web Goals"
        ),
        React.createElement(StatusBadge, verdict)
    );
    const intro = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        "The /goal command links each objective to an authenticated ChatGPT conversation and workspace. You can review gateway-verified checks and reported progress here. Each follow-up requires confirmation in ChatGPT."
    );
    const body = goals === null ? React.createElement("p", { className: MUTED_BODY_CLASS }, "ChatGPT goal state is unavailable.") : goalsBody(goals);

    return React.createElement(
        "section",
        {
            className: `${DETAIL_PANEL_CLASS} flex flex-col gap-4`,
            "aria-labelledby": "chatgpt-goals-heading",
            "data-chatgpt-goals-status": verdict.label
        },
        header,
        intro,
        body
    );
}
