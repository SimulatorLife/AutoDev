import type { ControlApiPromptDetailResponse, ControlApiPromptVersionResponse, PromptDocument } from "@simulatorlife/autodev-core";
import React from "react";

import { CodeBlock } from "../../components/code/CodeBlock.ts";
import { SourceView } from "../../components/code/SourceView.ts";
import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { ENTITY_EYEBROW_CLASS, EntityTitle, SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS, NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { ReconciliationPanel } from "../../components/status/ConvergenceBadge.ts";
import { CopyTextButton } from "../../components/ui/CopyTextButton.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ACTION_LINK_CLASS, MONO_META_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref } from "../../lib/routes.ts";
import type { PromptHistoryState } from "./history-state.ts";
import { PromptMarkdown } from "./prompt-markdown.ts";

export interface PromptDetailViewProperties {
    readonly prompt: PromptDocument;
    /**
  Desired-vs-actual state the Runtime derived for this resource. The detail
  payload always carries it (the v4 contract requires it); it is surfaced here
  to distinguish the current source from its observed projection.
  */
    readonly reconciliation: ControlApiPromptDetailResponse["reconciliation"];
    readonly history: PromptHistoryState;
    readonly selectedVersion?: ControlApiPromptVersionResponse | undefined;
    readonly versionSelectionError?: string | undefined;
}

/**
The ends of the committed history, as links into the same page.

The history is one ordered list of committed revisions, and a page of it is
a window: the operator who needs an older revision walks back a page at a
time instead of being told to go and read Git. The page it names is in the
URL, so the walk is addressable and a reload keeps the operator where they
were.
*/
function renderPromptHistoryPages(promptUrl: string, history: Extract<PromptHistoryState, { readonly status: "available" }>): React.ReactNode {
    const newerOffset = history.offset - history.limit;
    return React.createElement(
        "nav",
        {
            "aria-label": "Prompt version history pages",
            className: "mb-4 flex flex-wrap items-center justify-between gap-3",
            "data-feature": "prompt-history-pager",
            "data-prompt-history-offset": String(history.offset),
            "data-prompt-history-limit": String(history.limit)
        },
        React.createElement(
            "p",
            {
                className: MUTED_META_CLASS,
                "data-prompt-history-range": "true"
            },
            history.offset === 0
                ? `Showing the newest ${history.versions.length} committed versions.`
                : `Showing versions ${history.offset + 1}-${history.offset + history.versions.length} of the committed history.`
        ),
        React.createElement(
            "div",
            { className: "flex items-center gap-2" },
            history.offset > 0
                ? React.createElement(
                      NavigationLink,
                      {
                          href: newerOffset > 0 ? `${promptUrl}?historyOffset=${newerOffset}` : promptUrl,
                          className: "text-xs font-medium",
                          dataAttributes: { "data-prompt-history-newer": "true" }
                      },
                      "Show newer versions"
                  )
                : null,
            history.hasMore
                ? React.createElement(
                      NavigationLink,
                      {
                          href: `${promptUrl}?historyOffset=${history.offset + history.limit}`,
                          className: "text-xs font-medium",
                          dataAttributes: { "data-prompt-history-older": "true" }
                      },
                      "Show older versions"
                  )
                : null
        )
    );
}

type AvailablePromptHistory = Extract<PromptHistoryState, { readonly status: "available" }>;
type PromptHistoryVersion = AvailablePromptHistory["versions"][number];

function promptHistoryHeading(promptUrl: string, selectedVersion: ControlApiPromptVersionResponse | undefined): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "mb-4 flex flex-wrap items-start justify-between gap-3" },
        React.createElement(
            "div",
            null,
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Git Version History"),
            React.createElement(
                "p",
                { className: "mt-1 text-xs text-fg-secondary" },
                "Committed RuleSync revisions compared with the current working-tree source."
            )
        ),
        selectedVersion ? promptHistoryCurrentSourceLink(promptUrl) : null
    );
}

function promptHistoryCurrentSourceLink(promptUrl: string): React.JSX.Element {
    return React.createElement(
        NavigationLink,
        {
            href: promptUrl,
            className: `text-xs font-medium ${ACTION_LINK_CLASS}`
        },
        "Return to current source"
    );
}

