import type {
  ChatgptGoalOperatorView,
  ChatgptGoalsStatus
} from "@simulatorlife/autodev-core";
import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import {
  NOT_OBSERVED_LABEL,
  NOT_OBSERVED_STATUS,
  StatusBadge,
  type StatusBadgeStatus
} from "../../components/status/StatusBadge.ts";
import {
  MONO_META_CLASS,
  MUTED_BODY_CLASS
} from "../../components/ui/text-classes.ts";

export interface ChatgptGoalsPanelProperties {
  readonly goals: ChatgptGoalsStatus | null;
}

const ACTION = "/api/mcp-gateway/goals";

function panelStatus(goals: ChatgptGoalsStatus | null): {
  readonly status: StatusBadgeStatus;
  readonly label: string;
} {
  if (goals === null)
    return { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL };
  const orphanedCount = goals.goals.filter((goal) => goal.orphaned).length;
  if (orphanedCount > 0) {
    return {
      status: "warning",
      label: `${String(goals.goals.length)} tracked (${String(orphanedCount)} orphaned)`
    };
  }
  if (goals.goals.length > 0) {
    return { status: "ready", label: `${String(goals.goals.length)} active` };
  }
  return { status: "ready", label: "No active goals" };
}

function goalBadgeStatus(
  status: ChatgptGoalOperatorView["status"]
): StatusBadgeStatus {
  if (status === "completed") return "ready";
  if (status === "open") return "info";
  if (status === "paused" || status === "completion_requested")
    return "warning";
  return "error";
}

function verificationBadgeStatus(
  status: ChatgptGoalOperatorView["verification"]["status"]
): StatusBadgeStatus {
  if (status === "verified") return "ready";
  if (status === "failed") return "error";
  return "warning";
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
    { method: "POST", action: ACTION, key: action },
    hiddenField("action", action),
    hiddenField("recordKey", goal.recordKey),
    hiddenField("expectedRevision", String(goal.revision)),
    React.createElement(Button, { type: "submit", variant }, label)
  );
}

function reconcileForm(
  goal: ChatgptGoalOperatorView,
  dispatchId: string,
  outcome: "acknowledged" | "cancelled",
  label: string
): React.ReactElement {
  return React.createElement(
    "form",
    { method: "POST", action: ACTION, key: `reconcile-${outcome}` },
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
  if (goal.recordVersion === 2 && !goal.orphaned) {
    if (goal.status === "open") {
      actions.push(actionForm(goal, "pause", "Pause"));
    }
    const canResume =
      (goal.status === "paused" || goal.status === "blocked") &&
      goal.remainingBudget.continuationsRemaining > 0 &&
      goal.remainingBudget.wallTimeMinutesRemaining > 0 &&
      goal.inFlightDispatch?.status !== "ambiguous";
    if (canResume) {
      actions.push(actionForm(goal, "resume", "Resume"));
    }
    if (goal.status !== "cancelled" && goal.status !== "completed") {
      actions.push(actionForm(goal, "cancel", "Cancel", "destructive"));
    }
    if (goal.inFlightDispatch?.status === "ambiguous") {
      const dispatchId = goal.inFlightDispatch.dispatchId;
      actions.push(
        reconcileForm(
          goal,
          dispatchId,
          "acknowledged",
          "Reconcile as delivered"
        ),
        reconcileForm(
          goal,
          dispatchId,
          "cancelled",
          "Reconcile as not delivered"
        )
      );
    }
  }
  actions.push(actionForm(goal, "clear", "Clear", "destructive"));
  return actions;
}

function formatVerificationChecks(
  verification: ChatgptGoalOperatorView["verification"]
): string {
  const parts: string[] = [];
  if (verification.passedChecks.length > 0) {
    parts.push(`passed: ${verification.passedChecks.join(", ")}`);
  }
  if (verification.failedChecks.length > 0) {
    parts.push(`failed: ${verification.failedChecks.join(", ")}`);
  }
  if (verification.staleChecks.length > 0) {
    parts.push(`stale: ${verification.staleChecks.join(", ")}`);
  }
  if (verification.missingChecks.length > 0) {
    parts.push(`missing: ${verification.missingChecks.join(", ")}`);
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
      label: goal.status
    }),
    React.createElement(StatusBadge, {
      status: verificationBadgeStatus(goal.verification.status),
      label: `Verification: ${goal.verification.status}`
    }),
    goal.orphaned
      ? React.createElement(StatusBadge, {
          status: "warning",
          label:
            goal.recordVersion === 1 ? "Orphaned legacy v1" : "Orphaned binding"
        })
      : null
  );
  const revisionTag = React.createElement(
    "span",
    { className: MONO_META_CLASS },
    `rev ${String(goal.revision)} · v${String(goal.recordVersion)}`
  );
  return React.createElement(
    "div",
    { className: "flex flex-wrap items-center justify-between gap-2" },
    badges,
    revisionTag
  );
}

