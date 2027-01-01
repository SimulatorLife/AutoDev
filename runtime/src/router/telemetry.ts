/**
Source-owned OpenTelemetry instrumentation for the AutoDev router.

Every routed logical request and every physical provider/model attempt is
emitted as standard OTel spans. The router uses the official OTel JS SDK
and OTLP HTTP exporter; it never hand-builds OTLP payloads, never adds a
Collector, never modifies OpenLIT, and never duplicates telemetry. Spans
are only exported when a real OTEL_EXPORTER_OTLP_ENDPOINT is configured;
if the exporter is unavailable or initialization fails, telemetry degrades
to a no-op tracer without blocking the routed turn.

Span topology:
  autodev.routed_request          (one logical AutoDev routed request)
  └── gen_ai.client_operation     (one physical provider/model attempt,
                                   including fallback AND retries)

Standard gen_ai.* attributes are only attached when the owning response
(or attempted response) supplies a real value; absent values produce no
attribute. Token counts live on the attempt that consumed them; the
logical request never carries attempt tokens, so totals are never
double-counted between parent and child.

Privacy: this module never exports raw paths, prompts, credentials,
request/session/trace IDs or tool arguments as metric dimensions or as
sensitive span attributes. The source-confirmed GenAI conversation ID is
retained only on the attempt span for trace-level correlation.
autodev.workspace and
autodev.agent.role are attached only after value validation (non-empty,
non-"unattributed", trimmed, bounded length).
*/

