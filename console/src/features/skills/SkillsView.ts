import type { ControlApiSkillsResponse, RuleSyncValidationIssue, ScopedSkillDefinition, SkillEligibility } from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { FilterBar } from "../../components/filters/FilterBar.ts";
import { AutoSubmitSelectField } from "../../components/forms/AutoSubmitSelectField.ts";
import { CALLOUT_ERROR_CLASS, CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { StatGrid } from "../../components/panels/DetailGrid.ts";
import { SourceValidationIssues } from "../../components/status/SourceValidationIssues.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";
import { Chip, chipList } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { PathText } from "../../components/tables/PathText.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, skillDetailHref } from "../../lib/routes.ts";
import { NOT_INSTALLED_LABEL, SKILL_SCOPE_LABEL, skillWorkspaceLabel } from "./skill-scope.ts";
import { filterSkills, SKILLS_LIST_PATH, type SkillsListFilters } from "./skills-list-url.ts";

const WORKSPACE_TEXT_CLASS = "font-mono text-xs text-fg-secondary break-normal";

/**
What the Runtime observed about one skill.

`null` is "nothing has been observed for this skill" and `0` is "observed,
and it never happened". The two are different facts, so they stay apart: a
page that turns "no evidence" into "zero" claims to know something it does
not.
*/
type SkillObservation = Pick<ControlApiSkillsResponse["skills"][number], "observedUse" | "observedError">;

/**
The Runtime's skill telemetry.

The collection-level fact is here as well as the per-skill one, because
"the Runtime has observed no skill telemetry at all" and "this skill has
never been seen" are different questions with different answers.
*/
export interface SkillTelemetry {
    /**
  Whether the Runtime has observed any skill telemetry at all.
  */
    readonly observed: boolean;
    /**
  What was observed for each skill, by name.
  */
    readonly bySkill: ReadonlyMap<string, SkillObservation>;
}

/**
Skills resource view.

Configuration vs. runtime evidence are separate concerns. A configured
skill is only that: configured and possibly eligible. Whether it was
read, or failed to read, must come from runtime telemetry.

A skill's reach is a third fact again, and it is not a setting: where the
skill is installed decides which roles can reach it at all. A skill in the
catalogue and installed nowhere is a configuration defect, so the page says
so instead of listing it as though it were live.

The catalogue and role assignments are a single read-only view.
*/

export interface SkillsViewProperties {
    readonly skills: readonly ScopedSkillDefinition[];
    readonly eligibility: readonly SkillEligibility[];
    /**
  The skills the execution contract assigns that no canonical source exists
  for.
  
  Null when the catalogue was not read: the join between the contract's
  assignments and the catalogue's names was not performed, so the set is not
  known rather than empty. The catalogue's own state says the same thing on
  the page.
  */
    readonly unresolvedAssignments: readonly SkillEligibility[] | null;
    readonly sourceValidity: boolean | null;
    /**
  How the canonical catalog is invalid.
  
  Required rather than defaulted to `[]`: an invalid catalog renders no
  skills, so without the reasons the page says "the catalog is empty" for a
  directory that holds six and cannot apply one of them.
  */
    readonly validationIssues: readonly RuleSyncValidationIssue[];
    /**
  Roles the execution contract declares, and its digest.
  */
    readonly assignmentRoles: readonly string[];
    readonly executionContractRevision: string | null;
    /**
  The exposure and use the Runtime has observed.
  
  Required rather than defaulted: a page that cannot say whether any
  telemetry has been observed must not claim that nothing happened.
  */
    readonly telemetry: SkillTelemetry;
    /**
  Whether the execution contract was read.
  
  The role assignments come from the contract, and the accessor that reads
  it falls back to an empty contract when the read fails: an empty contract
  and a contract nobody read look the same to a caller that only sees the
  roles. They are not the same claim, and the card that counts the
  assignments -- and the roles the filter may offer -- depend on
  which one it was.
  */
    readonly executionContractObserved: boolean;
    /**
  The role the list is narrowed to.
  
  Optional, because a caller that does not narrow by role says so by
  leaving it out rather than by passing an empty string.
  */
    readonly role?: string | undefined;
}

/**
What an empty skill table has to say.

Three different facts end with an empty table: the source is invalid, the
source was not observed, a role excluded everything, and the catalogue is
genuinely empty. Only the caller knows which one it is rendering, and the
operator needs to know too -- "no skills configured" when the role was
"worker" says the catalogue is empty, and it is not.
*/
function skillEmptyMessage(sourceValidity: boolean | null, isNarrowed: boolean): string {
    if (sourceValidity === false) {
        return "RuleSync `.rulesync/skills/` is invalid; no catalog was projected.";
    }
    if (sourceValidity === null) {
        return "RuleSync `.rulesync/skills/` was not observed.";
    }
    if (isNarrowed) {
        // Not "no skills configured": the catalogue holds them, and the role is
        // what removed them from view.
        return "No skills found matching the current criteria.";
    }
    return "No skills configured in RuleSync `.rulesync/skills/`.";
}

/**
How many times the Runtime saw something happen.

`null` is "nothing has been observed" and `0` is "observed, and it never
happened". The two are different facts, so a count of zero is printed as a
zero and never as "not observed".
*/
function observedCountLabel(count: number | null, noun: string): string {
    if (count === null) return NOT_OBSERVED_LABEL;
    return `${count} ${noun}`;
}

/**
What the Runtime has observed about one skill.

A skill with no observation says so once, rather than twice: "Not
observed · Not observed" reads like two facts where there is one.

The failure count is stated beside the uses because they are different
facts: a skill whose reads all failed was tried and did not work, which is
not the same as a skill nobody tried.
*/
function skillObservationLine(observation: SkillObservation | undefined): string {
    const use = observation?.observedUse ?? null;
    const error = observation?.observedError ?? null;
    if (use === null && error === null) return NOT_OBSERVED_LABEL;
    return `${observedCountLabel(use, "used")} · ${observedCountLabel(error, "failed")}`;
}

/**
The state of one skill, as the State column says it.

A skill that is installed nowhere comes first: it cannot be invoked by
anybody, so saying it is "Assigned" would report the contract's opinion
instead of what an agent can actually reach.
*/
function skillStateBadge(
    skill: ScopedSkillDefinition,
    item: SkillEligibility | undefined,
    executionContractRevision: string | null
): React.JSX.Element {
    if (skill.scope === null) {
        return React.createElement(StatusBadge, {
            status: "invalid",
            label: "Unreachable",
            title: "In the skill catalog, but installed nowhere on this machine, so no agent role can invoke it."
        });
    }
    if (item === undefined || executionContractRevision === null) {
        return React.createElement(StatusBadge, {
            status: NOT_OBSERVED_STATUS
        });
    }
    if (item.roleAssignment === "unavailable") {
        return React.createElement(StatusBadge, {
            status: "unavailable",
            label: "Unverified",
            title: "Installed in the repository, but its SKILL.md or the role policy could not be verified, so no role is granted it."
        });
    }
    if (item.roleAssignment === "default") {
        return React.createElement(StatusBadge, {
            status: "ready",
            label: "Available",
            title: "Installed in this repository with no role restriction, so every declared role working there may use it."
        });
    }
    if (item.roles.length === 0) {
        return React.createElement(StatusBadge, {
            status: "unavailable",
            label: "Not assigned",
            title: "In the skill catalog, but assigned to no agent role, so nothing can invoke it."
        });
    }
    return React.createElement(StatusBadge, {
        status: "ready",
        label: "Assigned",
        title: `Assigned to ${item.roles.join(", ")}`
    });
}

/**
The callout for the assignments that no canonical source backs.

It is a defect the operator can act on, so it is an alert; the catalogue's
own state carries everything the page could not observe. A null set is not a
defect: the join was not performed, and the catalogue says why.
*/
function unresolvedAssignmentsSection(assignments: readonly SkillEligibility[] | null): React.JSX.Element | null {
    if (assignments === null || assignments.length === 0) return null;
    return React.createElement(
        "section",
        {
            className: CALLOUT_WARNING_CLASS,
            role: "alert",
            "data-unresolved-skill-assignments": assignments.length
        },
        React.createElement("h2", { className: "font-semibold" }, "Unresolved role assignments"),
        React.createElement(
            "p",
            { className: "mt-1 text-xs" },
            "The execution contract assigns these skills, but no canonical RuleSync skill source exists:"
        ),
        React.createElement(
            "ul",
            { className: "mt-2 flex flex-col gap-1" },
            assignments.map((item) =>
                React.createElement(
                    "li",
                    { key: item.skill },
                    React.createElement(StatusBadge, {
                        status: "invalid",
                        label: item.skill
                    }),
                    React.createElement("span", { className: "ml-2 text-xs" }, `Assigned to: ${item.roles.join(", ")}`)
                )
            )
        )
    );
}

/**
What the roles column says for a skill that has no role chips to show.
*/
const EMPTY_ROLES_LABEL: Readonly<Record<SkillEligibility["roleAssignment"], string>> = {
    explicit: "No roles assigned",
    default: "All roles",
    unavailable: "Unavailable"
};

function configuredSkillCount(sourceValidity: boolean | null, installedCount: number): number | string {
    if (sourceValidity === true) return installedCount;
    return sourceValidity === false ? "Invalid" : NOT_OBSERVED_LABEL;
}

function sumObserved(
    skills: SkillsViewProperties["skills"],
    telemetry: SkillsViewProperties["telemetry"],
    field: "observedUse" | "observedError"
): number | null {
    let total = 0;
    let isObservedAny = false;
    for (const skill of skills) {
        const value = telemetry.bySkill.get(skill.name)?.[field] ?? null;
        if (value === null) {
            continue;
        }

        total += value;
        isObservedAny = true;
    }
    return isObservedAny ? total : null;
}

/**
The cards that count what the Runtime observed rather than what the catalogue
declares.

A total the Runtime has not observed is not a zero: it says the evidence is
absent, so the card shows the unobserved label until the evidence arrives.
*/
function observedStatCards(isObserved: boolean, use: number | null, failures: number | null): readonly React.JSX.Element[] {
    return [
        React.createElement(StatCard, {
            title: "Usage Evidence",
            value: use !== null && isObserved ? use : NOT_OBSERVED_VALUE,
            subtitle: use !== null && isObserved ? "SKILL.md reads delivered to an agent" : "Awaiting OTel evidence"
        }),
        React.createElement(StatCard, {
            title: "Observed Failures",
            value: failures !== null && isObserved ? failures : NOT_OBSERVED_VALUE,
            subtitle: failures !== null && isObserved ? "SKILL.md reads that failed" : "Awaiting OTel evidence"
        })
    ];
}

export function SkillsView({
    skills,
    eligibility,
    unresolvedAssignments,
    validationIssues,
    sourceValidity,
    assignmentRoles,
    executionContractRevision,
    telemetry,
    executionContractObserved,
    role = ""
}: SkillsViewProperties): React.JSX.Element {
    const catalogNames = new Set(skills.map((skill) => skill.name));
    const eligibleSkills = new Set(eligibility.filter((item) => item.roles.length > 0 && catalogNames.has(item.skill)).map((item) => item.skill));
    // A skill that is installed nowhere cannot be reached by any role, so it is
    // not a configured skill: it is a catalogue entry whose install is missing.
    // Counting it as configured would say a skill is live when no agent can
    // invoke it.
    const installedSkills = skills.filter((skill) => skill.scope !== null);
    const configuredCount = configuredSkillCount(sourceValidity, installedSkills.length);
    const assignedCount = sourceValidity === true && executionContractObserved ? eligibleSkills.size : NOT_OBSERVED_VALUE;

    // What the Runtime has observed. The totals are over the skills that were
    // observed, and a skill with no observation contributes nothing rather than
    // a zero: "no evidence" and "observed and never happened" are different
    // facts, and the cards below say which one they are.
    const observedUseTotal = sumObserved(skills, telemetry, "observedUse");
    const observedErrorTotal = sumObserved(skills, telemetry, "observedError");

    // The roles each skill is assigned to, by name. The narrowing is applied
    // here rather than by the page, because the facts above it are about the
    // catalogue and not about the view of it: the "Role-assigned" card counts
    // every eligible skill in the catalogue, and that number must not shrink
    // because the operator narrowed the list.
    const eligibilityBySkill = new Map(eligibility.map((item) => [item.skill, item] as const));
    const rolesBySkill = new Map<string, readonly string[]>(eligibility.map((item) => [item.skill, item.roles] as const));

    const listFilters: SkillsListFilters = { role: role.trim() };
    const narrowed = filterSkills(skills, listFilters, rolesBySkill);
    const isNarrowed = listFilters.role !== "";

    const emptyMessage = skillEmptyMessage(sourceValidity, isNarrowed);

    const columns: ColumnDef<DataTableFeatures, ScopedSkillDefinition>[] = [
        {
            id: "name",
            header: "Skill Name",
            cell: ({ row: { original: skill } }) =>
                React.createElement(
                    "div",
                    { className: "min-w-0" },
                    React.createElement(
                        NavigationLink,
                        {
                            href: skillDetailHref(skill.name),
                            className: `${ACTION_LINK_CLASS} block wrap-anywhere font-mono font-semibold`,
                            title: skill.name
                        },
                        skill.name
                    ),
                    React.createElement(
                        "p",
                        {
                            className: `mt-0.5 wrap-anywhere ${MUTED_META_CLASS}`,
                            title: skill.description
                        },
                        skill.description
                    )
                ),
            meta: {
                weight: 290,
                align: "prose"
            }
        },
        {
            id: "eligibleRoles",
            header: "Eligible Roles",
            cell: ({ row: { original: skill } }) => {
                const item = executionContractObserved && executionContractRevision !== null ? eligibilityBySkill.get(skill.name) : undefined;
                return chipList({
                    items: item?.roleAssignment === "explicit" ? item.roles : [],
                    emptyLabel: item === undefined ? NOT_OBSERVED_LABEL : EMPTY_ROLES_LABEL[item.roleAssignment],
                    testId: "skill-roles",
                    renderItem: (agentRole) =>
                        React.createElement(
                            Chip,
                            {
                                href: agentDetailHref(agentRole),
                                label: `Open agent role ${agentRole} for skill ${skill.name}`
                            },
                            agentRole
                        )
                });
            },
            meta: {
                align: "tokens",
                weight: 250
            }
        },
        {
            id: "status",
            header: "State",
            cell: ({ row: { original: skill } }) => {
                const item = eligibilityBySkill.get(skill.name);
                const badge = skillStateBadge(skill, item, executionContractRevision);
                const observed = skillObservationLine(telemetry.bySkill.get(skill.name));
                return React.createElement(
                    "div",
                    { className: "flex min-w-0 flex-col gap-1" },
                    badge,
                    React.createElement("span", { className: MUTED_META_CLASS }, observed)
                );
            },
            meta: {
                weight: 188
            }
        },
        {
            id: "scope",
            header: "Installed In",
            // The scope and the workspace are what tells two installs apart at a
            // glance. The exact directory and the source path are on the skill's own
            // page, where they can be copied.
            cell: ({ row: { original: skill } }) =>
                React.createElement(
                    "div",
                    { className: "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1", "data-skill-scope": skill.scope ?? "not-installed" },
                    // A skill that is installed nowhere is not in a scope like the
                    // others, so it says so in muted text instead of a chip.
                    skill.scope === null
                        ? React.createElement("span", { className: MUTED_META_CLASS }, NOT_INSTALLED_LABEL)
                        : React.createElement(Chip, null, SKILL_SCOPE_LABEL[skill.scope]),
                    skill.scope === "repo"
                        ? React.createElement(PathText, { path: skillWorkspaceLabel(skill), className: WORKSPACE_TEXT_CLASS })
                        : null
                ),
            meta: {
                // The help says what the column is, because the column has no control in
                // it and an operator looking for a way to change it has to be told there
                // is none: the scope is read from the install on this machine.
                headerHelp:
                    "Where the skill is installed, read from this machine. It is a fact about the install, not a setting, so the Console cannot change it.",
                align: "tokens",
                weight: 230
            }
        }
    ];

    const roleFilter =
        assignmentRoles.length === 0
            ? null
            : React.createElement(AutoSubmitSelectField, {
                  name: "role",
                  label: "Role:",
                  defaultValue: listFilters.role,
                  testId: "skills-role",
                  options: [{ value: "", label: "All roles" }, ...assignmentRoles.map((name) => ({ value: name, label: name }))]
              });

    return React.createElement(
        PageBody,
        {
            feature: "skills",
            attributes: {
                "data-skill-runtime-observed": String(telemetry.observed),
                "data-skill-source-validity": sourceValidity === null ? "not-observed" : String(sourceValidity)
            }
        },
        sourceValidity === false
            ? React.createElement(
                  "p",
                  {
                      className: CALLOUT_ERROR_CLASS,
                      role: "alert"
                  },
                  "RuleSync `.rulesync/skills/` is invalid; catalog contents are unavailable."
              )
            : sourceValidity === null
              ? React.createElement(
                    "p",
                    {
                        className: CALLOUT_WARNING_CLASS,
                        role: "status"
                    },
                    "RuleSync `.rulesync/skills/` has not been observed."
                )
              : null,
        React.createElement(
            StatGrid,
            { columns: 4 },
            React.createElement(StatCard, {
                title: "Configured",
                value: configuredCount,
                ...(sourceValidity === true && {
                    subtitle: `of ${skills.length} in the catalog`
                })
            }),
            React.createElement(StatCard, {
                title: "Role-assigned",
                value: assignedCount,
                // The denominator is the catalogue, not the installed skills: this card
                // counts what the execution contract assigns, and a skill it assigns
                // that is installed nowhere is still assigned -- it is simply
                // unreachable, and the row says so.
                ...(sourceValidity === true && {
                    subtitle: `of ${skills.length} in the catalog`
                })
            }),
            ...observedStatCards(telemetry.observed, observedUseTotal, observedErrorTotal)
        ),
        unresolvedAssignmentsSection(unresolvedAssignments),
        React.createElement(
            "section",
            {
                className: "flex flex-col gap-3",
                "data-skill-assignment-revision": executionContractRevision ?? "none",
                "data-skill-assignment-roles": assignmentRoles.length
            },
            React.createElement(
                FilterBar,
                {
                    label: "Skill filters",
                    action: SKILLS_LIST_PATH,
                    resetHref: isNarrowed ? SKILLS_LIST_PATH : undefined,
                    submitMode: "on-change",
                    // The count of what is in view belongs to the filter that narrowed
                    // it, and only when something was narrowed: an unfiltered catalogue
                    // reporting "16 of 16 skills" says nothing the stat row above it does
                    // not already say.
                    summary: isNarrowed ? `Showing ${narrowed.length} of ${skills.length} skills` : undefined,
                    dataAttributes: { "data-feature-filter": "skills" }
                },
                roleFilter
            ),
            React.createElement(
                "h2",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Agent Skills"
            ),
            React.createElement<DataTableProperties<ScopedSkillDefinition>>(DataTable, {
                data: narrowed,
                columns,
                keyExtractor: (s: ScopedSkillDefinition) => s.path,
                emptyMessage
            })
        ),
        React.createElement(SourceValidationIssues, {
            issues: validationIssues,
            testId: "skill-catalog-validation-issues",
            subject: "Skill catalog"
        })
    );
}
