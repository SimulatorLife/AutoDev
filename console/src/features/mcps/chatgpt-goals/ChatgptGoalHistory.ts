"use client";

import type {
    ChatgptGoalCheckpointView,
    ChatgptGoalDispatchAttemptView,
    ChatgptGoalObservationReferenceView,
    ChatgptGoalObservedCheckView,
    ChatgptGoalOperatorView
} from "@simulatorlife/autodev-core";
import React from "react";

import { InstantDisplay } from "../../../components/ui/InstantDisplay.ts";
import { MUTED_BODY_CLASS } from "../../../components/ui/text-classes.ts";

type GoalHistoryData = Pick<
    ChatgptGoalOperatorView,
    "recordKey" | "recentDispatches" | "inFlightDispatch" | "reportedEvidence" | "checkpoints" | "completion" | "observedChecks"
>;

function observationLabel(observation: ChatgptGoalObservationReferenceView): string {
    const scope = observation.scope ? ` (${observation.scope})` : "";
    const freshness = observation.freshness === "fresh" ? "" : ` [${observation.freshness}]`;
    return `${observation.name}${scope}${freshness}`;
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
    const times: React.ReactNode[] = [
        "Requested ",
        React.createElement(InstantDisplay, { key: "requested", value: attempt.requestedAt, label: "Dispatch requested" })
    ];
    if (attempt.claimedAt) {
        times.push(" · Claimed ", React.createElement(InstantDisplay, { key: "claimed", value: attempt.claimedAt, label: "Dispatch claimed" }));
    }
    if (attempt.settledAt) {
        times.push(" · Settled ", React.createElement(InstantDisplay, { key: "settled", value: attempt.settledAt, label: "Dispatch settled" }));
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
        { key: title, className: "space-y-2" },
        // The panel's own heading is an `h2`, so these sections are one level
        // below it: a skip from `h2` to `h4` leaves the document's outline
        // broken for anyone reading it by heading.
        React.createElement("h3", { className: "font-medium" }, title),
        React.createElement("ul", { className: "space-y-2 break-words" }, rows)
    );
}

function goalHistoryContent(goal: GoalHistoryData): React.ReactElement {
    const dispatches = goal.recentDispatches.toReversed();
    if (goal.inFlightDispatch) dispatches.unshift(goal.inFlightDispatch);
    const reported = Array.from(new Set(goal.reportedEvidence), (value) => React.createElement("li", { key: value }, value));
    const sections = [
        historySection("Continuation attempts", dispatches.map(dispatchRow)),
        historySection("Checkpoint history", goal.checkpoints.toReversed().map(checkpointRow)),
        goal.completion ? historySection("Completion report", completionRows(goal.completion)) : null,
        historySection("Gateway check results", goal.observedChecks.toReversed().map(checkRow)),
        historySection("Reported evidence", reported)
    ];
    return React.createElement("div", { className: "mt-2 space-y-4", "data-chatgpt-goal-history-content": true }, ...sections);
}

export function ChatgptGoalHistoryContent({ history }: { readonly history: GoalHistoryData }): React.ReactElement {
    return goalHistoryContent(history);
}

/**
Keep the native disclosure available while mounting its expensive history only
after the operator opens it. The props contain only the serializable history
fields, keeping the initial DOM and client boundary smaller.
*/
export function ChatgptGoalHistory({ history }: { readonly history: GoalHistoryData }): React.JSX.Element | null {
    const [expanded, setExpanded] = React.useState(false);
    const detailsReference = React.useRef<HTMLDetailsElement>(null);
    React.useEffect(() => {
        if (detailsReference.current?.open) setExpanded(true);
    }, []);

    const hasHistory =
        history.recentDispatches.length > 0 ||
        Boolean(history.inFlightDispatch) ||
        history.checkpoints.length > 0 ||
        history.completion !== null ||
        history.observedChecks.length > 0 ||
        history.reportedEvidence.length > 0;
    if (!hasHistory) return null;

    return React.createElement(
        "details",
        {
            ref: detailsReference,
            className: "text-sm",
            "data-chatgpt-goal-history": history.recordKey,
            onToggle: (event: React.SyntheticEvent<HTMLDetailsElement>) => {
                if (event.currentTarget.open) setExpanded(true);
            }
        },
        React.createElement("summary", { className: "cursor-pointer font-medium" }, "Goal history"),
        expanded ? React.createElement(ChatgptGoalHistoryContent, { history }) : null
    );
}
