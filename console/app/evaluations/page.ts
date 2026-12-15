import { isOpenTelemetrySpanId, type UsageOperationResponse } from "@simulatorlife/autodev-core";
import type { Metadata } from "next";
import React from "react";

import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import {
    EVALUATION_RESULT_PARAM,
    EVALUATION_SPAN_PARAM,
    EVALUATIONS_PAGE_PARAM,
    filterEvaluations,
    filterOptionsFor,
    parseEvaluationsFilters,
    resolveEvaluationsPage,
    resolveEvaluationsTab,
    unreadWindow
} from "../../src/features/evaluations/evaluations-url.ts";
import { EvaluationsView, type EvaluationTraceLookup } from "../../src/features/evaluations/EvaluationsView.ts";
import { singleQueryValue } from "../../src/lib/routes.ts";
import { controlApiFailureCode, type ControlApiResult, fetchEvaluations, fetchUsageOperation } from "../../src/lib/server/control-api.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";

interface EvaluationsPageProperties {
    readonly searchParams?: Promise<Record<string, string | readonly string[] | undefined>>;
}

const HTTP_ERROR_KIND = "http-error";

function evaluationTraceState(result: ControlApiResult<UsageOperationResponse> | null): EvaluationTraceLookup {
    if (result === null) return { kind: "not-configured" };
    if (result.kind === "unauthorized") return { kind: "unauthorized" };
    if (result.kind === HTTP_ERROR_KIND) return { kind: HTTP_ERROR_KIND, status: result.status };
    if (result.kind !== "ok" || result.data.scope !== "trace-detail") return { kind: "unavailable" };
    switch (result.data.result.kind) {
        case "ok": {
            return { kind: "observed", detail: result.data.result.data };
        }
        case "invalid-span-id": {
            return { kind: "invalid-span-id" };
        }
        case "not-found": {
            return { kind: "not-found" };
        }
        case "not-configured": {
            return { kind: "not-configured" };
        }
        case "unauthorized": {
            return { kind: "unauthorized" };
        }
        case HTTP_ERROR_KIND: {
            return { kind: HTTP_ERROR_KIND, status: result.data.result.status };
        }
        default: {
            return { kind: "unavailable" };
        }
    }
}

/**
Evaluations resource view.

One bounded read of the AutoDev Control API `get-evaluations` operation,
then narrowing on the page. Filters, the open section, the open run, and the
open trace are all query parameters, so the whole surface is addressable
without JavaScript and every link can state what it preserves.
*/
export const metadata: Metadata = {
    title: "Evaluations"
};

function renderEvaluationsFailure(
    section: ReturnType<typeof readNodeContext>["section"],
    result: Exclude<Awaited<ReturnType<typeof fetchEvaluations>>, { kind: "ok" }>
): React.JSX.Element {
    const isTimeout = result.kind === "unreachable" && result.timedOut === true;
    return React.createElement(
        ConsolePageShell,
        { section },
        React.createElement(ResourceUnavailable, {
            title: isTimeout ? "Evaluations timed out" : "Evaluations could not be loaded",
            code: controlApiFailureCode(result),
            message: result.message,
            ...(isTimeout && {
                hint: "The Control API accepted the read and did not answer before the Console gave up. Check whether the evaluations query is slow against the telemetry store."
            })
        })
    );
}

function resolveTraceLookup(
    spanIdValues: string | readonly string[] | undefined,
    hasInvalidSpanSelection: boolean,
    traceLookupResult: ControlApiResult<UsageOperationResponse> | null
): EvaluationTraceLookup | null {
    if (spanIdValues === undefined) return null;
    return hasInvalidSpanSelection ? { kind: "invalid-span-id" } : evaluationTraceState(traceLookupResult!);
}

export default async function EvaluationsPage({ searchParams }: EvaluationsPageProperties): Promise<React.JSX.Element> {
    const parameters = searchParams ? await searchParams : {};
    const filters = parseEvaluationsFilters(parameters);
    const tab = resolveEvaluationsTab(parameters.tab);
    const page = resolveEvaluationsPage(parameters[EVALUATIONS_PAGE_PARAM]);
    const selectedResult = singleQueryValue(parameters[EVALUATION_RESULT_PARAM]);

    const spanIdValues = parameters[EVALUATION_SPAN_PARAM];
    const requestedSpanId = singleQueryValue(spanIdValues);
    const hasInvalidSpanSelection = spanIdValues !== undefined && !isOpenTelemetrySpanId(requestedSpanId);

    const { section, config } = readNodeContext("/evaluations");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("evaluation results"));
    }

    // The evaluations read and the trace-detail operation are answered
    // separately, in that order. Keeping the trace read after the evaluation
    // query preserves the page's existing load order against the telemetry store.
    const result = await fetchEvaluations(config);
    const traceLookupResult =
        spanIdValues === undefined || hasInvalidSpanSelection
            ? null
            : await fetchUsageOperation({ scope: "trace-detail", spanId: requestedSpanId! }, config);
    if (result.kind !== "ok") {
        return renderEvaluationsFailure(section, result);
    }

    const available = result.data.evaluations;
    const placed = filterEvaluations(available, filters);
    const evaluations = placed.results;
    const unread = unreadWindow(available, filters, result.data.truncated);
    const traceLookup = resolveTraceLookup(spanIdValues, hasInvalidSpanSelection, traceLookupResult);

    return React.createElement(
        ConsolePageShell,
        {
            section,
            // The store's own size, not the narrowed window. The sidebar describes the
            // resource, so it was reading as though a filter emptied it: on
            // `?role=nobody` the badge said "Evaluations (0)" while the card above it
            // said 5,000 retained, and two numbers for one resource on one screen with
            // nothing saying which was which. This is the same correction the
            // retained-results card needed, in the last place on this page that was
            // still reporting the window as the whole. The window and the narrowing
            // are already stated three times, all labelled, inside the page.
            counts: { Evaluations: result.data.totalEvaluations }
        },
        React.createElement(EvaluationsView, {
            evaluations,
            availableCount: available.length,
            // The store's own size, not the size of the window this read returned.
            // The filter summary states a narrowing against it, and a window that
            // reported itself as the whole history would make that summary wrong.
            totalCount: result.data.totalEvaluations,
            truncated: result.data.truncated,
            filters,
            filterOptions: filterOptionsFor(available, filters),
            tab,
            page,
            ...(placed.unplaceable !== 0 && { unplaceable: placed.unplaceable }),
            ...(placed.promptless !== 0 && { promptless: placed.promptless }),
            ...(unread !== undefined && { oldestReadAt: unread.oldestReadAt }),
            ...(selectedResult !== undefined && { selection: selectedResult }),
            // Only a span id the page accepts. A URL can name one that is not a span
            // id, and the trace panel already says so; carrying it into every link
            // would spread a selection the page has declared unreadable across the
            // page, and the one link that must keep it -- the drawer's close -- would
            // then be keeping something meaningless.
            ...(!hasInvalidSpanSelection && requestedSpanId !== undefined && { spanId: requestedSpanId }),
            ...(traceLookup && { traceLookup })
        })
    );
}
