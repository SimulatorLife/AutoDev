/**
The detail panel a finding opens.

A finding is a claim about the game that outlives the session it was
observed in: it carries an identity that is stable across builds, the
workflow state it has reached, how often it has been seen, and the evidence
that points at the exact place it was seen. The list row can hold a title and
a status; it cannot hold that. So the row opens this panel, and the panel
answers the questions a reader actually has about a finding: how well is it
supported, how often has it happened, where is the evidence, and what is it
being tracked as.

The panel is a disclosure under the list, reached by a link that carries the
finding's id in the URL, so it is shareable and Back closes it rather than
losing it.

When the workspace's Playtesting grant reports issues for review, the panel
also shows the finding written as a GitHub issue draft, to review, copy and
file. The Console files nothing; when the grant does not allow a draft, the
panel says why.
*/

import type { PlaytestFinding, PlaytestIssueDraft } from "@simulatorlife/autodev-core";
import React from "react";

import { CodeBlock } from "../../components/code/CodeBlock.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailDrawer } from "../../components/panels/DetailDrawer.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import {
    NOT_OBSERVED_LABEL,
    NOT_OBSERVED_STATUS,
    NOT_OBSERVED_VALUE,
    StatusBadge,
    type StatusBadgeVariant
} from "../../components/status/StatusBadge.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";
import {
    evidenceKindLabel,
    findingEvidenceStatusLabel,
    findingInvestigationStatusLabel,
    findingSeverityLabel,
    playtestReproductionSymptomLabel,
    verificationStageLabel
} from "./playtesting-labels.ts";
import {
    PLAYTESTING_FINDING_DETAIL_ANCHOR_ID,
    playtestingEpisodeHref,
    playtestingFindingCloseHref,
    type PlaytestingScope
} from "./playtesting-url.ts";

/**
The stack a drawer's sections are laid out in.
*/
const SECTION_STACK_CLASS = "flex flex-col gap-2";

/**
The tone a severity is shown with.

Severity is the cost of the claim if it is true, so it is read as an
observation about the game rather than as a state of the record: a
catastrophic finding is an error tone, an informational one is not a
statement about the record's health.
*/
function findingSeverityVariant(severity: PlaytestFinding["severity"]): StatusBadgeVariant {
    switch (severity) {
        case "catastrophic": {
            return "invalid";
        }
        case "major": {
            return "error";
        }
        case "minor": {
            return "unavailable";
        }
        case "informational": {
            return "configured";
        }
        default: {
            return NOT_OBSERVED_STATUS;
        }
    }
}

/**
How well the evidence supports the claim.

A reproducible claim and a hypothesis are different facts about the same
subject, and reading one as the other is the mistake the whole distinction
exists to prevent. So the evidence status gets a tone of its own rather
than sharing one with the workflow status.
*/
function evidenceStatusVariant(status: PlaytestFinding["evidenceStatus"]): StatusBadgeVariant {
    switch (status) {
        case "reproducible": {
            return "valid";
        }
        case "corroborated": {
            return "ready";
        }
        case "hypothesis": {
            return "pending";
        }
        case "refuted": {
            return "invalid";
        }
        case "insufficient": {
            return NOT_OBSERVED_STATUS;
        }
        default: {
            return NOT_OBSERVED_STATUS;
        }
    }
}

/**
How much of the run the finding touched.

The two numbers are read together: an affected count on its own says
nothing about scale, and an eligible count on its own says nothing about
whether the claim was ever seen. A count that was never measured reads as
the Console's one word for missing evidence rather than as a zero.
*/
function exposureLabel(affected: number | null, eligible: number | null): string {
    if (affected === null || eligible === null) return NOT_OBSERVED_LABEL;
    return `${String(affected)} of ${String(eligible)}`;
}

/**
The cohorts the finding was seen in; an empty list means none were recorded.
*/
function cohortLabel(cohorts: readonly string[]): string {
    return cohorts.length === 0 ? NOT_OBSERVED_LABEL : cohorts.join(", ");
}

