import type { PromptAsset, RuleSyncValidationIssue } from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { FilterBar, FilterSearchField } from "../../components/filters/FilterBar.ts";
import { CALLOUT_ERROR_CLASS, CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { StatGrid } from "../../components/panels/DetailGrid.ts";
import { SourceValidationIssues } from "../../components/status/SourceValidationIssues.ts";
import { NOT_OBSERVED_LABEL, StatusBadge } from "../../components/status/StatusBadge.ts";
import { Chip } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { PathText } from "../../components/tables/PathText.ts";
import { ENTITY_LINK_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { filterPrompts, PROMPTS_LIST_PATH } from "./prompts-list-url.ts";

export interface PromptsViewProperties {
    /**
  The catalogue: every canonical command and role prompt.
  
  The narrowing is applied here and not by the page, because the stat row
  above the table is about the catalogue and not about the view of it. A
  page that narrowed the list before handing it over would have made the
  "Canonical Prompts" card report the narrowed count for a catalogue of
  seventy-six, which is a different claim from the one the card makes -- and
  the navigation badge beside it would have said seventy-six.
  */
    readonly commands: readonly PromptAsset[];
    /**
  The query the list is narrowed by, if any.
  */
    readonly query?: string | undefined;
    readonly commandSourceValidity: boolean | null;
    /**
  Whether the role prompts were read.
  
  The catalogue is two independent reads -- the RuleSync command catalogue
  and the canonical role-prompt directory -- and a count over it is a number
  only when both were observed. The role prompts' read fails on a directory
  that cannot be listed, and an empty list there would have claimed the
  repository holds no role prompt.
  */
    readonly rolePromptsObserved: boolean;
    /**
  Why the catalog is invalid.
  
  Required rather than defaulted to `[]`: an invalid catalog renders an
  empty command list, so without the reasons the page says "no commands"
  for a directory that holds several and cannot apply them.
  */
    readonly validationIssues: readonly RuleSyncValidationIssue[];
}

/**
What the empty list says.

Five different facts end with an empty table: the source is invalid, the
source was not observed, the query excluded everything, the catalogue is
genuinely empty, and the role prompts were not read. Only the caller knows
which one it is rendering, and the operator needs to know too -- "no
commands are configured" when the query was "review" says the catalog is
empty, and it is not.
*/
function promptEmptyMessage(commandSourceValidity: boolean | null, query: string, areRolePromptsObserved: boolean): string {
    if (commandSourceValidity === false) {
        return "No prompt entries are available while the canonical command source is invalid.";
    }
    if (commandSourceValidity === null) {
        return "The canonical command source has not been observed.";
    }
    if (!areRolePromptsObserved) {
        // The catalogue is empty over a scope that was only partly read: the role
        // prompts' half of it was never read, so it is not known to be empty.
        return "No prompt entries were observed in the canonical sources.";
    }
    if (query.length > 0) {
        return "No canonical prompts or commands found matching the current criteria.";
    }
    return "No canonical prompts or commands are configured.";
}

/**
The catalogue's counts, and what each one is a measurement of.

The catalogue is two independent reads -- the RuleSync command catalogue
and the canonical role-prompt directory -- and a count over it is a number
only when both were observed: one unread read makes the count incomplete
rather than small, and an incomplete count is not a count. Each source's own
count is a measurement of that source's read, and the catalogue's own size
is a measurement of both.
*/
function promptsCatalogueCounts(
    commands: readonly PromptAsset[],
    commandSourceValidity: boolean | null,
    areRolePromptsObserved: boolean
): {
    readonly canonical: number | string;
    readonly commands: number | string;
    readonly rolePrompts: number | string;
    readonly observed: boolean;
} {
    const commandCount = commands.filter((c) => c.kind === "command" || c.path.includes("commands")).length;
    const rolePromptCount = commands.filter((c) => c.kind === "role" || c.path.includes("roles")).length;
    const isObserved = commandSourceValidity === true && areRolePromptsObserved;
    return {
        canonical: commandSourceValidity === false ? "Invalid" : isObserved ? commands.length : NOT_OBSERVED_LABEL,
        commands: commandSourceValidity === true ? commandCount : commandSourceValidity === false ? "Invalid" : NOT_OBSERVED_LABEL,
        rolePrompts: areRolePromptsObserved ? rolePromptCount : NOT_OBSERVED_LABEL,
        observed: isObserved
    };
}

export function PromptsView({
    commands,
    query = "",
    validationIssues,
    commandSourceValidity,
    rolePromptsObserved
}: PromptsViewProperties): React.JSX.Element {
    // The narrowing happens here so the stat row can count the catalogue. The
    // page hands over the whole catalogue and the query, and this is where the
    // two meet: the rows are what the query selects, and the counts are what
    // the catalogue holds.
    const matching = filterPrompts(commands, query);
    const sourceIssues = React.createElement(SourceValidationIssues, {
        issues: validationIssues,
        testId: "command-validation-issues",
        subject: "Command catalog"
    });
    const counts = promptsCatalogueCounts(commands, commandSourceValidity, rolePromptsObserved);
    const catalogueObserved = counts.observed;
    const rolePromptNotice = rolePromptsObserved ? null : "The canonical role prompts were not observed; the catalogue's size is not known.";
    const commandSourceNotice =
        commandSourceValidity === false
            ? "RuleSync `.rulesync/commands/` is invalid; slash-command results are unavailable."
            : commandSourceValidity === null
              ? "RuleSync `.rulesync/commands/` was not observed."
              : rolePromptNotice;

    const columns: ColumnDef<DataTableFeatures, PromptAsset>[] = [
        {
            id: "name",
            header: "Command / Prompt",
            cell: ({ row: { original: prompt } }) =>
                React.createElement(
                    NavigationLink,
                    {
                        href: `/prompts/${encodeURIComponent(prompt.name)}`,
                        className: `block min-h-6 font-mono font-semibold text-fg ${ENTITY_LINK_CLASS}`,
                        "aria-label": `Open prompt ${prompt.name}`
                    },
                    prompt.kind === "role" || prompt.path.includes("roles") ? prompt.name : `/${prompt.name}`
                ),
            meta: {
                // The row's primary key, and the one thing on this page that cannot wrap:
                // `/composition-over-inheritance` is a single token with no separator the
                // browser may break at, and the target state forbids breaking discrete
                // content mid-token. It measures 245px, so 277 with the cell's own 32px of
                // padding is the floor. At 208 the cell granted 186px and cut five command
                // names -- including two by more than 50px.
                weight: 264
            }
        },
        {
            id: "kind",
            header: "Type",
            cell: ({ row: { original: prompt } }) => {
                const isRole = prompt.kind === "role" || prompt.path.includes("roles");
                return React.createElement(StatusBadge, {
                    status: "configured",
                    label: isRole ? "Role prompt" : "Command"
                });
            },
            meta: {
                // Sized against the pill, not the word. A `StatusBadge` is the widest thing
                // in this column by a wide margin -- status dot, rounded padding and all
                // -- and at 96 the cell cut it to "Comman" on every one of the 63 command
                // rows. A header-width check cannot see this: "Type" is short. "Role
                // prompt" measures 121px as a pill, so 153px of column is the floor, and
                // that is 4px above the header this column would otherwise be sized for.
                weight: 150
            }
        },
        {
            id: "path",
            header: "Canonical Source",
            cell: ({ row: { original: prompt } }) => React.createElement(PathText, { path: prompt.path }),
            meta: {
                align: "path",
                // Sized for its own header rather than its content. `PathText` declares
                // break opportunities with `<wbr>`, so the path wraps between segments and
                // no segment has to fit the column -- which is what makes this the one
                // column on the page that can be sized from a header alone. `.rulesync/`
                // is the constant leading segment and `SKILL.md`-style tails are constant
                // per kind; the varying middle is exactly the part a wrap keeps whole.
                weight: 170
            }
        },
        {
            id: "description",
            header: "Description",
            cell: ({ row: { original: prompt } }) => {
                const description = prompt.description;
                return React.createElement(
                    "span",
                    {
                        className: "text-xs text-fg-secondary",
                        title: description ?? undefined
                    },
                    description ?? "Description not provided"
                );
            },
            meta: {
                align: "prose",
                clampLines: 2,
                // Takes the remainder, because it is the one column on this page whose
                // content is already bounded: a clamped description discards its tail by
                // design, so widening it costs height the operator chose and narrowing it
                // costs rows. Every other column here has to clear a measured width.
                weight: 290
            }
        },
        {
            id: "related",
            header: "Related",
            cell: ({ row: { original: prompt } }) => {
                const isRole = prompt.kind === "role" || prompt.path.includes("roles");
                return React.createElement(
                    "div",
                    { className: "flex flex-wrap items-center gap-1" },
                    isRole
                        ? React.createElement(
                              Chip,
                              {
                                  href: `/agents/${encodeURIComponent(prompt.name)}`,
                                  className: "text-accent",
                                  // The chip's visible text is the same in every row, so its
                                  // accessible name has to carry the row it belongs to.
                                  label: `Agent profile for ${prompt.name}`
                              },
                              "Agent profile"
                          )
                        : null,
                    React.createElement(
                        Chip,
                        {
                            href: `/evaluations?prompt=${encodeURIComponent(prompt.name)}`,
                            className: MUTED_TEXT_CLASS,
                            // Seventy-six prompts each carried an "Evaluations" link with
                            // this same name, so a links list showed the same entry
                            // seventy-six times.
                            label: `Evaluations for ${prompt.name}`
                        },
                        "Evaluations"
                    )
                );
            },
            meta: {
                align: "tokens",
                // Sized for its widest single chip. "Evaluations" is 91px and the chips
                // wrap between items, which is the target state's rule for discrete cell
                // content -- so this is the second column here that can be sized from its
                // content without a wrap being needed.
                weight: 152
            }
        }
    ];

    const emptyMessage = promptEmptyMessage(commandSourceValidity, query, rolePromptsObserved);

    return React.createElement(
        PageBody,
        {
            feature: "prompts",
            attributes: {
                "data-prompt-command-source": commandSourceValidity === null ? "not-observed" : String(commandSourceValidity),
                // Whether the catalogue was fully observed. The two reads behind it
                // are the RuleSync command catalogue and the canonical role-prompt
                // directory, and a count over it is a number only when both were read.
                "data-prompts-observed": catalogueObserved ? "true" : "false",
                "data-prompts-role-source-observed": rolePromptsObserved ? "true" : "false"
            }
        },
        sourceIssues,
        // The list is the whole RuleSync catalog, so it is the one list in the
        // Console with no way to narrow it. It now takes the product's own filter
        // bar: a normal GET navigation, so the narrowed list is addressable and
        // shareable like every other filtered view.
        React.createElement(
            FilterBar,
            {
                label: "Prompt filters",
                action: PROMPTS_LIST_PATH,
                submitTestId: "prompts-filter",
                // Only a narrowed list has two numbers to report. An unfiltered list
                // saying "76 of 76 prompts and commands" is noise, and the stat row
                // above already states the catalogue's size.
                // The wording matches the tool catalogue's, so the two lists that
                // carry a filter bar answer a narrowed list the same way.
                //
                // The total is stated only when the catalogue was fully observed. A
                // catalogue whose role prompts were not read holds the commands that
                // were, and their number is exactly right for what arrived and
                // incomplete for what the unread source would have contributed.
                summary:
                    query.length > 0
                        ? catalogueObserved
                            ? `Showing ${matching.length} of ${commands.length} prompts and commands`
                            : `Showing ${matching.length} prompts and commands`
                        : undefined,
                dataAttributes: { "data-feature-filter": "prompts" }
            },
            React.createElement(FilterSearchField, {
                name: "q",
                defaultValue: query,
                label: "Search prompts and commands",
                placeholder: "Search prompts and commands…",
                testId: "prompts-search"
            })
        ),
        React.createElement(
            StatGrid,
            { columns: 4 },
            React.createElement(StatCard, {
                title: "Canonical Prompts",
                value: counts.canonical
            }),
            React.createElement(StatCard, {
                title: "RuleSync Commands",
                value: counts.commands,
                subtitle: ".rulesync/commands"
            }),
            React.createElement(StatCard, {
                title: "Agent Role Prompts",
                value: counts.rolePrompts,
                subtitle: "agents/prompts/roles"
            }),
            React.createElement(StatCard, {
                title: "Authority",
                value: "Canonical files",
                subtitle: "RuleSync commands + role prompts"
            })
        ),
        React.createElement(
            "section",
            {
                "data-section": "prompts-catalog"
            },
            React.createElement(
                "h2",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Available Prompts & Commands"
            ),
            commandSourceNotice
                ? React.createElement(
                      "p",
                      {
                          // These were quoted as `` "`${CALLOUT_ERROR_CLASS} mb-3`" `` --
                          // a template literal wrapped in a plain string, with the
                          // constants never imported at all. The notice rendered its text
                          // and its role, and a class attribute reading
                          // `class="${CALLOUT_ERROR_CLASS} mb-3"`, so an operator looking
                          // at an invalid RuleSync command source saw unstyled prose where
                          // every other failure state on the Console is a toned callout.
                          // Nothing caught it because the branch only runs when the command
                          // source is invalid or unobserved, and this page is valid.
                          className: commandSourceValidity === false ? `${CALLOUT_ERROR_CLASS} mb-3` : `${CALLOUT_WARNING_CLASS} mb-3`,
                          role: commandSourceValidity === false ? "alert" : "status",
                          "data-prompt-source-validity": commandSourceValidity === false ? "invalid" : "not-observed"
                      },
                      commandSourceNotice
                  )
                : null,
            React.createElement<DataTableProperties<PromptAsset>>(DataTable, {
                data: matching,
                columns,
                keyExtractor: (prompt: PromptAsset) => prompt.path,
                emptyMessage: emptyMessage
            })
        )
    );
}