function goalDetailGrid(goal: ChatgptGoalOperatorView): React.ReactElement {
  const activeMinutes = Math.round(
    goal.remainingBudget.activeElapsedMs / 60_000
  );
  const progressText = goal.progressSummary
    ? `${String(goal.progressPercent)}% — ${goal.progressSummary}`
    : `${String(goal.progressPercent)}%`;
  const budgetText = `${String(goal.observedUsage.continuationsDispatched)}/${String(goal.budget.maxContinuations)} turns · ${String(activeMinutes)}/${String(goal.budget.maxWallTimeMinutes)} min · ${String(goal.observedUsage.consecutiveNoProgress)}/${String(goal.budget.maxNoProgressContinuations)} no-progress`;
  const dispatchText = goal.inFlightDispatch
    ? `in-flight: ${goal.inFlightDispatch.status}`
    : `${String(goal.recentDispatches.length)} settled`;
  const checkpointsText = `${String(goal.checkpoints.length)} checkpoints · ${dispatchText}`;
  const checksText = formatVerificationChecks(goal.verification);
  const criteriaText =
    goal.acceptanceCriteria.length > 0
      ? goal.acceptanceCriteria.join("; ")
      : "None recorded";
  const remainingText =
    goal.remainingWork.length > 0
      ? goal.remainingWork.join("; ")
      : "None recorded";

  const conversationSpan = React.createElement(
    "span",
    { className: "font-mono text-sm" },
    goal.conversationKey ?? "Unattributed"
  );
  const workspaceSpan = React.createElement(
    "span",
    { className: "break-all font-mono text-sm" },
    goal.workspace ?? "Not bound"
  );

  return React.createElement(
    DetailGrid,
    { columns: 3 },
    React.createElement(
      DetailValue,
      { label: "Conversation" },
      conversationSpan
    ),
    React.createElement(DetailValue, { label: "Workspace" }, workspaceSpan),
    React.createElement(
      DetailValue,
      { label: "Role" },
      goal.role ?? NOT_OBSERVED_LABEL
    ),
    React.createElement(
      DetailValue,
      { label: "Reported progress" },
      progressText
    ),
    React.createElement(
      DetailValue,
      { label: "Continuation budget" },
      budgetText
    ),
    React.createElement(
      DetailValue,
      { label: "Checkpoints & dispatches" },
      checkpointsText
    ),
    React.createElement(
      DetailValue,
      { label: "Gateway-verified checks" },
      checksText
    ),
    React.createElement(
      DetailValue,
      { label: "Acceptance criteria" },
      criteriaText
    ),
    React.createElement(DetailValue, { label: "Remaining work" }, remainingText)
  );
}

function goalCard(goal: ChatgptGoalOperatorView): React.ReactElement {
  const description = goal.description
    ? React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        goal.description
      )
    : null;
  const stopNotice = goal.stopReason
    ? React.createElement(
        "p",
        { className: "text-sm" },
        `Stopped (${goal.stopReason.code}): ${goal.stopReason.message}`
      )
    : null;
  const actionRow = React.createElement(
    "div",
    { className: "flex flex-wrap justify-end gap-2" },
    ...goalActions(goal)
  );
  return React.createElement(
    "div",
    {
      key: goal.recordKey,
      className: "flex flex-col gap-3 rounded border border-border p-3",
      "data-chatgpt-goal": goal.recordKey
    },
    goalCardHeader(goal),
    description,
    goalDetailGrid(goal),
    stopNotice,
    actionRow
  );
}

function goalsBody(goals: ChatgptGoalsStatus): React.ReactElement {
  const transportGrid = React.createElement(
    DetailGrid,
    { columns: 2 },
    React.createElement(
      DetailValue,
      { label: "Automatic continuation transport" },
      goals.automaticContinuationTransport
    ),
    React.createElement(
      DetailValue,
      { label: "User-confirmed continuation transport" },
      goals.userConfirmedContinuationTransport
    )
  );
  const content =
    goals.goals.length === 0
      ? React.createElement(
          "p",
          { className: MUTED_BODY_CLASS },
          "No active or orphaned ChatGPT goals are currently persisted."
        )
      : React.createElement(
          "div",
          { className: "flex flex-col gap-3" },
          ...goals.goals.map(goalCard)
        );
  return React.createElement(React.Fragment, null, transportGrid, content);
}

export function ChatgptGoalsPanel({
  goals
}: ChatgptGoalsPanelProperties): React.JSX.Element {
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
  const body =
    goals === null
      ? React.createElement(
          "p",
          { className: MUTED_BODY_CLASS },
          "ChatGPT goal state is unavailable."
        )
      : goalsBody(goals);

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
