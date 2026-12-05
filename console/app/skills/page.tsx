import type { Metadata } from "next";
import React from "react";

import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { readSkillsFilters } from "../../src/features/skills/skills-list-url.ts";
import { SkillsView } from "../../src/features/skills/SkillsView.ts";
import { controlApiFailureCode, fetchSkills } from "../../src/lib/server/control-api.ts";
import {
    skillEligibilityFromControlApi,
    skillsFromControlApi,
    skillTelemetryFromControlApi,
    unresolvedSkillAssignmentsFromControlApi
} from "../../src/lib/server/views.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: "Skills"
};

export default async function SkillsPage({
    searchParams
}: {
    readonly searchParams?: Promise<Record<string, string | readonly string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const { section, config } = readNodeContext("/skills");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("skill configuration"));
    }
    const [query, result] = await Promise.all([
        searchParams ?? Promise.resolve({} as Record<string, string | readonly string[] | undefined>),
        fetchSkills(config)
    ]);
    if (result.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Skills could not be loaded",
                code: controlApiFailureCode(result),
                message: result.message
            })
        );
    }
    const skills = skillsFromControlApi(result.data);
    const eligibility = skillEligibilityFromControlApi(result.data);
    const unresolvedAssignments = unresolvedSkillAssignmentsFromControlApi(result.data);
    // The Runtime's skill telemetry, from the same read: whether any telemetry
    // has been observed at all, and what was observed for each skill.
    const telemetry = skillTelemetryFromControlApi(result.data);
    const listFilters = readSkillsFilters(query);
    return React.createElement(
        ConsolePageShell,
        {
            section,
            // The badge counts the catalogue, and it is a count only when the
            // catalogue was read. An invalid or unreadable source publishes an
            // empty list, and a badge with that list's length would claim the
            // repository holds no skill -- which is a claim about the read, not
            // about the repository. A badge with no number says the count is not
            // known.
            ...(result.data.valid === true && { counts: { Skills: skills.length } })
        },
        React.createElement(SkillsView, {
            skills,
            eligibility,
            unresolvedAssignments,
            sourceValidity: result.data.valid,
            executionContractObserved: result.data.executionContractObserved,
            validationIssues: result.data.issues,
            // Drawn from the same catalog read rather than from a route of its own:
            // the revision and the assignable roles are properties of the execution
            // contract this response already carries, and re-reading the catalog to
            // show the same page twice would be two reads of one fact.
            assignmentRoles: result.data.assignmentRoles,
            executionContractRevision: result.data.executionContractRevision,
            telemetry,
            role: listFilters.role
        })
    );
}