/**
One evidence locator, read as what it points at rather than as a record id.
*/
function evidenceReferenceLabel(reference: { readonly kind: string; readonly id: string; readonly step?: number | undefined }): string {
    const step = reference.step === undefined ? "" : ` · step ${String(reference.step)}`;
    return `${evidenceKindLabel(reference.kind)} · ${reference.id}${step}`;
}

/**
Whether an evidence locator points at a session that can be opened.
*/
function isEpisodeReference(reference: { readonly kind: string }): boolean {
    return reference.kind === "episode";
}

/**
What Runtime answered for the finding's issue draft: the draft, why the grant
does not allow one, or why the answer could not be read.
*/
export type PlaytestingIssueDraftState =
    | { readonly kind: "draft"; readonly draft: PlaytestIssueDraft }
    | { readonly kind: "refused"; readonly reason: string }
    | { readonly kind: "unavailable"; readonly reason: string };

function issueDraftSection(state: PlaytestingIssueDraftState): React.JSX.Element {
    const heading = React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Issue draft");
    if (state.kind !== "draft") {
        return React.createElement(
            "div",
            { className: `${SECTION_STACK_CLASS} mt-4`, "data-finding-issue-draft": state.kind },
            heading,
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS },
                state.kind === "refused" ? state.reason : `The issue draft could not be read: ${state.reason}`
            )
        );
    }
    return React.createElement(
        "div",
        { className: `${SECTION_STACK_CLASS} mt-4`, "data-finding-issue-draft": "draft" },
        heading,
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            "Review this draft and file it on GitHub yourself if it holds up. AutoDev does not file, edit or reopen issues."
        ),
        React.createElement(CodeBlock, {
            content: state.draft.title,
            height: "auto",
            ariaLabel: "Issue title",
            copyLabel: "Copy issue title",
            dataAttributes: { "data-finding-issue-draft-title": state.draft.findingId }
        }),
        React.createElement(CodeBlock, {
            content: state.draft.body,
            ariaLabel: "Issue body",
            copyLabel: "Copy issue body",
            dataAttributes: { "data-finding-issue-draft-body": state.draft.findingId }
        })
    );
}

export interface PlaytestingFindingDetailProperties {
    readonly finding: PlaytestFinding;
    readonly scope: PlaytestingScope;
    readonly issueDraft: PlaytestingIssueDraftState;
}