function promptVersionEntry(
    version: PromptHistoryVersion,
    history: AvailablePromptHistory,
    selectedVersion: ControlApiPromptVersionResponse | undefined,
    promptUrl: string
): React.JSX.Element {
    const isSelected = selectedVersion?.versionHash === version.versionHash;
    const shortVersionHash = version.versionHash.slice(0, 12);
    const revisionQuery = new URLSearchParams({ revision: version.versionHash });
    if (history.offset > 0) {
        revisionQuery.set("historyOffset", String(history.offset));
    }
    return React.createElement(
        "li",
        {
            key: version.versionHash,
            className: "flex flex-wrap items-center gap-2"
        },
        React.createElement(InstantDisplay, {
            value: version.updatedAt,
            label: "Prompt version updated"
        }),
        React.createElement(
            NavigationLink,
            {
                href: `${promptUrl}?${revisionQuery.toString()}`,
                ...(isSelected && { "aria-current": "page" as const }),
                className: "flex flex-wrap items-center gap-2 rounded border border-border px-3 py-2 text-xs hover:bg-hover ",
                dataAttributes: {
                    "data-prompt-version": version.versionHash
                }
            },
            React.createElement("span", { className: `font-mono ${MUTED_TEXT_CLASS}` }, shortVersionHash),
            isSelected ? React.createElement("span", { className: "text-accent" }, "Selected") : null
        )
    );
}

function promptHistoryEntries(
    history: PromptHistoryState,
    selectedVersion: ControlApiPromptVersionResponse | undefined,
    promptUrl: string
): React.ReactNode {
    if (history.status === "unavailable") {
        return React.createElement(
            "p",
            {
                className: "text-sm text-warning",
                role: "status",
                "data-prompt-history-unavailable": "true"
            },
            history.message
        );
    }
    if (history.versions.length === 0) {
        return React.createElement(
            "p",
            { className: MUTED_BODY_CLASS, role: "status" },
            "No committed versions are available; the current working tree remains the source of truth."
        );
    }
    return React.createElement(
        "ol",
        {
            className: "mb-4 flex flex-col gap-2",
            "aria-label": "Recent committed versions"
        },
        ...history.versions.map((version) => promptVersionEntry(version, history, selectedVersion, promptUrl))
    );
}

function promptHistoryPager(promptUrl: string, history: PromptHistoryState): React.ReactNode {
    if (history.status !== "available" || (history.offset === 0 && !history.hasMore)) return null;
    return renderPromptHistoryPages(promptUrl, history);
}

function promptVersionErrorNotice(versionSelectionError: string | undefined): React.ReactNode {
    if (!versionSelectionError) return null;
    return React.createElement(
        "p",
        {
            className: `${CALLOUT_WARNING_CLASS} mb-4`,
            role: "status",
            "data-prompt-version-error": "true"
        },
        versionSelectionError
    );
}

function selectedPromptVersionHeading(version: ControlApiPromptVersionResponse): React.JSX.Element {
    return React.createElement(
        "h4",
        { className: "text-sm font-semibold text-fg" },
        React.createElement(
            React.Fragment,
            null,
            `Changes since ${version.versionHash.slice(0, 12)} (`,
            React.createElement(InstantDisplay, {
                value: version.updatedAt,
                label: "Selected prompt version updated"
            }),
            ")"
        )
    );
}

function selectedPromptVersionDiff(version: ControlApiPromptVersionResponse): React.ReactNode {
    if (version.diff.length > 0) {
        return React.createElement(CodeBlock, {
            content: version.diff,
            ariaLabel: "Unified diff from committed version to working tree",
            dataAttributes: { "data-prompt-diff": "observed" }
        });
    }
    return React.createElement(
        "p",
        {
            className: MUTED_BODY_CLASS,
            "data-prompt-diff": "unchanged"
        },
        "The selected committed version matches the current working tree."
    );
}

function selectedPromptVersionSource(version: ControlApiPromptVersionResponse): React.JSX.Element {
    return React.createElement(
        "details",
        { className: NESTED_PANEL_CLASS },
        React.createElement(
            "summary",
            {
                className: "cursor-pointer text-xs font-medium text-fg-secondary"
            },
            "View committed source"
        ),
        React.createElement(CodeBlock, {
            content: version.content,
            className: "mt-3",
            dataAttributes: { "data-prompt-version-content": "observed" }
        })
    );
}

function selectedPromptVersionComparison(version: ControlApiPromptVersionResponse): React.JSX.Element {
    return React.createElement(
        "div",
        {
            className: "flex flex-col gap-3 border-t border-border pt-4",
            "data-prompt-version-comparison": version.versionHash
        },
        selectedPromptVersionHeading(version),
        selectedPromptVersionDiff(version),
        selectedPromptVersionSource(version)
    );
}