import { type Context, context, type Meter, metrics, propagation, type Span, SpanKind, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { AggregationTemporalityPreference, OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { type InMemoryMetricExporter, MeterProvider, type MetricReader, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan, SpanExporter, TracerProvider } from "@opentelemetry/sdk-trace";
// Stable attribute keys come from the semantic-conventions index.
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import {
    ATTR_AUTODEV_CLIENT_SURFACE,
    type ClientSurface,
    isClientSurface,
    PLAYTESTS_ANALYST_ROLE,
    type RouterAllocationOutcome,
    type RouterAllocationReason,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";
import { safeAutoDevelopmentAgentRole } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { readOtlpHeaders, readOtlpMetricEndpoint, readOtlpTraceEndpoint } from "@simulatorlife/autodev-runtime/telemetry/otlp-config";
import type { ProviderPhaseTiming } from "@simulatorlife/autodev-runtime/telemetry/provider-phases";
import { safeAutoDevelopmentWorkspaceKey } from "@simulatorlife/autodev-runtime/telemetry/resource-context";
import { buildOtlpSpanProcessors, registerTracerProvider } from "@simulatorlife/autodev-runtime/telemetry/tracer-provider";

import { SKILL_READ_SOURCE } from "../shared/skill-read-observation.ts";
import type { GitCommitRecordOutcome, RecordGitCommitOptions } from "../telemetry/git-change-metrics.ts";
import { claimGitCommit } from "../telemetry/git-commit-claims.ts";
import { createRouterWorkspaceGitCommitObserver } from "./git-commit-observation.ts";
import type { RouterIngressEvent } from "./ingress.ts";
import { safeMetricLabel } from "./metric-label.ts";
import { createRecordedCommitCounter } from "./recorded-commit-metrics.ts";
// Experimental (incubating) attribute keys are imported via the package's
// `./incubating` subpath. NodeNext module resolution does not always resolve
// the subpath declaration, so the keys are also declared inline below to
// guarantee the source-of-truth attribute names compile under all settings.
const ATTR_GEN_AI_OPERATION_NAME = "gen_ai.operation.name" as const;
const ATTR_GEN_AI_PROVIDER_NAME = "gen_ai.provider.name" as const;
const ATTR_GEN_AI_REQUEST_MODEL = "gen_ai.request.model" as const;
const ATTR_GEN_AI_RESPONSE_MODEL = "gen_ai.response.model" as const;
const ATTR_GEN_AI_RESPONSE_FINISH_REASONS = "gen_ai.response.finish_reasons" as const;
const ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS = "gen_ai.usage.cache_read.input_tokens" as const;
const ATTR_GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS = "gen_ai.usage.cache_creation.input_tokens" as const;
const ATTR_GEN_AI_USAGE_INPUT_TOKENS = "gen_ai.usage.input_tokens" as const;
const ATTR_GEN_AI_USAGE_OUTPUT_TOKENS = "gen_ai.usage.output_tokens" as const;
const ATTR_HTTP_RESPONSE_STATUS_CODE = "http.response.status_code" as const;
const ATTR_GEN_AI_TOKEN_TYPE = "gen_ai.token.type" as const;
const ATTR_GEN_AI_ERROR_TYPE = "error.type" as const;
const ATTR_AUTODEV_WORKSPACE = "autodev.workspace" as const;
const ATTR_AUTODEV_AGENT_ROLE = "autodev.agent.role" as const;
/**
The source-confirmed session a request belongs to.

A session is the identity that makes a per-session view possible: it is
the conversation a request is part of, and it is the one dimension the
router knows that no breakdown can be reconstructed from afterwards. It
is a span attribute rather than a metric dimension -- session ids are
unbounded, so a dimension keyed on them would be a cardinality hazard --
and it is bounded and opaque before it is published.
*/
export const ATTR_AUTODEV_SESSION_ID = "autodev.session.id" as const;
export const METRIC_GIT_COMMITS = "autodev.git.commits";
export const METRIC_GIT_FILES_CHANGED = "autodev.git.files_changed";
export const METRIC_GIT_FILES_ADDED = "autodev.git.files_added";
export const METRIC_GIT_FILES_DELETED = "autodev.git.files_deleted";
export const METRIC_GIT_LINES_ADDED = "autodev.git.lines_added";
export const METRIC_GIT_LINES_REMOVED = "autodev.git.lines_removed";
/**
Marks a commit whose diff could not be fully summarized.
*/
export const ATTR_AUTODEV_GIT_PARTIAL = "autodev.git.partial" as const;
/**
How the actor on a commit was established.

`commit_identity` means the commit itself carried an AutoDev committer, so
the actor is read from git. `unattributed` means the commit was observed but
carries no agent identity -- a human commit, or one made before this
identity existed. Both are facts worth querying; a downstream breakdown must
be able to exclude the unattributed ones rather than average over them.
*/
export const ATTR_AUTODEV_GIT_ATTRIBUTION = "autodev.git.attribution" as const;
export const GIT_ATTRIBUTION_VALUES = Object.freeze(["commit_identity", "unattributed"] as const);

const METRIC_GEN_AI_CLIENT_TOKEN_USAGE = "gen_ai.client.token.usage";
const METRIC_GEN_AI_CLIENT_OPERATION_DURATION = "gen_ai.client.operation.duration";
const METRIC_LOGICAL_REQUEST_COUNT = "autodev.router.logical_requests";
const METRIC_LOGICAL_REQUEST_DURATION = "autodev.router.logical_request.duration";
const METRIC_CACHE_READ_TOKENS = "autodev.gen_ai.cache_read.input_tokens";
const METRIC_SKILL_EVENTS = "autodev.skill.events";
/**
Completed context compactions explicitly reported by an ACP agent.
*/
export const METRIC_CONTEXT_COMPACTIONS = "autodev.context.compactions";
/**
Agent launch attempts by stage: one point per stage an attempt reached.
*/
export const METRIC_AGENT_LAUNCHES = "autodev.agent.launches";
const ATTR_AUTODEV_LAUNCH_KIND = "autodev.launch.kind";
const ATTR_AUTODEV_LAUNCH_STAGE = "autodev.launch.stage";
const ATTR_AUTODEV_LAUNCH_REASON = "autodev.launch.reason";
/**
Seconds one attempt spent in a bridge-reported phase (`autodev.provider.phase`).
*/
export const METRIC_PROVIDER_PHASE_DURATION = "autodev.provider.phase.duration";
/**
`queued` (waiting for the provider, e.g. a free browser tab) or `on_site`.
*/
export const ATTR_AUTODEV_PROVIDER_PHASE = "autodev.provider.phase" as const;
/**
Seconds the attempt waited before the provider took it.
*/
export const ATTR_AUTODEV_PROVIDER_QUEUE_DURATION = "autodev.provider.queue.duration" as const;
/**
Seconds the provider spent on the attempt once it had it.
*/
export const ATTR_AUTODEV_PROVIDER_SITE_DURATION = "autodev.provider.site.duration" as const;

const TRACER_NAME = "autodev.router";
const TRACER_VERSION = "1.0.0";
const SERVICE_NAME = "autodev-router";
const ATTR_VALUE_MAX_LENGTH = 64;
const METRIC_AGENT_ROLES = new Set([
    "orchestrator",
    "subagent",
    "worker",
    "explorer",
    "docs-researcher",
    "validator",
    "default",
    "smart",
    "browser-tester",
    "playtester",
    PLAYTESTS_ANALYST_ROLE
]);

interface RouterTelemetryState {
    tracer: Tracer;
    provider: TracerProvider | null;
    meterProvider: MeterProvider | null;
    meter: Meter | null;
    metricReaderForTest: MetricReader | null;
    testExporter: SpanExporter | null;
    initialized: boolean;
    metricsInitialized: boolean;
    otlpExporterInstalled: boolean;
}

const state: RouterTelemetryState = {
    tracer: trace.getTracer(TRACER_NAME, TRACER_VERSION),
    provider: null,
    meterProvider: null,
    meter: null,
    metricReaderForTest: null,
    testExporter: null,
    initialized: false,
    metricsInitialized: false,
    otlpExporterInstalled: false
};

interface AttemptMetricContext {
    attributes: Record<string, string>;
    startedAt: number;
}

interface LogicalMetricContext {
    attributes: Record<string, string>;
    startedAt: number;
    requestId: string | null;
}

const attemptMetricContexts = new WeakMap<Span, AttemptMetricContext>();
const logicalMetricContexts = new WeakMap<Span, LogicalMetricContext>();

interface RouterMetricInstruments {
    logicalRequests: ReturnType<Meter["createCounter"]>;
    logicalRequestDuration: ReturnType<Meter["createHistogram"]>;
    genAiOperationDuration: ReturnType<Meter["createHistogram"]>;
    providerPhaseDuration: ReturnType<Meter["createHistogram"]>;
    genAiTokenUsage: ReturnType<Meter["createHistogram"]>;
    cacheReadTokens: ReturnType<Meter["createHistogram"]>;
    skillEvents: ReturnType<Meter["createCounter"]>;
    contextCompactions: ReturnType<Meter["createCounter"]>;
    agentLaunches: ReturnType<Meter["createCounter"]>;
    gitCommits: ReturnType<Meter["createCounter"]>;
    gitFilesChanged: ReturnType<Meter["createCounter"]>;
    gitFilesAdded: ReturnType<Meter["createCounter"]>;
    gitFilesDeleted: ReturnType<Meter["createCounter"]>;
    gitLinesAdded: ReturnType<Meter["createCounter"]>;
    gitLinesRemoved: ReturnType<Meter["createCounter"]>;
}

const routerInstruments: { current: RouterMetricInstruments | null } = { current: null };

function safeTrim(value: string | null | undefined): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > ATTR_VALUE_MAX_LENGTH) return null;
    return trimmed;
}

export function safeProviderName(provider: string | null | undefined): string | null {
    return safeTrim(provider);
}

export function safeModelName(model: string | null | undefined): string | null {
    return safeTrim(model);
}

function logTelemetryError(message: string): void {
    try {
        process.stderr.write(`[autodev-telemetry] ${message}\n`);
    } catch {
        /*
    ignore
    */
    }
}

/**
Git Usage derives exact time-window counts by subtracting cumulative counter
readings. Keep the Router's OTLP stream cumulative even if a process-wide
temporality preference requests delta data, which has different window
boundary semantics.
*/
export function createOtlpMetricExporter(endpoint: string, headers: Record<string, string>): OTLPMetricExporter {
    return new OTLPMetricExporter({
        url: endpoint,
        headers,
        temporalityPreference: AggregationTemporalityPreference.CUMULATIVE
    });
}

function createOtlpMetricReader(): MetricReader | null {
    const endpoint = readOtlpMetricEndpoint();
    if (!endpoint) return null;
    try {
        return new PeriodicExportingMetricReader({
            exporter: createOtlpMetricExporter(endpoint, readOtlpHeaders("metrics")),
            exportIntervalMillis: 60_000,
            exportTimeoutMillis: 10_000,
            cardinalityLimits: { default: 500 }
        });
    } catch {
        logTelemetryError("otlp_metric_exporter_configuration_failed");
        return null;
    }
}

function initializeMetrics(): void {
    if (state.metricsInitialized) return;
    state.metricsInitialized = true;
    // A test reader replaces the OTLP reader, as the test span exporter does.
    const reader = state.metricReaderForTest ?? createOtlpMetricReader();
    const readers = reader === null ? [] : [reader];
    try {
        if (readers.length === 0) {
            state.meter = metrics.getMeter(TRACER_NAME, TRACER_VERSION);
        } else {
            state.meterProvider = new MeterProvider({
                resource: resourceFromAttributes({
                    [ATTR_SERVICE_NAME]: SERVICE_NAME,
                    [ATTR_SERVICE_VERSION]: TRACER_VERSION
                }),
                readers
            });
            if (!metrics.setGlobalMeterProvider(state.meterProvider)) {
                logTelemetryError("global_meter_provider_already_registered");
            }
            state.meter = state.meterProvider.getMeter(TRACER_NAME, TRACER_VERSION);
        }
        routerInstruments.current = createMetricInstruments(state.meter);
    } catch {
        state.meterProvider = null;
        state.meter = metrics.getMeter(TRACER_NAME, TRACER_VERSION);
        routerInstruments.current = createMetricInstruments(state.meter);
        logTelemetryError("metric_provider_initialization_failed");
    }
}

function createMetricInstruments(meter: Meter): RouterMetricInstruments {
    return {
        logicalRequests: meter.createCounter(METRIC_LOGICAL_REQUEST_COUNT, {
            description: "Logical routed requests completed by the AutoDev router.",
            unit: "{request}"
        }),
        logicalRequestDuration: meter.createHistogram(METRIC_LOGICAL_REQUEST_DURATION, {
            description: "End-to-end duration of one AutoDev logical routed request.",
            unit: "s"
        }),
        genAiOperationDuration: meter.createHistogram(METRIC_GEN_AI_CLIENT_OPERATION_DURATION, {
            description: "Duration of one physical GenAI provider/model operation.",
            unit: "s"
        }),
        providerPhaseDuration: meter.createHistogram(METRIC_PROVIDER_PHASE_DURATION, {
            description: "Time one provider attempt spent in each phase a bridge reports: queued for the provider, then on it.",
            unit: "s"
        }),
        genAiTokenUsage: meter.createHistogram(METRIC_GEN_AI_CLIENT_TOKEN_USAGE, {
            description: "Number of input or output tokens used by one GenAI operation.",
            unit: "token"
        }),
        cacheReadTokens: meter.createHistogram(METRIC_CACHE_READ_TOKENS, {
            description: "Reported cached input tokens, a subset of input tokens.",
            unit: "token"
        }),
        skillEvents: meter.createCounter(METRIC_SKILL_EVENTS, {
            description: "Accepted AutoDev skill lifecycle observations; skill names are intentionally excluded from metric dimensions.",
            unit: "{event}"
        }),
        contextCompactions: meter.createCounter(METRIC_CONTEXT_COMPACTIONS, {
            description: "Completed context compactions explicitly reported by an ACP agent.",
            unit: "{compaction}"
        }),
        agentLaunches: meter.createCounter(METRIC_AGENT_LAUNCHES, {
            description: "Root and child agent launch attempts by stage; each attempt reaches each stage at most once.",
            unit: "{attempt}"
        }),
        gitCommits: meter.createCounter(METRIC_GIT_COMMITS, {
            description: "Commits created by AutoDev-managed agent work.",
            unit: "{commit}"
        }),
        gitFilesChanged: meter.createCounter(METRIC_GIT_FILES_CHANGED, {
            description: "Distinct paths touched by a commit (added, deleted, modified, or renamed).",
            unit: "{file}"
        }),
        gitFilesAdded: meter.createCounter(METRIC_GIT_FILES_ADDED, {
            description: "Paths added by a commit; a subset of files changed.",
            unit: "{file}"
        }),
        gitFilesDeleted: meter.createCounter(METRIC_GIT_FILES_DELETED, {
            description: "Paths deleted by a commit; a subset of files changed.",
            unit: "{file}"
        }),
        gitLinesAdded: meter.createCounter(METRIC_GIT_LINES_ADDED, {
            description: "Lines inserted by a commit, as reported by git numstat.",
            unit: "{line}"
        }),
        gitLinesRemoved: meter.createCounter(METRIC_GIT_LINES_REMOVED, {
            description: "Lines deleted by a commit, as reported by git numstat.",
            unit: "{line}"
        })
    };
}

function elapsedSeconds(startedAt: number): number {
    return Math.max(0, (performance.now() - startedAt) / 1000);
}

function metricRole(role: string | null | undefined): string | null {
    const safeRole = safeAutoDevelopmentAgentRole(role);
    return safeRole && METRIC_AGENT_ROLES.has(safeRole) ? safeRole : null;
}

function metricAttributes(options: {
    provider?: string | null | undefined;
    model?: string | null | undefined;
    workspace?: { key?: string | null | undefined } | null | undefined;
    role?: string | null | undefined;
    providerRole?: string | null | undefined;
    clientSurface?: ClientSurface | null | undefined;
}): Record<string, string> {
    const attributes: Record<string, string> = {};
    const provider = safeProviderName(options.provider);
    const model = safeModelName(options.model);
    const workspace = safeAutoDevelopmentWorkspaceKey(options.workspace?.key);
    const role = metricRole(options.role);
    if (provider) attributes[ATTR_GEN_AI_PROVIDER_NAME] = provider;
    if (model) attributes[ATTR_GEN_AI_REQUEST_MODEL] = model;
    if (workspace) attributes[ATTR_AUTODEV_WORKSPACE] = workspace;
    if (role) attributes[ATTR_AUTODEV_AGENT_ROLE] = role;
    if (options.providerRole === "orchestrator" || options.providerRole === "subagent") {
        attributes["autodev.router.provider_role"] = options.providerRole;
    }
    if (options.clientSurface !== undefined) {
        attributes[ATTR_AUTODEV_CLIENT_SURFACE] = safeMetricLabel(isClientSurface(options.clientSurface) ? options.clientSurface : null, "unknown");
    }
    return attributes;
}

function recordTokenMetrics(attributes: Record<string, string>, usage: AttemptUsage | null | undefined): void {
    if (!usage || !routerInstruments.current) return;
    const input = finiteTokenCount(usage.input);
    const output = finiteTokenCount(usage.output);
    const cacheRead = finiteTokenCount(usage.cacheRead);
    if (input !== null) {
        routerInstruments.current.genAiTokenUsage.record(input, {
            ...attributes,
            [ATTR_GEN_AI_TOKEN_TYPE]: "input"
        });
    }
    if (output !== null) {
        routerInstruments.current.genAiTokenUsage.record(output, {
            ...attributes,
            [ATTR_GEN_AI_TOKEN_TYPE]: "output"
        });
    }
    if (cacheRead !== null && input !== null && cacheRead <= input) {
        routerInstruments.current.cacheReadTokens.record(cacheRead, attributes);
    }
}

/**
Exported for deterministic tests and runtime diagnostics; contains no secret.
*/
export function isOtlpExporterInstalled(): boolean {
    return state.otlpExporterInstalled;
}

/**
Install a test exporter before the tracer provider is initialized.
Production does not call this; the test suite uses one in-memory exporter
and resets its contents between cases rather than replacing the global SDK.
*/
export function setTelemetryExporter(exporter: SpanExporter | null): void {
    if (state.initialized) {
        throw new Error("The telemetry test exporter must be set before the first span.");
    }
    state.testExporter = exporter;
}

/**
Configure one in-memory metrics exporter before the first telemetry event.
*/
export function setTelemetryMetricExporterForTest(exporter: InMemoryMetricExporter): void {
    if (state.metricsInitialized) {
        throw new Error("The telemetry test metric exporter must be set before the first telemetry event.");
    }
    state.metricReaderForTest = new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: 60_000
    });
}