export function PlaytestingFindingDetail({ finding, scope, issueDraft }: PlaytestingFindingDetailProperties): React.JSX.Element {
    const identity = finding.identity;

    const badgeRow = React.createElement(
        "span",
        { className: "flex flex-wrap items-center gap-2" },
        React.createElement(StatusBadge, {
            status: findingSeverityVariant(finding.severity),
            label: findingSeverityLabel(finding.severity)
        }),
        React.createElement(StatusBadge, {
            status: evidenceStatusVariant(finding.evidenceStatus),
            label: findingEvidenceStatusLabel(finding.evidenceStatus)
        })
    );

    const findingSummaryGrid = React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(DetailValue, {
            label: "Severity",
            children: findingSeverityLabel(finding.severity)
        }),
        React.createElement(DetailValue, {
            label: "Investigation",
            children: findingInvestigationStatusLabel(finding.investigationStatus)
        }),
        React.createElement(DetailValue, {
            label: "Evidence",
            children: findingEvidenceStatusLabel(finding.evidenceStatus)
        }),
        React.createElement(DetailValue, {
            label: "Verification",
            children: verificationStageLabel(finding.verificationStage)
        })
    );

    const exposureGrid = React.createElement(
        DetailGrid,
        { columns: 4, className: "mt-4" },
        React.createElement(DetailValue, {
            label: "Episodes affected",
            children: exposureLabel(finding.affectedEpisodes, finding.totalEligibleEpisodes)
        }),
        React.createElement(DetailValue, {
            label: "Opportunities affected",
            children: exposureLabel(finding.affectedOpportunities, finding.totalEligibleOpportunities)
        }),
        React.createElement(DetailValue, {
            label: "Cohorts affected",
            children: cohortLabel(finding.affectedCohorts)
        }),
        React.createElement(DetailValue, {
            label: "Last verified build",
            children: finding.lastVerifiedBuild === null ? NOT_OBSERVED_VALUE : finding.lastVerifiedBuild
        })
    );

    const evidenceSection = React.createElement(
        "div",
        { className: `${SECTION_STACK_CLASS} mt-4` },
        React.createElement(
            "h3",
            {
                className: SECTION_HEADING_CLASS
            },
            `Evidence cited (${String(finding.evidenceRefs.length)})`
        ),
        finding.evidenceRefs.length === 0
            ? React.createElement("p", { className: `${MUTED_BODY_CLASS}` }, "This finding cites no evidence.")
            : React.createElement(
                  "ul",
                  { className: "flex flex-col gap-1 text-sm text-fg-secondary" },
                  finding.evidenceRefs.map((reference) =>
                      React.createElement(
                          "li",
                          {
                              key: `${reference.kind}-${reference.id}-${String(reference.step ?? "")}`,
                              "data-finding-evidence": `${reference.kind}-${reference.id}`
                          },
                          isEpisodeReference(reference)
                              ? React.createElement(
                                    NavigationLink,
                                    {
                                        href: playtestingEpisodeHref(scope, reference.id, reference.step ?? null, finding.findingId),
                                        className: ACTION_LINK_CLASS,
                                        dataAttributes: {
                                            "data-finding-evidence-link": finding.findingId
                                        }
                                    },
                                    evidenceReferenceLabel(reference)
                                )
                              : evidenceReferenceLabel(reference)
                      )
                  )
              )
    );

    const trackingGrid = React.createElement(
        DetailGrid,
        { columns: 3, className: "mt-2" },
        React.createElement(DetailValue, {
            label: "Symptom",
            children: playtestReproductionSymptomLabel(finding.symptom)
        }),
        React.createElement(DetailValue, {
            label: "Signature",
            children: identity.signature
        }),
        React.createElement(DetailValue, {
            label: "Fingerprint",
            children: finding.fingerprint
        })
    );

    return React.createElement(
        DetailDrawer,
        {
            title: finding.title,
            titleMono: false,
            badges: badgeRow,
            subtitle: `${finding.findingId} · version ${String(finding.version)}`,
            closeHref: playtestingFindingCloseHref(scope),
            closeLabel: "Close finding detail",
            anchorId: PLAYTESTING_FINDING_DETAIL_ANCHOR_ID,
            dataAttributes: { "data-finding-detail": finding.findingId }
        },
        findingSummaryGrid,
        exposureGrid,
        React.createElement(
            "div",
            { className: `${SECTION_STACK_CLASS} mt-4` },
            React.createElement(
                "h3",
                {
                    className: SECTION_HEADING_CLASS
                },
                "What was observed"
            ),
            React.createElement(
                "p",
                { className: `text-sm leading-relaxed ${MUTED_BODY_CLASS}` },
                finding.description.length > 0 ? finding.description : "This finding carries no written description."
            )
        ),
        evidenceSection,
        React.createElement(
            "div",
            { className: `${SECTION_STACK_CLASS} mt-4` },
            React.createElement(
                "h3",
                {
                    className: SECTION_HEADING_CLASS
                },
                "How this finding is tracked"
            ),
            React.createElement(
                "p",
                { className: `${MUTED_BODY_CLASS}` },
                "The identity below is what makes this the same finding in another build or another run. It is derived from the game and the failure itself, never from the session that happened to observe it."
            ),
            trackingGrid
        ),
        issueDraftSection(issueDraft)
    );
}
