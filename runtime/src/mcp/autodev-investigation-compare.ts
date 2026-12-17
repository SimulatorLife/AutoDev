import type { SessionDiagnosticsReport } from "@simulatorlife/autodev-core";

type Investigation = SessionDiagnosticsReport["threads"][number]["investigation"];
type Metric = "toolCalls" | "tokens" | "filesRead" | "repeatedReads" | "searches" | "repeatedSearches" | "ccc" | "graph" | "lsp";

const METRICS: readonly Metric[] = ["toolCalls", "tokens", "filesRead", "repeatedReads", "searches", "repeatedSearches", "ccc", "graph", "lsp"];

interface MetricSummary {
    readonly observed: number;
    readonly missing: number;
    readonly unavailableThreads: number;
    readonly total: number | null;
    readonly mean: number | null;
}

interface InvestigationSummary {
    readonly threads: number;
    readonly observedThreads: number;
    readonly unavailableThreads: number;
    readonly metrics: Record<Metric, MetricSummary>;
}

function isContextMetric(metric: Metric): metric is "ccc" | "graph" | "lsp" {
    return (["ccc", "graph", "lsp"] as readonly string[]).includes(metric);
}

function metricValue(record: Investigation, metric: Metric): number | undefined {
    if (isContextMetric(metric)) {
        return record.context?.[metric];
    }
    return record[metric] ?? undefined;
}

function aggregate(threads: SessionDiagnosticsReport["threads"]): InvestigationSummary {
    const available = threads.filter((thread) => thread.investigation.observed);
    const unavailableThreads = threads.length - available.length;
    const metrics = {} as Record<Metric, MetricSummary>;

    for (const metric of METRICS) {
        const values = available
            .map((thread) => metricValue(thread.investigation, metric))
            .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
        const total = values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
        metrics[metric] = {
            observed: values.length,
            missing: threads.length - values.length,
            unavailableThreads,
            total,
            mean: total === null ? null : total / values.length
        };
    }

    return {
        threads: threads.length,
        observedThreads: available.length,
        unavailableThreads,
        metrics
    };
}

/**
Compare measured investigation metrics from two validated diagnostics reports.
Missing values remain missing; differences are descriptive and do not establish
causation.
*/
export function compareSessionInvestigations(
    before: SessionDiagnosticsReport,
    after: SessionDiagnosticsReport
): {
    readonly note: string;
    readonly before: InvestigationSummary;
    readonly after: InvestigationSummary;
    readonly deltas: Record<Metric, { readonly total: number | null; readonly mean: number | null }>;
} {
    const beforeSummary = aggregate(before.threads);
    const afterSummary = aggregate(after.threads);
    const deltas = {} as Record<Metric, { readonly total: number | null; readonly mean: number | null }>;

    for (const metric of METRICS) {
        const oldValue = beforeSummary.metrics[metric];
        const newValue = afterSummary.metrics[metric];
        deltas[metric] = {
            total: oldValue.total === null || newValue.total === null ? null : newValue.total - oldValue.total,
            mean: oldValue.mean === null || newValue.mean === null ? null : newValue.mean - oldValue.mean
        };
    }

    return {
        note: "Descriptive comparison only; differences do not establish causation.",
        before: beforeSummary,
        after: afterSummary,
        deltas
    };
}