function renderPromptHistory(
    prompt: PromptDocument,
    history: PromptHistoryState,
    selectedVersion: ControlApiPromptVersionResponse | undefined,
    versionSelectionError: string | undefined
): React.ReactNode {
    if (prompt.kind !== "command") return null;

    const promptUrl = `/prompts/${encodeURIComponent(prompt.name)}`;
    return React.createElement(
        "section",
        {
            className: DETAIL_PANEL_CLASS,
            "aria-label": "Prompt version history",
            "data-prompt-history": history.status
        },
        promptHistoryHeading(promptUrl, selectedVersion),
        promptHistoryEntries(history, selectedVersion, promptUrl),
        promptHistoryPager(promptUrl, history),
        promptVersionErrorNotice(versionSelectionError),
        selectedVersion ? selectedPromptVersionComparison(selectedVersion) : null
    );
}

export function PromptDetailView({
    prompt,
    reconciliation,
    history,
    selectedVersion,
    versionSelectionError
}: PromptDetailViewProperties): React.JSX.Element {
    const lineCount = prompt.content ? prompt.content.split("\n").length : 0;
    const characterCount = prompt.content ? prompt.content.length : 0;
    const isRole = prompt.kind === "role" || prompt.path.includes("roles");
    const related = [
        ...(isRole ? [{ label: "Agent", href: agentDetailHref(prompt.name) }] : []),
        { label: "Evaluations", href: `/evaluations?prompt=${encodeURIComponent(prompt.name)}` },
        ...(isRole ? [{ label: "Usage", href: `/usage?agent=${encodeURIComponent(prompt.name)}` }] : [])
    ];
    const relatedLinks = React.createElement(
        "nav",
        {
            // The links are shorter than the 24px target floor, so the gap keeps
            // their centres far enough apart when the row wraps.
            className: "flex flex-wrap gap-x-4 gap-y-3 text-xs",
            "aria-label": `Related to ${prompt.name}`,
            "data-section": "prompt-linkage"
        },
        ...related.map(({ label, href }) => React.createElement(NavigationLink, { key: label, href, className: ACTION_LINK_CLASS }, label))
    );
    // The exact path and revision are stated once, here, with a way to copy each.
    const sourceIdentity = React.createElement(
        "dl",
        {
            className: "grid grid-cols-1 items-center gap-x-3 gap-y-2 text-xs sm:grid-cols-[max-content_1fr]",
            "data-section": "prompt-source-identity"
        },
        ...[
            { term: "Path", value: prompt.path, copyLabel: "path" },
            { term: "Revision", value: prompt.revision, copyLabel: "revision" }
        ].flatMap(({ term, value, copyLabel }) => [
            React.createElement("dt", { key: term, className: MUTED_META_CLASS }, term),
            React.createElement(
                "dd",
                { key: `${term}-value`, className: "flex min-w-0 flex-wrap items-center gap-2" },
                React.createElement("code", { className: `min-w-0 wrap-anywhere ${MONO_META_CLASS}` }, value),
                React.createElement(CopyTextButton, { value, label: copyLabel })
            )
        ])
    );
    const header = React.createElement(
        "header",
        { className: `flex flex-col gap-3 ${DETAIL_PANEL_CLASS}` },
        React.createElement(
            "div",
            null,
            React.createElement("p", { className: ENTITY_EYEBROW_CLASS }, isRole ? "Agent role prompt" : "RuleSync command"),
            React.createElement(EntityTitle, { mono: true }, prompt.name)
        ),
        sourceIdentity,
        relatedLinks
    );
    const sourceHeader = React.createElement(
        "div",
        { className: "mb-3 flex flex-wrap items-center justify-between gap-3" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Prompt"),
        React.createElement("span", { className: MONO_META_CLASS }, `${lineCount} lines · ${characterCount} characters`)
    );
    const renderedPrompt =
        prompt.preview.length > 0
            ? React.createElement(PromptMarkdown, { body: prompt.preview })
            : React.createElement("p", { className: MUTED_BODY_CLASS }, "The canonical Markdown body is empty.");

    return React.createElement(
        PageBody,
        { feature: "prompt-detail", as: "article" },
        header,
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "aria-label": "Canonical prompt source",
                "data-prompt-source": "read-only"
            },
            sourceHeader,
            React.createElement(SourceView, {
                source: prompt.content,
                format: "Source",
                rendered: renderedPrompt
            })
        ),
        renderPromptHistory(prompt, history, selectedVersion, versionSelectionError),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "aria-label": "Reconciliation state",
                "data-section": "prompt-reconciliation"
            },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Reconciliation"),
            React.createElement(ReconciliationPanel, {
                status: reconciliation.status,
                history: reconciliation.history
            })
        )
    );
}