export async function flushTelemetryMetrics(): Promise<void> {
    try {
        await state.meterProvider?.forceFlush();
    } catch {
        logTelemetryError("metric_export_flush_failed");
    }
}

/**
Initialize the official OpenTelemetry SDK synchronously and exactly once.
With no configured endpoint and no test exporter, the API's no-op tracer
remains in place. Exporter initialization is non-blocking with respect to
provider requests; BatchSpanProcessor sends spans asynchronously.
*/
export function ensureOtelInitialized(): Tracer {
    if (state.initialized) return state.tracer;
    state.initialized = true;
    initializeMetrics();
    try {
        const built = buildOtlpSpanProcessors({
            endpoint: readOtlpTraceEndpoint(),
            headers: readOtlpHeaders("traces"),
            testExporter: state.testExporter,
            onExporterError: () => logTelemetryError("otlp_exporter_configuration_failed")
        });
        state.otlpExporterInstalled = built.hasOtlpExporter;
        const spanProcessors = built.processors;
        if (spanProcessors.length === 0) return state.tracer;
        const provider = registerTracerProvider({
            resource: resourceFromAttributes({
                [ATTR_SERVICE_NAME]: SERVICE_NAME,
                [ATTR_SERVICE_VERSION]: TRACER_VERSION
            }),
            spanProcessors
        });
        state.provider = provider;
        state.tracer = trace.getTracer(TRACER_NAME, TRACER_VERSION);
    } catch {
        state.provider = null;
        state.otlpExporterInstalled = false;
        logTelemetryError("tracer_provider_initialization_failed");
    }
    return state.tracer;
}

