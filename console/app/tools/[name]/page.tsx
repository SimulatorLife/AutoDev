import type { Metadata } from "next";
import { notFound } from "next/navigation";
import React from "react";

import { ResourceUnavailable } from "../../../src/components/status/ResourceUnavailable.ts";
import { findToolById, qualifiedToolName, readToolsFilters, ToolDetailView, ToolUsagePanel } from "../../../src/features/tools/index.ts";
import { toolsListHref } from "../../../src/features/tools/tools-list-url.ts";
import { catalogueDetailOutcome, type CatalogueObservation } from "../../../src/lib/server/catalogue-detail.ts";
import { controlApiFailureCode, fetchTools } from "../../../src/lib/server/control-api.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../../_console.ts";

export const dynamic = "force-dynamic";

/**
The address the detail page was opened with.

It carries the usage window the panel reads (`startDate`, `endDate`) and
the list's narrowing (`source`, `role`, `q`), which the breadcrumb travels
back with. The narrowing is read by the catalogue's own reader, so the
detail page and the list page read one address the same way.
*/
type ToolDetailSearchParameters = Readonly<Record<string, string | readonly string[] | undefined>>;

function first(value: string | readonly string[] | undefined): string {
    return typeof value === "string" ? value : (value?.[0] ?? "");
}

/**
How the tool catalogue was read.

The catalogue is a composite of two independent reads -- the RuleSync tool
declarations and the execution contract's role projection -- and the two
are observed separately. The catalogue can therefore only say a tool is
absent when both were read: a tool the RuleSync source alone declares is
missing from a catalogue whose contract half nobody read, and a tool the
contract alone projects is missing from one whose RuleSync half was not
read.
*/
function toolCatalogueObservation(validity: "valid" | "invalid" | "not-observed", isExecutionContractObserved: boolean): CatalogueObservation {
    if (validity === "invalid") {
        return { kind: "invalid", reason: null };
    }
    if (validity === "not-observed") {
        return {
            kind: "not-observed",
            reason: "The RuleSync tool declaration was not observed, so the catalogue's contents could not be read."
        };
    }
    if (!isExecutionContractObserved) {
        return {
            kind: "not-observed",
            reason: "The execution contract was not read, so the catalogue's role projection could not be read."
        };
    }
    return { kind: "observed" };
}

/**
The resource's own name, taken from the route parameter rather than from a
second fetch of the resource. The page body already reads the same
parameter, and a metadata function that fetched would double every
detail-page request.
*/
export async function generateMetadata({ params }: { readonly params: Promise<{ readonly name: string }> }): Promise<Metadata> {
    const { name: raw } = await params;
    const name = decodeURIComponent(raw);
    return { title: `${name} · Tools` };
}

export default async function ToolDetailPage({
    params,
    searchParams
}: {
    readonly params: Promise<{ readonly name: string }>;
    readonly searchParams?: Promise<ToolDetailSearchParameters>;
}): Promise<React.JSX.Element> {
    const [{ name: rawName }, sp] = await Promise.all([params, searchParams ?? Promise.resolve({} as ToolDetailSearchParameters)]);
    const { section, config } = readNodeContext("/tools");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("tool catalog data"));
    }

    // There is no Usage read here. The twenty-four hour telemetry aggregation
    // is the most expensive read the Console makes, and it answers a question
    // about one panel rather than about the page, so the browser reads it and
    // the panel fills in when it answers. The page is about the catalogue
    // entry, and the Control API answers that in milliseconds.
    const result = await fetchTools(config);
    if (result.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Tool details could not be loaded",
                code: controlApiFailureCode(result),
                message: result.message
            })
        );
    }

    // The catalogue owns the address of its own entries, so the lookup is the
    // catalogue's: the id the list wrote is the id that resolves, and any other
    // spelling addresses an entry the Console never linked.
    const tool = findToolById(result.data.tools, rawName);
    // A tool the catalogue does not hold has no page -- but only when the
    // catalogue was fully read. It is built from two independent reads, and a
    // catalogue whose RuleSync half or whose contract half was not observed
    // holds the entries that did arrive and says nothing about the rest, so a
    // tool that is not among them may well be there. That answers "this tool
    // could not be read", with the reason, rather than "this tool does not
    // exist", which is a claim nobody made.
    const outcome = catalogueDetailOutcome({
        subject: "Tool",
        source: "tool catalogue",
        invalidCode: "autodev_console_tools_catalogue_invalid",
        unobservedCode: "autodev_console_tools_catalogue_not_observed",
        observation: toolCatalogueObservation(result.data.validity, result.data.executionContractObserved)
    });
    if (!tool && outcome.kind === "unavailable") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: outcome.title,
                code: outcome.code,
                message: outcome.message,
                hint: outcome.hint
            })
        );
    }
    if (!tool) notFound();
    const startDate = first(sp.startDate);
    const endDate = first(sp.endDate);

    return React.createElement(
        ConsolePageShell,
        { section, breadcrumbs: [{ label: section, href: toolsListHref(readToolsFilters(sp)) }, { label: qualifiedToolName(tool) }] },
        React.createElement(ToolDetailView, {
            tool,
            coverage: result.data.coverage,
            validity: result.data.validity,
            executionContractObserved: result.data.executionContractObserved,
            usagePanel: React.createElement(ToolUsagePanel, {
                // The panel is given the entry rather than the names to match: the
                // catalogue owns a tool's identity, and the telemetry store only
                // knows the names it happened to record.
                tool,
                usageLink: result.data.usageLink,
                startDate,
                endDate
            }),
            // The list the operator came from. The detail route is a path, so the
            // narrowing travels beside it as a query and the breadcrumb returns
            // them to the list they were reading.
            listFilters: readToolsFilters(sp)
        })
    );
}