export function getFinishedSpans(): ReadableSpan[] {
    const exporter = state.testExporter as (SpanExporter & { getFinishedSpans?: () => ReadableSpan[] }) | null;
    try {
        return typeof exporter?.getFinishedSpans === "function" ? [...exporter.getFinishedSpans()] : [];
    } catch {
        return [];
    }
}

export function resetTelemetryExporter(): void {
    const exporter = state.testExporter as (SpanExporter & { reset?: () => void }) | null;
    try {
        exporter?.reset?.();
    } catch {
        /*
    ignore test exporter cleanup failures
    */
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROHIBITED_ID_PREFIX_PATTERN = /^(?:(?:sess(?:ion)?|thread|turn|conversation|conv|request|req|user|usr)[_.-]|win(?:dow)?[_.-]?(?:id)?[_.-])/i;
const PROHIBITED_RAW_ID_PATTERN = /^(?:sess(?:ion)?|thread|turn|window|win|request|req|conversation|conv|user|usr)[_.-]id(?:[_.-]|$)/i;
const SAFE_CATEGORICAL_LABEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const HEX_HASH_PATTERN = /^[0-9a-f]{32,64}$/i;

function hasProhibitedIdPrefixWithDigit(value: string): boolean {
    const prefix = PROHIBITED_ID_PREFIX_PATTERN.exec(value)?.[0];
    if (!prefix) return false;

    let isContainsDigit = false;
    for (const character of value.slice(prefix.length).toLowerCase()) {
        const code = character.charCodeAt(0);
        if ((code < 48 || code > 57) && (code < 97 || code > 122)) {
            return false;
        }
        if (code >= 48 && code <= 57) isContainsDigit = true;
    }
    return isContainsDigit;
}

/**
Sanitize source-supplied category labels before attaching them to Router
telemetry. The shape and length checks reject values that look like opaque
identifiers; a caller that accepts an open vocabulary must still own a
separate cardinality bound.
*/
export function sanitizeCategoricalLabel(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (
        trimmed === "unattributed" ||
        !trimmed ||
        trimmed.length > ATTR_VALUE_MAX_LENGTH ||
        trimmed.toLowerCase() === "unknown" ||
        !SAFE_CATEGORICAL_LABEL_PATTERN.test(trimmed) ||
        UUID_PATTERN.test(trimmed) ||
        hasProhibitedIdPrefixWithDigit(trimmed) ||
        PROHIBITED_RAW_ID_PATTERN.test(trimmed) ||
        HEX_HASH_PATTERN.test(trimmed)
    )
        return null;
    return trimmed;
}

/**
The stages of one agent launch attempt, in order: received; the
routing/permission decision; the executor result; then the work's outcome
after start. An attempt that never started has no outcome stage.
*/
export type AgentLaunchStage = "attempted" | "admitted" | "rejected" | "started" | "failed_before_start" | "succeeded" | "failed" | "cancelled";

/**
Why an attempt was rejected, as a bounded category; the refusal's own
message never reaches telemetry.
*/
export type AgentLaunchRejection =
    | "invalid_request"
    | "invalid_role"
    | "workspace_denied"
    | "unknown_group"
    | "concurrency_limit"
    | "dispatch_refused"
    | "invalid_execution_context"
    | "duplicate_operation";

export interface RecordAgentLaunchStageOptions {
    /**
  A root launch has no parent session; a child is delegated by one.
  */
    readonly kind: "root" | "child";
    readonly stage: AgentLaunchStage;
    readonly role?: string | null | undefined;
    readonly workspace?: string | null | undefined;
    readonly provider?: string | null | undefined;
    readonly model?: string | null | undefined;
    readonly reason?: AgentLaunchRejection | undefined;
}

/**
Record that one launch attempt reached `stage`. Launch success is
started / (started + rejected + failed_before_start). The range-level
unresolved count is attempted less those three stage counts; it is not a
live count of currently pending launches.
*/
export function recordAgentLaunchStage(options: RecordAgentLaunchStageOptions): void {
    ensureOtelInitialized();
    if (!routerInstruments.current) return;
    const attributes = metricAttributes({
        provider: options.provider,
        model: options.model,
        workspace: options.workspace ? { key: options.workspace } : null,
        role: options.role
    });
    attributes[ATTR_AUTODEV_LAUNCH_KIND] = options.kind;
    attributes[ATTR_AUTODEV_LAUNCH_STAGE] = options.stage;
    if (options.reason) attributes[ATTR_AUTODEV_LAUNCH_REASON] = options.reason;
    try {
        routerInstruments.current.agentLaunches.add(1, attributes);
    } catch {
        logTelemetryError("agent_launch_recording_failed");
    }
}

/**
Record one commit's change output.

Only the dimensions the producing source actually knew are attached. The
commit id is used for idempotency and is deliberately *not* an attribute:
it is unbounded and identifies a specific object, both of which the privacy
rules forbid. File paths, repository URLs, and branch names never reach here
because the measurement never carries them.

The outcome tells a caller holding a durable source whether to offer the
commit again.
*/
export function recordGitCommit(options: RecordGitCommitOptions): GitCommitRecordOutcome {
    const counters = [options.filesChanged, options.filesAdded, options.filesDeleted, options.linesAdded, options.linesRemoved];
    if (counters.some((value) => !Number.isFinite(value) || value < 0)) {
        return "invalid";
    }

    ensureOtelInitialized();

    // Claim only after the measurement and telemetry sink are usable. A failed
    // or unavailable observation must not consume the commit's one idempotency
    // slot before any counters were emitted.
    if (!routerInstruments.current) return "unavailable";
    const claim = claimGitCommit(options.commit);
    if (claim !== "claimed") return claim;

    const attributes: Record<string, string> = metricAttributes({
        // Actor dimensions are only carried when the commit itself established
        // them. `metricAttributes` already drops anything that fails its bounded
        // allowlist, so an unknown role contributes no dimension at all.
        provider: options.actorFromCommitIdentity ? options.provider : null,
        model: options.model,
        workspace: options.workspace,
        role: options.actorFromCommitIdentity ? options.role : null
    });
    attributes[ATTR_AUTODEV_GIT_ATTRIBUTION] = options.actorFromCommitIdentity ? "commit_identity" : "unattributed";
    if (options.partial) attributes[ATTR_AUTODEV_GIT_PARTIAL] = "true";

    try {
        routerInstruments.current.gitCommits.add(1, attributes);
        routerInstruments.current.gitFilesChanged.add(options.filesChanged, attributes);
        routerInstruments.current.gitFilesAdded.add(options.filesAdded, attributes);
        routerInstruments.current.gitFilesDeleted.add(options.filesDeleted, attributes);
        routerInstruments.current.gitLinesAdded.add(options.linesAdded, attributes);
        routerInstruments.current.gitLinesRemoved.add(options.linesRemoved, attributes);
        return "recorded";
    } catch {
        logTelemetryError("git_commit_recording_uncertain");
        return "uncertain";
    }
}

/**
Router event listener for commit observations; this module owns the metric emitter.
*/
export const observeRouterWorkspaceGitCommits = createRouterWorkspaceGitCommitObserver(recordGitCommit);

/**
Counts the commits the shared gateway recorded since the last call.
*/
export const countRecordedGitCommits = createRecordedCommitCounter(recordGitCommit, {
    reportGap: (gap) => logTelemetryError(`recorded_commit_gap:${gap}`)
});

export interface LogicalRequestSpanOptions {
    requestId: string | null;
    role: string | null;
    providerRole: "orchestrator" | "subagent";
    workspace: { key: string; cwd?: string | null | undefined } | null;
    subject: string;
    requestedModel: string | null;
    memoryMode?: "jit" | "retrieval-only" | "disabled" | "invalid" | undefined;
    turnMetadataHeader?: string | null | undefined;
    /**
  The source-confirmed session the request belongs to.
  
  The Router resolves it from the request's own session identity. The
  process-wide anonymous bucket is not a session and is not published, so
  an unrelated set of requests is never attributed to one conversation.
  */
    sessionId?: string | null | undefined;
    /**
  The observed client surface that originated the request (from the
  `originator` header or `User-Agent`), or null when absent.
  */
    clientSurface?: ClientSurface | null | undefined;
}

type LogicalSpanAttributes = Record<string, string | number | boolean>;

/**
Copy the bounded request context onto each operation that Usage may query
independently. The logical request remains the authority; child attempts
carry the same safe workspace/role span attributes so a provider breakdown
can honor those filters without joining across spans or widening metric
dimensions.
*/
function addAutoDevelopmentSpanContext(
    attributes: LogicalSpanAttributes,
    requestContext: {
        readonly workspace?: { readonly key?: string | null } | null | undefined;
        readonly role?: string | null | undefined;
        readonly sessionId?: string | null | undefined;
        readonly clientSurface?: ClientSurface | null | undefined;
    }
): void {
    const workspace = safeAutoDevelopmentWorkspaceKey(requestContext.workspace?.key);
    if (workspace) attributes[ATTR_AUTODEV_WORKSPACE] = workspace;
    const role = safeAutoDevelopmentAgentRole(requestContext.role);
    if (role) attributes[ATTR_AUTODEV_AGENT_ROLE] = role;
    const sessionId = safeAutoDevelopmentSessionId(requestContext.sessionId);
    if (sessionId) attributes[ATTR_AUTODEV_SESSION_ID] = sessionId;
    const clientSurface = isClientSurface(requestContext.clientSurface) ? requestContext.clientSurface : null;
    if (clientSurface) attributes[ATTR_AUTODEV_CLIENT_SURFACE] = clientSurface;
}

function logicalRequestSpanData(options: LogicalRequestSpanOptions): {
    attributes: LogicalSpanAttributes;
    model: string | null;
} {
    const attributes: LogicalSpanAttributes = {
        "autodev.router.subject": safeTrim(options.subject) ?? "request",
        "autodev.router.provider_role": options.providerRole
    };
    addAutoDevelopmentSpanContext(attributes, options);
    const model = safeModelName(options.requestedModel);
    if (model) attributes["autodev.requested_model"] = model;
    if (options.memoryMode) {
        attributes["autodev.memory.mode"] = options.memoryMode;
    }

    return { attributes, model };
}

export function startLogicalRequestSpan(options: LogicalRequestSpanOptions): Span {
    ensureOtelInitialized();
    const { attributes, model } = logicalRequestSpanData(options);

    const span = state.tracer.startSpan("autodev.routed_request", {
        kind: SpanKind.INTERNAL,
        attributes
    });
    logicalMetricContexts.set(span, {
        attributes: metricAttributes({
            model,
            workspace: options.workspace,
            role: options.role,
            providerRole: options.providerRole,
            clientSurface: options.clientSurface ?? null
        }),
        startedAt: performance.now(),
        requestId: options.requestId
    });
    return span;
}

export interface EndLogicalRequestSpanOptions {
    status: "ok" | "error";
    errorMessage?: string | null | undefined;
    provider?: string | null | undefined;
}

/**
Record the policy's decision for one configured provider/model candidate.
Candidate decisions are span-only: they explain why an attempt did or did not
start without adding request, session, or model identifiers to metric labels.
*/
export function recordRouterAllocationDecision(options: {
    provider: string;
    model: string | null;
    role: string;
    outcome: RouterAllocationOutcome;
    reason: RouterAllocationReason;
}): void {
    const provider = sanitizeCategoricalLabel(options.provider);
    const role = safeAutoDevelopmentAgentRole(options.role);
    if (!provider || !role) return;

    const attributes: Record<string, string> = {
        "autodev.router.allocation.outcome": options.outcome,
        "autodev.router.allocation.reason": options.reason,
        [ATTR_GEN_AI_PROVIDER_NAME]: provider,
        [ATTR_AUTODEV_AGENT_ROLE]: role
    };
    const model = sanitizeCategoricalLabel(options.model);
    if (model) attributes[ATTR_GEN_AI_REQUEST_MODEL] = model;

    try {
        const span = ensureOtelInitialized().startSpan("autodev.router.allocation", { kind: SpanKind.INTERNAL, attributes });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
    } catch {
        logTelemetryError("allocation_decision_failed");
    }
}

export function endLogicalRequestSpan(span: Span, options: EndLogicalRequestSpanOptions): void {
    try {
        if (options.status === "error") {
            span.setStatus({
                code: SpanStatusCode.ERROR,
                message: safeTrim(options.errorMessage) ?? "routing failure"
            });
        } else {
            span.setStatus({ code: SpanStatusCode.OK });
        }
        const metricContext = logicalMetricContexts.get(span);
        if (metricContext && routerInstruments.current) {
            const outcome = options.status === "error" ? "error" : "success";
            const attributes = {
                ...metricContext.attributes,
                "autodev.router.outcome": outcome
            };
            routerInstruments.current.logicalRequests.add(1, attributes);
            routerInstruments.current.logicalRequestDuration.record(elapsedSeconds(metricContext.startedAt), attributes);
            logicalMetricContexts.delete(span);
        }
        span.end();
    } catch {
        logTelemetryError("logical_span_finalization_failed");
    }
}

const SAFE_SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
Record one observed skill read (from a native hook or the shared MCP
gateway) at the router's semantic boundary. The skill name and session are
span-only; metric dimensions are the bounded event, workspace, and
allowlisted agent role. Never attach paths, request IDs, read identities, or
skill content.
*/
export function didRecordSkillReadTelemetry(options: {
    skill: string;
    outcome: "read" | "error";
    role: string | null;
    workspace: string | null;
    sessionId: string | null;
}): boolean {
    const name = safeTrim(options.skill);
    if (!name || !SAFE_SKILL_NAME_PATTERN.test(name)) return false;

    ensureOtelInitialized();
    const event = options.outcome === "error" ? "error" : "used";
    const attributes: Record<string, string> = {
        "autodev.skill.event": event,
        "autodev.skill.name": name,
        "autodev.skill.source": SKILL_READ_SOURCE
    };
    const role = safeAutoDevelopmentAgentRole(options.role);
    if (role) attributes[ATTR_AUTODEV_AGENT_ROLE] = role;
    const workspace = safeAutoDevelopmentWorkspaceKey(options.workspace);
    if (workspace) attributes[ATTR_AUTODEV_WORKSPACE] = workspace;
    // Span-only: the session a read belongs to is what lets a session's page
    // list the skills it read. Never a metric dimension.
    const sessionId = safeAutoDevelopmentSessionId(options.sessionId);
    if (sessionId) attributes[ATTR_AUTODEV_SESSION_ID] = sessionId;

    try {
        const span = state.tracer.startSpan("autodev.skill", {
            kind: SpanKind.INTERNAL,
            attributes
        });
        span.setStatus({ code: event === "error" ? SpanStatusCode.ERROR : SpanStatusCode.OK });
        span.end();

        routerInstruments.current?.skillEvents.add(1, {
            "autodev.skill.event": event,
            ...(role && METRIC_AGENT_ROLES.has(role) && { [ATTR_AUTODEV_AGENT_ROLE]: role }),
            ...(workspace && { [ATTR_AUTODEV_WORKSPACE]: workspace })
        });
        return true;
    } catch {
        logTelemetryError("skill_observation_failed");
        return false;
    }
}

/**
The agent's own id for a compaction.

The id is opaque and agent-owned, so it is published only when it is short and
matches a conservative shape. A compaction whose id does not match is still
counted; it simply carries no id.
*/
const SAFE_COMPACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u;

/**
One context compaction, as the agent reported it.
*/
export interface ContextCompactionSpanOptions {
    /**
  The provider whose agent ran the compaction.
  */
    readonly provider: string | null;
    /**
  The model the session was pinned to when the compaction ran.
  */
    readonly requestedModel: string | null;
    readonly role: string | null;
    readonly workspace: { readonly key: string } | null;
    readonly sessionId: string | null;
    /**
  The agent's own id for the compaction.
  */
    readonly compactionId: string | null;
    /**
  How the compaction ended: "completed", "failed" or "cancelled".
  */
    readonly status: string;
    /**
  When the Runtime first saw the compaction, in epoch milliseconds.
  */
    readonly startedAtMs: number | null;
    /**
  When the agent reported the compaction's terminal status, in epoch
  milliseconds.
  */
    readonly endedAtMs: number | null;
    /**
  The size of the summary the agent reported, in characters.
  */
    readonly summaryChars: number | null;
    /**
  The attempt the compaction happened under, when the turn is still open.
  */
    readonly parent?: Span | null | undefined;
}

/**
Build the metric dimensions for a completed compaction from source-confirmed,
bounded workspace, role, requested-model and provider values. Session and
compaction identities remain span-only.
*/
function contextCompactionMetricAttributes(options: ContextCompactionSpanOptions): Record<string, string> {
    const attributes: Record<string, string> = {};
    const workspace = safeAutoDevelopmentWorkspaceKey(options.workspace?.key);
    if (workspace) attributes[ATTR_AUTODEV_WORKSPACE] = workspace;
    const role = metricRole(options.role);
    if (role) attributes[ATTR_AUTODEV_AGENT_ROLE] = role;
    const requestedModel = safeModelName(options.requestedModel);
    if (requestedModel) attributes["autodev.requested_model"] = requestedModel;
    const provider = safeProviderName(options.provider);
    if (provider) attributes["autodev.compaction.provider"] = provider;
    return attributes;
}

/**
Publish one context compaction the agent reported.

A compaction is not a request the Runtime routed: the agent owns the context
it compacts and reports the compaction through its session. It therefore gets
a span of its own, and never a logical-request span: a compaction counted as
a routed request would inflate the request total it happened inside of.

The completed-compaction counter increments only after the agent reports a
completed compaction. The summary is published as its size and never as its
content: a compaction's summary is the agent's own context. The failure text
the agent may report stays out too; its status is the fact that matters.
*/
function contextCompactionSpanAttributes(options: ContextCompactionSpanOptions, status: string): Record<string, string | number | boolean> {
    const attributes: Record<string, string | number | boolean> = {
        "autodev.compaction.status": status,
        ...contextCompactionMetricAttributes(options)
    };
    const sessionId = safeAutoDevelopmentSessionId(options.sessionId);
    if (sessionId) attributes[ATTR_AUTODEV_SESSION_ID] = sessionId;
    const compactionId = typeof options.compactionId === "string" ? options.compactionId.trim() : "";
    if (SAFE_COMPACTION_ID_PATTERN.test(compactionId)) attributes["autodev.compaction.id"] = compactionId;
    if (typeof options.summaryChars === "number" && Number.isFinite(options.summaryChars)) {
        attributes["autodev.compaction.summary_chars"] = options.summaryChars;
    }
    const durationMs =
        typeof options.startedAtMs === "number" && typeof options.endedAtMs === "number" ? options.endedAtMs - options.startedAtMs : null;
    if (durationMs !== null && Number.isFinite(durationMs) && durationMs >= 0) {
        attributes["autodev.compaction.duration_ms"] = durationMs;
    }
    return attributes;
}

function recordCompletedContextCompactionMetric(options: ContextCompactionSpanOptions): void {
    try {
        routerInstruments.current?.contextCompactions.add(1, contextCompactionMetricAttributes(options));
    } catch {
        logTelemetryError("context_compaction_metric_recording_failed");
    }
}

function recordContextCompactionSpan(options: ContextCompactionSpanOptions, status: string): void {
    const startedAtMs = options.startedAtMs;
    const endedAtMs = options.endedAtMs;
    const span = state.tracer.startSpan(
        "autodev.context_compaction",
        {
            kind: SpanKind.INTERNAL,
            attributes: contextCompactionSpanAttributes(options, status),
            ...(typeof startedAtMs === "number" && { startTime: startedAtMs })
        },
        options.parent ? trace.setSpan(context.active(), options.parent) : context.active()
    );
    span.setStatus(status === "completed" ? { code: SpanStatusCode.OK } : { code: SpanStatusCode.ERROR, message: status });
    span.end(typeof endedAtMs === "number" ? endedAtMs : undefined);
}

export function recordContextCompaction(options: ContextCompactionSpanOptions): void {
    try {
        ensureOtelInitialized();
        const status = safeTrim(options.status) ?? "completed";
        if (status === "completed") recordCompletedContextCompactionMetric(options);
        recordContextCompactionSpan(options, status);
    } catch {
        logTelemetryError("context_compaction_observation_failed");
    }
}

export interface AttemptSpanOptions {
    provider: string | null;
    model: string | null;
    /**
  AutoDev logical model selector, which may differ from the provider target.
  */
    requestedModel?: string | null;
    /**
  The reasoning effort the attempt asks for, or null when it names none.
  */
    reasoningEffort?: string | null;
    selection: string;
    attemptNumber: number;
    role?: string | null;
    workspace?: { key: string; cwd?: string | null } | null;
    /**
  The source-confirmed session this attempt serves.
  */
    sessionId?: string | null | undefined;
    /**
  Source-confirmed Codex thread served by this physical attempt.
  */
    threadId?: string | null | undefined;
    /**
  The observed client surface that originated this attempt, or null.
  */
    clientSurface?: ClientSurface | null | undefined;
    /**
  The logical request this attempt serves. Without one the span is
  parented to whatever span is active in the OTel context.
  */
    parent?: Span | null | undefined;
}

/**
Start a child GenAI client-operation span for one physical provider/model
attempt, under its logical AutoDev routed request: the explicit `parent`,
or else the span active in the OTel context.
*/
export function startAttemptSpan(options: AttemptSpanOptions): Span {
    ensureOtelInitialized();
    const attributes: Record<string, string | number | boolean> = {
        [ATTR_GEN_AI_OPERATION_NAME]: "chat",
        "autodev.router.selection": safeTrim(options.selection) ?? "primary",
        "autodev.router.attempt_number": options.attemptNumber
    };
    addAutoDevelopmentSpanContext(attributes, options);
    const provider = safeProviderName(options.provider);
    if (provider) attributes[ATTR_GEN_AI_PROVIDER_NAME] = provider;
    const model = safeModelName(options.model);
    if (model) attributes[ATTR_GEN_AI_REQUEST_MODEL] = model;
    const requestedModel = safeModelName(options.requestedModel);
    if (requestedModel) attributes["autodev.requested_model"] = requestedModel;
    const reasoningEffort = safeTrim(options.reasoningEffort);
    if (reasoningEffort) attributes["autodev.requested_reasoning_effort"] = reasoningEffort;
    const threadId = safeTrim(options.threadId);
    if (threadId) attributes["gen_ai.conversation.id"] = threadId;
    const span = state.tracer.startSpan(
        "gen_ai.client_operation",
        { kind: SpanKind.CLIENT, attributes },
        options.parent ? trace.setSpan(context.active(), options.parent) : context.active()
    );
    attemptMetricContexts.set(span, {
        attributes: {
            ...metricAttributes({
                provider: options.provider,
                model: options.model,
                ...(options.workspace && { workspace: options.workspace }),
                ...(options.role && { role: options.role }),
                clientSurface: options.clientSurface ?? null
            }),
            [ATTR_GEN_AI_OPERATION_NAME]: "chat"
        },
        startedAt: performance.now()
    });
    return span;
}

/**
Provider-reported ACP tool activity, independent of gateway MCP spans.
*/
export interface ProviderToolActivityEvidence {
    readonly coverage: "reported" | "partial";
    readonly observedCalls: number;
    readonly completedCalls: number;
    readonly failedCalls: number;
    readonly cancelledCalls: number;
    readonly unknownOutcomes: number;
    readonly unmatchedCalls: number;
    /**
    How long at least one call was running, from when its notifications
    arrived. Null unless every call reported both a start and an outcome.
    */
    readonly runningMs: number | null;
    /**
    How long no call was running and the model had sent nothing yet: from the
    prompt, or from the last outcome, to its next text, reasoning or call.
    Null under the same conditions as `runningMs`.
    */
    readonly waitingMs: number | null;
}

/**
How long an attempt waited for the model's first text, reasoning or tool call.
*/
export function recordAttemptFirstOutput(span: Span, elapsedMs: number): void {
    span.setAttribute("autodev.attempt.first_output_ms", elapsedMs);
}

export function recordProviderToolActivity(span: Span, evidence: ProviderToolActivityEvidence): void {
    span.setAttributes({
        "autodev.acp.tool_activity.coverage": evidence.coverage,
        "autodev.acp.tool_activity.observed_calls": evidence.observedCalls,
        "autodev.acp.tool_activity.completed_calls": evidence.completedCalls,
        "autodev.acp.tool_activity.failed_calls": evidence.failedCalls,
        "autodev.acp.tool_activity.cancelled_calls": evidence.cancelledCalls,
        "autodev.acp.tool_activity.unknown_outcomes": evidence.unknownOutcomes,
        "autodev.acp.tool_activity.unmatched_calls": evidence.unmatchedCalls,
        ...(evidence.runningMs !== null && { "autodev.acp.tool_activity.running_ms": evidence.runningMs }),
        ...(evidence.waitingMs !== null && { "autodev.acp.tool_activity.waiting_ms": evidence.waitingMs })
    });
}

export interface AttemptUsage {
    input?: number | null;
    output?: number | null;
    cacheRead?: number | null;
    cacheWrite?: number | null;
}

export interface EndAttemptSpanOptions {
    status: "ok" | "error";
    statusCode?: number | null;
    errorType?: string | null;
    errorMessage?: string | null;
    finishReason?: string | null;
    usage?: AttemptUsage | null;
    responseModel?: string | null;
    /**
  Where a bridge says the attempt's time went; absent when it does not.
  */
    phases?: ProviderPhaseTiming | null;
}

function finiteTokenCount(value: number | null | undefined): number | null {
    if (typeof value !== "number") return null;
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function attachAttemptSpanAttributes(span: Span, options: EndAttemptSpanOptions): void {
    if (typeof options.statusCode === "number" && Number.isFinite(options.statusCode)) {
        span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, options.statusCode);
    }
    const responseModel = safeModelName(options.responseModel);
    if (responseModel) span.setAttribute(ATTR_GEN_AI_RESPONSE_MODEL, responseModel);
    const finishReason = safeTrim(options.finishReason);
    if (finishReason) {
        span.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, [finishReason]);
    }
    if (options.usage) attachUsageAttributes(span, options.usage);
    if (options.phases) {
        span.setAttribute(ATTR_AUTODEV_PROVIDER_QUEUE_DURATION, options.phases.queuedMs / 1000);
        span.setAttribute(ATTR_AUTODEV_PROVIDER_SITE_DURATION, options.phases.onSiteMs / 1000);
    }
    if (options.status === "error") {
        const errorType = safeTrim(options.errorType);
        if (errorType) span.setAttribute(ATTR_GEN_AI_ERROR_TYPE, errorType);
        span.setStatus({
            code: SpanStatusCode.ERROR,
            message: safeTrim(options.errorMessage) ?? "transport/upstream failure"
        });
    } else {
        span.setStatus({ code: SpanStatusCode.OK });
    }
}

function attachUsageAttributes(span: Span, usage: AttemptUsage): void {
    const input = finiteTokenCount(usage.input);
    const output = finiteTokenCount(usage.output);
    const cacheRead = finiteTokenCount(usage.cacheRead);
    const cacheWrite = finiteTokenCount(usage.cacheWrite);
    if (input !== null) span.setAttribute(ATTR_GEN_AI_USAGE_INPUT_TOKENS, input);
    if (output !== null) span.setAttribute(ATTR_GEN_AI_USAGE_OUTPUT_TOKENS, output);
    // A cache read and a cache write are each a part of the prompt, so each
    // is published only while it is a subset of the prompt it belongs to.
    if (cacheRead !== null && input !== null && cacheRead <= input) {
        span.setAttribute(ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, cacheRead);
    }
    if (cacheWrite !== null && input !== null && cacheWrite <= input) {
        span.setAttribute(ATTR_GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS, cacheWrite);
    }
}

function recordAttemptMetrics(span: Span, options: EndAttemptSpanOptions): void {
    const metricContext = attemptMetricContexts.get(span);
    if (!metricContext || !routerInstruments.current) return;
    const attributes = { ...metricContext.attributes };
    const responseModel = safeModelName(options.responseModel);
    const errorType = safeTrim(options.errorType);
    if (responseModel) attributes[ATTR_GEN_AI_RESPONSE_MODEL] = responseModel;
    if (errorType) attributes[ATTR_GEN_AI_ERROR_TYPE] = errorType;
    routerInstruments.current.genAiOperationDuration.record(elapsedSeconds(metricContext.startedAt), attributes);
    recordTokenMetrics(attributes, options.usage);
    if (options.phases) {
        routerInstruments.current.providerPhaseDuration.record(options.phases.queuedMs / 1000, {
            ...attributes,
            [ATTR_AUTODEV_PROVIDER_PHASE]: "queued"
        });
        routerInstruments.current.providerPhaseDuration.record(options.phases.onSiteMs / 1000, {
            ...attributes,
            [ATTR_AUTODEV_PROVIDER_PHASE]: "on_site"
        });
    }
    attemptMetricContexts.delete(span);
}

export function endAttemptSpan(span: Span, options: EndAttemptSpanOptions): void {
    try {
        attachAttemptSpanAttributes(span, options);
        recordAttemptMetrics(span, options);
        span.end();
    } catch {
        logTelemetryError("attempt_span_finalization_failed");
    }
}

/**
Adapt a context with a given parent span as the active span, run the
callback, and restore the previous context. Used by proxy entry points
to make the logical AutoDev routed-request span the active context for
any attempt spans that follow.
*/
export function withLogicalSpan<T>(span: Span, callback: () => Promise<T>): Promise<T> {
    ensureOtelInitialized();
    const contextWithSpan: Context = trace.setSpan(context.active(), span);
    return context.with(contextWithSpan, callback);
}

export function withExtractedTraceContext<T>(carrier: Record<string, string | string[] | undefined>, callback: () => T): T {
    try {
        const remoteContext = propagation.extract(context.active(), carrier);
        return context.with(remoteContext, callback);
    } catch {
        // Trace propagation is observational and must not affect the routed task.
        return callback();
    }
}

export function routerTelemetryTracer(): Tracer {
    return ensureOtelInitialized();
}

const ROUTER_INGRESS_FAILURE_PHASES: ReadonlySet<RouterIngressEvent["phase"]> = new Set([
    "successor_readiness_failed",
    "generation_worker_exited",
    "generation_worker_unhealthy",
    "generation_restart_exhausted",
    "generation_drain_deadline_expired",
    "generation_interrupted",
    "backend_connection_failed"
]);

/**
One span per ingress generation transition (activation, readiness failure,
worker exit, restart, rollback, drain hold, drain expiry, retirement, client
disconnect).
Generation IDs are installer- or operator-chosen release names matching the
supervisor's 128-character pattern; request IDs are not attached, because a
transition is about the generation, not about one request's identity.
*/
export function recordRouterIngressEvent(event: RouterIngressEvent): void {
    const attributes: Record<string, string | number> = {
        "autodev.router.ingress.phase": event.phase,
        "autodev.router.generation.id": event.generationId
    };
    if ("inFlight" in event) attributes["autodev.router.generation.in_flight"] = event.inFlight;
    if ("activeExecutions" in event) attributes["autodev.router.generation.active_executions"] = event.activeExecutions;
    if ("sourceGenerationId" in event) attributes["autodev.router.generation.source_id"] = event.sourceGenerationId;
    if ("exitCode" in event && event.exitCode !== null) attributes["process.exit.code"] = event.exitCode;
    if ("signal" in event && event.signal !== null) attributes["autodev.router.worker.signal"] = event.signal;
    if ("quiescence" in event) attributes["autodev.router.generation.quiescence"] = event.quiescence;
    const isFailure = ROUTER_INGRESS_FAILURE_PHASES.has(event.phase) || ("quiescence" in event && event.quiescence === "unverified");
    try {
        const span = ensureOtelInitialized().startSpan("autodev.router.ingress", {
            kind: SpanKind.INTERNAL,
            attributes
        });
        span.setStatus(isFailure ? { code: SpanStatusCode.ERROR, message: event.phase } : { code: SpanStatusCode.OK });
        span.end();
    } catch {
        logTelemetryError("router_ingress_event_failed");
    }
}

export interface XacpxRecoveryTelemetryEvent {
    readonly phase: "blocked" | "recheck_scheduled" | "opencli_reconciled" | "auto_recovered";
    readonly scope?: "coordinator" | "delegate" | "worker" | "peer";
    readonly transport?: "acp" | "opencli";
    readonly state?: string;
    readonly attempts?: number;
}

/**
Emit a categorical telemetry span for XACPX delegation recovery transitions.
Never records prompts, workspace paths, or secrets.
*/
export function recordXacpxRecoveryEvent(event: XacpxRecoveryTelemetryEvent): void {
    const attributes: Record<string, string | number> = {
        "autodev.xacpx.recovery.phase": event.phase
    };
    if (event.scope) attributes["autodev.xacpx.recovery.scope"] = event.scope;
    if (event.transport) attributes["autodev.xacpx.recovery.transport"] = event.transport;
    if (event.state) attributes["autodev.xacpx.recovery.state"] = event.state;
    if (event.attempts !== undefined) attributes["autodev.xacpx.recovery.attempts"] = event.attempts;
    try {
        const span = ensureOtelInitialized().startSpan("autodev.xacpx.recovery", {
            kind: SpanKind.INTERNAL,
            attributes
        });
        span.setStatus(event.phase === "blocked" ? { code: SpanStatusCode.ERROR, message: event.state ?? "blocked" } : { code: SpanStatusCode.OK });
        span.end();
    } catch {
        logTelemetryError("xacpx_recovery_event_failed");
    }
}

function boundedXacpxStartupFailureClass(value: string | null | undefined): string {
    switch (value) {
        case "authentication":
        case "invalid_model":
        case "model_unavailable":
        case "quota_exhausted":
        case "session_limit":
        case "throttled":
        case "timeout":
        case "unavailable":
        case "upstream_error":
        case "request_error":
        case "cleanup_failed":
        case "cancelled": {
            return value;
        }
        default: {
            return "unknown";
        }
    }
}

export interface XacpxStartupAttemptEvent {
    readonly provider: string;
    readonly model: string;
    readonly sessionId?: string;
    readonly stage: "transport" | "initialize" | "auth_status" | "session_new" | "configuration";
    readonly failureClass?: string | null;
    readonly cleanup: "verified" | "failed" | "unverified";
    readonly fallback: "eligible" | "not_eligible";
    /**
  Which allocated setting the adapter would not apply, for a configuration-stage rejection.
  */
    readonly configurationReason?: AcpConfigRejection;
}

/**
Why an ACP adapter's session configuration refused the allocation: the
setting it does not offer, did not confirm, or changed, or a model whose usage
limit the check met.
*/
export type AcpConfigRejection =
    | "model_not_offered"
    | "effort_not_offered"
    | "model_not_confirmed"
    | "effort_not_confirmed"
    | "model_changed"
    | "model_usage_limited"
    | "model_request_rejected"
    | "effort_request_rejected";

/**
Record a failed ACP startup with the executor's observed settlement state.
An unclassified transport failure cannot establish cleanup. Only
validated provider/model names, session trace identity and bounded categories
reach the span; provider messages, paths and prompts are omitted. Fallback
eligibility is local pre-work evidence, not a Router allocation decision.
*/
export function recordXacpxStartupAttempt(event: XacpxStartupAttemptEvent): void {
    const provider = safeProviderName(event.provider);
    const model = safeModelName(event.model);
    const attributes: Record<string, string> = {
        "autodev.xacpx.startup.stage": event.stage,
        "autodev.xacpx.startup.failure_class": boundedXacpxStartupFailureClass(event.failureClass),
        "autodev.xacpx.startup.cleanup": event.cleanup,
        "autodev.xacpx.startup.fallback": event.fallback,
        ...(event.configurationReason && { "autodev.xacpx.startup.configuration_reason": event.configurationReason })
    };
    if (provider) attributes[ATTR_GEN_AI_PROVIDER_NAME] = provider;
    if (model) attributes[ATTR_GEN_AI_REQUEST_MODEL] = model;
    const sessionId = safeAutoDevelopmentSessionId(event.sessionId);
    if (sessionId) attributes[ATTR_AUTODEV_SESSION_ID] = sessionId;
    try {
        const span = ensureOtelInitialized().startSpan("autodev.xacpx.startup_attempt", { kind: SpanKind.INTERNAL, attributes });
        span.setStatus({
            code: SpanStatusCode.ERROR,
            message: boundedXacpxStartupFailureClass(event.failureClass)
        });
        span.end();
    } catch {
        logTelemetryError("xacpx_startup_attempt_failed");
    }
}
