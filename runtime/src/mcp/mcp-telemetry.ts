/**
Source-owned OpenTelemetry instrumentation for the AutoDev MCP producers.

Two producers share this module, and each one owns a different operation:

- The shared MCP gateway (`service.name=autodev-chatgpt-mcp`) owns the
  `tools/call` operation. A role's MCP client sends a JSON-RPC
  `tools/call` request, the gateway routes it to the owning backend, and
  the backend's tool output comes back. Every `tools/call` therefore
  produces exactly one observation at this producer; no other layer sees
  the operation.
- The Commands MCP (`service.name=autodev-commands-mcp`) owns approved
  command execution and the refusals, schedules and cleanups around it.
  Those spans are execution spans, not a second `tools/call` observation.

A producer is declared by its owner before the first observation: the
gateway through `configureExternalMcpTelemetry`, the Commands MCP through
`configureCommandExecutionTelemetry`. A process that declares neither
exports nothing at all. That is deliberate: a producer identity that
names an operation nobody performs is worse than an absent observation,
because a consumer that filters on it reads the silence as "this never
happened" when the truth is "nobody was watching".

The instrumentation uses the official OpenTelemetry JS SDK and OTLP HTTP
exporter.
It never hand-builds OTLP, never duplicates telemetry from the router,
never reads from or writes to the router's telemetry module, and never
alters `/status` aggregation. The exporter's endpoint and headers
come from the shared OTLP configuration owner
(@simulatorlife/autodev-runtime/telemetry/otlp-config), so this producer
and the router resolve the operator's endpoint the same way. Spans are only
exported when a real `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`)
is configured; without an endpoint the OTel API's no-op tracer remains
in place and the call path is unchanged.

Resource identity: the producer's own `service.name` and `service.version`
are layered on top of the env-detected resource (`OTEL_RESOURCE_ATTRIBUTES`,
`OTEL_SERVICE_NAME`) so the producer is identifiable regardless of the
operator-set `OTEL_SERVICE_NAME`. Validated AutoDev context is only
attached after `safeAutoDevelopmentWorkspaceKey` / `safeAutoDevelopmentAgentRole`
accept the value, so the same privacy contract holds for inherited
attributes.

Per-call correlation: a shared gateway serves many roles, workspaces and
sessions from one process, so its resource cannot name them. The caller
that verified a call's admission passes its role, workspace key and
AutoDev session; managed ACP calls also carry the Router-selected provider
and model in a separately signed context bound to the exact grant. These
become span attributes, never metric dimensions, and only after the same
bounded validation used by the owning telemetry producers. A value that is
absent or fails validation is left off the span -- Not observed -- rather
than replaced by a placeholder.

Privacy contract (mirrors docs/autodev-console-target-state.md):
- Tool names are bounded and appear only on this MCP operation span;
  arguments, results, prompts, request IDs, conversation IDs, raw
  workspace paths and JSON-RPC ids are never attached. Session identity
  is a validated, caller-verified AutoDev session ID; provider/model identity
  is included only when a managed Runtime signed it for the session grant.
- Errors use categorical `error.type` values only; raw messages,
  bridge URLs, HTTP status, and tool content are not exported.
- If tracer setup or export fails, the MCP callback still runs exactly
  once and its result remains authoritative.

Semantic conventions: the MCP producers handle the MCP server-side
operation, so the span kind is SERVER. MCP/GenAI attribute strings are pinned to
open-telemetry/semantic-conventions-genai at
MCP_SEMCONV_GENAI_REVISION. That mapping is Development-only and has no
tagged release; tests lock the revision and attributes so a convention
update is explicit. The older npm package's MCP/GenAI names are deprecated
redirects, so this producer does not treat them as its source of truth.
Span names follow `tools/call <gen_ai.tool.name>`; the tool name is never a
metric dimension. `params._meta` W3C trace context is extracted when present;
no session or request identifiers are recorded.
*/

import {
    context,
    type Counter,
    type Histogram,
    type Meter,
    metrics,
    propagation,
    type Span,
    SpanKind,
    SpanStatusCode,
    trace,
    type Tracer,
    type UpDownCounter
} from "@opentelemetry/api";
import { AggregationTemporalityPreference, OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import {
    detectResources,
    type Resource,
    resourceAttributesEnvDetector,
    resourceFromAttributes,
    serviceNameEnvDetector
} from "@opentelemetry/resources";
import { MeterProvider, type MetricReader, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan, SpanExporter, TracerProvider } from "@opentelemetry/sdk-trace";
// Stable attributes come from the versioned package. MCP/GenAI names below
// are sourced from the pinned Development model, not the package's deprecated
// redirect entries, and are guarded by the semantic-convention pin test.
import { ATTR_ERROR_TYPE, ATTR_NETWORK_TRANSPORT, ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import { safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import { safeAutoDevelopmentAgentRole } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import {
    readOtlpHeaders,
    readOtlpMetricEndpoint,
    readOtlpTraceEndpoint,
    resolveOtlpSignalEndpoint
} from "@simulatorlife/autodev-runtime/telemetry/otlp-config";
import { safeAutoDevelopmentWorkspaceKey } from "@simulatorlife/autodev-runtime/telemetry/resource-context";
import { buildOtlpSpanProcessors, registerTracerProvider } from "@simulatorlife/autodev-runtime/telemetry/tracer-provider";

import type { ObservedWorkspaceBinding } from "../shared/native-session-observation.ts";
import type { CommandSchedulingEvent } from "./command-scheduler.ts";
import type { CommandDefinition, CommandResult } from "./commands-catalogue.ts";

const ATTR_AUTODEV_WORKSPACE = "autodev.workspace" as const;
const ATTR_AUTODEV_AGENT_ROLE = "autodev.agent.role" as const;
const ATTR_AUTODEV_SESSION_ID = "autodev.session.id" as const;
const ATTR_AUTODEV_GOAL_ID = "autodev.goal.id" as const;
const ATTR_GOAL_CONTINUATION_INVOCATION_OUTCOME = "autodev.goal.continuation.invocation_outcome" as const;
const GOAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ATTR_AUTODEV_MCP_SERVER = "autodev.mcp.server" as const;
const ATTR_MCP_METHOD_NAME = "mcp.method.name" as const;
const ATTR_GEN_AI_TOOL_NAME = "gen_ai.tool.name" as const;
const ATTR_GEN_AI_OPERATION_NAME = "gen_ai.operation.name" as const;
const ATTR_GEN_AI_PROVIDER_NAME = "gen_ai.provider.name" as const;
const ATTR_GEN_AI_REQUEST_MODEL = "gen_ai.request.model" as const;

export const MCP_SEMCONV_GENAI_REVISION = "bcc7f9c2856fa7f4feb753f54d4ebba9455cc3dc" as const;

const MCP_METHOD_NAME_VALUE_TOOLS_CALL = "tools/call" as const;
const MCP_OPERATION_NAME_EXECUTE_TOOL = "execute_tool" as const;

/**
The identity one MCP producer exports under.

`serviceName` is what a telemetry consumer filters on; `scopeName` is the
instrumentation scope the SDK registers. Both are declared by the owner of
the operation, because the producer is the only thing that knows which
operation it is.
*/
interface McpTelemetryProducer {
    readonly serviceName: string;
    readonly scopeName: string;
}

/**
The shared MCP gateway: the owner of the `tools/call` observation.
*/
const GATEWAY_PRODUCER: McpTelemetryProducer = {
    serviceName: "autodev-chatgpt-mcp",
    scopeName: "autodev.chatgpt-mcp"
};

/**
The Commands MCP: the owner of the approved command execution observation.
*/
const COMMANDS_PRODUCER: McpTelemetryProducer = {
    serviceName: "autodev-commands-mcp",
    scopeName: "autodev.commands-mcp"
};

const INSTRUMENTATION_VERSION = "1.0.0";
/**
The scope a process carries before it declares a producer. It names no
operation: a process that never declares one exports nothing.
*/
const UNCONFIGURED_SCOPE_NAME = "autodev.mcp";
const externalTelemetryState: { value: { server: string; endpoint: string; headers: Record<string, string> } | undefined } = { value: undefined };

/**
Declare the shared MCP gateway as the producer of the `tools/call`
observation, and the endpoint its spans are exported to.

`server` is the server name the gateway falls back to when a call carried
no verified server attribution; the gateway names the real server per call.
*/
export function configureExternalMcpTelemetry(server: string, endpoint: string, headers: Record<string, string>): void {
    if (commandExecutionContextState.value || state.initialized) {
        throw new Error("MCP telemetry already initialized or configured");
    }
    externalTelemetryState.value = { server, endpoint, headers };
}
const ATTR_VALUE_MAX_LENGTH = 64;
const commandExecutionContextState: { value: { role: string; workspace: string | null } | undefined } = { value: undefined };

/**
The Commands stdio backend owns execution spans, not another tools/call
observation. Configure its resource before the first command is executed.
The role and workspace come from trusted backend admission.
*/
export function configureCommandExecutionTelemetry(role: string, workspace: string | null): void {
    if (commandExecutionContextState.value || externalTelemetryState.value || state.initialized) {
        throw new Error("MCP telemetry already configured");
    }
    commandExecutionContextState.value = { role, workspace };
}

interface McpMetricInstruments {
    readonly mcpToolCalls: Counter;
    readonly mcpToolCallDuration: Histogram;
    readonly commandExecutions: Counter;
    readonly commandDuration: Histogram;
    readonly commandActive: UpDownCounter;
    readonly commandDenials: Counter;
    readonly commandCleanups: Counter;
    readonly commandScheduling: Counter;
    readonly commandSchedulingWait: Histogram;
    readonly commandInputObservations: Counter;
    readonly commandInputObservationDuration: Histogram;
    readonly goalBrowserDecisions: Counter;
    readonly goalBrowserDeliveryLatency: Histogram;
}

export type CommandDenialReason = "authorization_revoked" | "invalid_arguments" | "workspace_busy" | "task_store_rejected";

export type CommandCleanupOutcome = "verified" | "uncertain";

interface McpTelemetryState {
    tracer: Tracer;
    provider: TracerProvider | null;
    meterProvider: MeterProvider | null;
    instruments: McpMetricInstruments | null;
    initialized: boolean;
    otlpExporterInstalled: boolean;
    otlpMetricExporterInstalled: boolean;
    testExporter: SpanExporter | null;
    testMetricReader: MetricReader | null;
}

const state: McpTelemetryState = {
    tracer: trace.getTracer(UNCONFIGURED_SCOPE_NAME, INSTRUMENTATION_VERSION),
    provider: null,
    meterProvider: null,
    instruments: null,
    initialized: false,
    otlpExporterInstalled: false,
    otlpMetricExporterInstalled: false,
    testExporter: null,
    testMetricReader: null
};

function createMcpMetricInstruments(meter: Meter): McpMetricInstruments {
    return {
        mcpToolCalls: meter.createCounter("autodev.mcp.tool_calls", {
            description: "MCP tools/call invocations observed by AutoDev.",
            unit: "{call}"
        }),
        mcpToolCallDuration: meter.createHistogram("autodev.mcp.tool_call.duration", {
            description: "Duration of MCP tools/call invocations observed by AutoDev.",
            unit: "ms"
        }),
        commandExecutions: meter.createCounter("autodev.command.executions", {
            description: "Approved Commands MCP executions by command id, class, and outcome.",
            unit: "{execution}"
        }),
        commandDuration: meter.createHistogram("autodev.command.duration", {
            description: "Duration of approved Commands MCP executions.",
            unit: "ms"
        }),
        commandActive: meter.createUpDownCounter("autodev.command.active", {
            description: "Currently active approved Commands MCP executions.",
            unit: "{command}"
        }),
        commandDenials: meter.createCounter("autodev.command.denials", {
            description: "Commands MCP invocations refused before execution.",
            unit: "{denial}"
        }),
        commandScheduling: meter.createCounter("autodev.command.scheduling", {
            description: "Command subscriber scheduling lifecycle events.",
            unit: "{event}"
        }),
        commandSchedulingWait: meter.createHistogram("autodev.command.scheduling.wait", {
            description: "Time from submission to execution or joining.",
            unit: "ms"
        }),
        commandCleanups: meter.createCounter("autodev.command.cleanups", {
            description: "Descendant process cleanup verification outcomes for Commands MCP.",
            unit: "{cleanup}"
        }),
        commandInputObservations: meter.createCounter("autodev.command.input_observations", {
            description: "Input-freshness observation outcomes for Commands MCP.",
            unit: "{observation}"
        }),
        commandInputObservationDuration: meter.createHistogram("autodev.command.input_observation.duration", {
            description: "Elapsed time of Commands MCP input-freshness observation passes.",
            unit: "ms"
        }),
        goalBrowserDecisions: meter.createCounter("autodev.goal.browser_continuation.decisions", {
            description: "Browser goal coordinator decisions per enrolled-tab observation, by decision and observed turn lifecycle.",
            unit: "{decision}"
        }),
        goalBrowserDeliveryLatency: meter.createHistogram("autodev.goal.browser_continuation.delivery_latency", {
            description: "Time from continuation claim to an observed accepted prompt in the enrolled tab.",
            unit: "ms"
        })
    };
}

function createOtlpMetricReader(): MetricReader | null {
    const endpoint = externalTelemetryState.value?.endpoint
        ? resolveOtlpSignalEndpoint(externalTelemetryState.value.endpoint, "metrics")
        : readOtlpMetricEndpoint();
    if (!endpoint) return null;
    try {
        return new PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter({
                url: endpoint,
                headers: externalTelemetryState.value?.headers ?? readOtlpHeaders("metrics"),
                temporalityPreference: AggregationTemporalityPreference.CUMULATIVE
            }),
            exportIntervalMillis: 60_000,
            exportTimeoutMillis: 10_000,
            cardinalityLimits: { default: 500 }
        });
    } catch {
        logTelemetryError("otlp_metric_exporter_configuration_failed");
        return null;
    }
}

/**
The producer this process exports under, or null when the process declared
none.

A process that declared no producer exports nothing: the caller owns the
operation, and only the caller knows which one it is.
*/
function declaredProducer(): McpTelemetryProducer | null {
    if (commandExecutionContextState.value) return COMMANDS_PRODUCER;
    if (externalTelemetryState.value) return GATEWAY_PRODUCER;
    return null;
}

/**
Build the resource the producer attaches to its spans: an explicit producer
`service.name` and `service.version`, merged with the env-detected
attributes (`OTEL_RESOURCE_ATTRIBUTES`, `OTEL_SERVICE_NAME`). AutoDev
context is validated through `safeAutoDevelopmentWorkspaceKey` /
`safeAutoDevelopmentAgentRole` before it can become telemetry; missing or
unsafe values are dropped.

The function is intentionally synchronous against the env detectors
(`resourceAttributesEnvDetector` and `serviceNameEnvDetector`); no other
async detector is enabled. This keeps `ensureOtelInitialized` synchronous
and guarantees the SDK registration happens before any tool call.
*/
function buildResource(producer: McpTelemetryProducer): Resource {
    // Start with the env-detected attributes so an inherited
    // OTEL_RESOURCE_ATTRIBUTES and OTEL_SERVICE_NAME reach the producer's
    // spans. Non-AutoDev attributes pass through verbatim; AutoDev
    // context is validated below.
    const environmentResource = detectResources({ detectors: [resourceAttributesEnvDetector, serviceNameEnvDetector] });
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries(environmentResource.attributes)) {
        if (typeof value === "string" && value.length > 0) merged[key] = value;
    }
    // The producer's own identity always wins, so a misconfigured
    // OTEL_SERVICE_NAME=autodev-router cannot mislabel these spans.
    merged[ATTR_SERVICE_NAME] = producer.serviceName;
    merged[ATTR_SERVICE_VERSION] = INSTRUMENTATION_VERSION;
    const workspace = safeAutoDevelopmentWorkspaceKey(
        commandExecutionContextState.value ? commandExecutionContextState.value.workspace : merged[ATTR_AUTODEV_WORKSPACE]
    );
    if (workspace) merged[ATTR_AUTODEV_WORKSPACE] = workspace;
    else delete merged[ATTR_AUTODEV_WORKSPACE];
    const role = safeAutoDevelopmentAgentRole(
        commandExecutionContextState.value ? commandExecutionContextState.value.role : merged[ATTR_AUTODEV_AGENT_ROLE]
    );
    if (role) merged[ATTR_AUTODEV_AGENT_ROLE] = role;
    else delete merged[ATTR_AUTODEV_AGENT_ROLE];
    return resourceFromAttributes(merged);
}

function safeTrim(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > ATTR_VALUE_MAX_LENGTH) {
        return null;
    }
    return trimmed;
}

function logTelemetryError(message: string): void {
    try {
        const producer = declaredProducer();
        process.stderr.write(`[${producer ? producer.scopeName : "autodev.mcp"}-telemetry] ${message}\n`);
    } catch {
        /*
    ignore
    */
    }
}

/**
Initialize the official OpenTelemetry SDK synchronously and exactly
once. With no declared producer, no configured endpoint and no test
exporter, the API's no-op tracer remains in place. Exporter initialization
is non-blocking with respect to MCP traffic; BatchSpanProcessor sends spans
asynchronously.
*/
export function ensureOtelInitialized(): Tracer {
    if (state.initialized) return state.tracer;
    state.initialized = true;
    const producer = declaredProducer();
    if (producer === null) {
        // The process declared no producer, so it owns no operation to
        // observe. Nothing is exported: an observation nobody can attribute
        // to a real operation is not evidence of anything.
        return state.tracer;
    }
    const scopeName = producer.scopeName;
    const resource = buildResource(producer);
    try {
        const built = buildOtlpSpanProcessors({
            endpoint: externalTelemetryState.value?.endpoint ?? readOtlpTraceEndpoint(),
            headers: externalTelemetryState.value?.headers ?? readOtlpHeaders("traces"),
            testExporter: state.testExporter,
            onExporterError: () => logTelemetryError("otlp_exporter_configuration_failed")
        });
        state.otlpExporterInstalled = built.hasOtlpExporter;
        const spanProcessors = built.processors;
        if (spanProcessors.length > 0) {
            const provider = registerTracerProvider({
                resource,
                spanProcessors
            });
            state.provider = provider;
            state.tracer = trace.getTracer(scopeName, INSTRUMENTATION_VERSION);
        }
    } catch {
        state.provider = null;
        state.otlpExporterInstalled = false;
        logTelemetryError("tracer_provider_initialization_failed");
    }
    try {
        // A test reader replaces the OTLP reader, as the test span exporter does.
        const otlpMetricReader = state.testMetricReader === null ? createOtlpMetricReader() : null;
        state.otlpMetricExporterInstalled = otlpMetricReader !== null;
        const reader = state.testMetricReader ?? otlpMetricReader;
        const readers = reader === null ? [] : [reader];
        if (readers.length > 0) {
            const meterProvider = new MeterProvider({ resource, readers });
            state.meterProvider = meterProvider;
            metrics.setGlobalMeterProvider(meterProvider);
            state.instruments = createMcpMetricInstruments(meterProvider.getMeter(scopeName, INSTRUMENTATION_VERSION));
        }
    } catch {
        state.meterProvider = null;
        state.otlpMetricExporterInstalled = false;
        state.instruments = null;
        logTelemetryError("meter_provider_initialization_failed");
    }
    return state.tracer;
}

/**
Whether the official OTLP HTTP exporter is installed. Exposed for diagnostics.
*/
export function isOtlpExporterInstalled(): boolean {
    return state.otlpExporterInstalled;
}

/**
Install a test metric reader before the first telemetry event. Production
never calls this.
*/
export function setTestMetricReader(reader: MetricReader | null): void {
    if (state.initialized && state.testMetricReader !== reader) {
        throw new Error("The MCP telemetry test metric reader must be set before initialization.");
    }
    state.testMetricReader = reader;
}

/**
Install a test exporter before the first telemetry event. Production
never calls this; the test suite uses one in-memory exporter and resets
its contents between cases rather than replacing the global SDK.
*/
export function setTestExporter(exporter: SpanExporter | null): void {
    if (state.initialized && state.testExporter !== exporter) {
        throw new Error("The MCP telemetry test exporter must be set before the first span.");
    }
    state.testExporter = exporter;
}

export function getFinishedSpans(): ReadableSpan[] {
    const exporter = state.testExporter as (SpanExporter & { getFinishedSpans?: () => ReadableSpan[] }) | null;
    try {
        return typeof exporter?.getFinishedSpans === "function" ? [...exporter.getFinishedSpans()] : [];
    } catch {
        return [];
    }
}

export function resetTelemetryForTest(): void {
    const exporter = state.testExporter as (SpanExporter & { reset?: () => void }) | null;
    try {
        exporter?.reset?.();
    } catch {
        /*
    ignore test exporter cleanup failures
    */
    }
}

/**
Flush queued spans and shut down the provider before the MCP process exits.
*/
/**
Deliver every span recorded so far without ending the process's telemetry.
A component that closes while its process lives on -- a backend pool --
flushes; only the process's own exit shuts the provider down.
*/
export async function flushTelemetry(): Promise<void> {
    try {
        await state.provider?.forceFlush();
    } catch {
        logTelemetryError("tracer_provider_flush_failed");
    }
    try {
        await state.meterProvider?.forceFlush();
    } catch {
        logTelemetryError("meter_provider_flush_failed");
    }
}

export async function shutdownTelemetry(): Promise<void> {
    const provider = state.provider;
    state.provider = null;
    if (provider) {
        try {
            await provider.shutdown();
        } catch {
            logTelemetryError("tracer_provider_shutdown_failed");
        }
    }
    const meterProvider = state.meterProvider;
    state.meterProvider = null;
    state.instruments = null;
    if (meterProvider) {
        try {
            await meterProvider.shutdown();
        } catch {
            logTelemetryError("meter_provider_shutdown_failed");
        }
    }
}

/**
Reset the global provider for isolated tests. The production process
calls `shutdownTelemetry` once, on stdio close.

Calling `trace.disable()`, `metrics.disable()`, `context.disable()`, and
`propagation.disable()` is required because the OTel API guards global
registration against duplicates: without unregistering the globals that
provider registration installs, a follow-up `ensureOtelInitialized()`
silently no-ops and leaves the previous context manager, propagator, or
provider in place.
*/
export async function shutdownTelemetryForTest(): Promise<void> {
    const provider = state.provider;
    const meterProvider = state.meterProvider;
    state.provider = null;
    state.meterProvider = null;
    state.instruments = null;
    state.tracer = trace.getTracer(UNCONFIGURED_SCOPE_NAME, INSTRUMENTATION_VERSION);
    state.otlpExporterInstalled = false;
    state.otlpMetricExporterInstalled = false;
    state.initialized = false;
    state.testMetricReader = null;
    externalTelemetryState.value = undefined;
    commandExecutionContextState.value = undefined;
    for (const disable of [() => trace.disable(), () => metrics.disable(), () => context.disable(), () => propagation.disable()]) {
        try {
            disable();
        } catch {
            /*
      ignore disable failures
      */
        }
    }
    try {
        if (provider) await provider.shutdown();
    } catch {
        /*
    ignore shutdown failures
    */
    }
    try {
        if (meterProvider) await meterProvider.shutdown();
    } catch {
        /*
    ignore shutdown failures
    */
    }
    const exporter = state.testExporter as (SpanExporter & { shutdown?: () => Promise<void> }) | null;
    try {
        if (exporter) await exporter.shutdown();
    } catch {
        /*
    ignore
    */
    }
}

/**
The admission facts a gateway verified for one `tools/call`. Every field is
optional and untrusted until validated here; the caller must take them from
the verified grant or admission, never from MCP arguments or headers.
*/
export interface McpToolCallCorrelation {
    /**
    Private verified hosted binding for session observation, never an OTel attribute.
    */
    readonly workspaceBinding?: ObservedWorkspaceBinding;
    /**
  The canonical backend server name the call was routed to.
  */
    readonly server?: string | null;
    /**
  Backend tool name from the admitted MCP tool catalogue, for span-only joins.
  */
    readonly toolName?: string | null;
    /**
  The AutoDev role the call was admitted under.
  */
    readonly role?: string | null;
    /**
  The AutoDev workspace key (`owner/repo` or a bounded label), never a path.
  */
    readonly workspace?: string | null;
    /**
  The AutoDev session ID the router also attributes, for trace joins.
  */
    readonly sessionId?: string | null;
    /**
    Provider and model selected by the Runtime and verified against its session grant.
    */
    readonly provider?: string | null;
    readonly model?: string | null;
    /**
    Verified goal incarnation at admission; trace context only.
    */
    readonly goalId?: string | null;
    /**
    Whether an associated goal call reads diagnostics or operates on goal state.
    Trace context only; attached only alongside a verified goal incarnation.
    */
    readonly goalCallKind?: "diagnostic" | "operation" | null;
}

const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;

function safeMcpToolName(value: unknown): string | null {
    const toolName = safeTrim(value);
    return toolName && MCP_TOOL_NAME_PATTERN.test(toolName) ? toolName : null;
}

function correlationAttributes(correlation: McpToolCallCorrelation | undefined): Record<string, string> {
    const attributes: Record<string, string> = {};
    const server = safeTrim(correlation?.server);
    if (server) attributes[ATTR_AUTODEV_MCP_SERVER] = server;
    const toolName = safeMcpToolName(correlation?.toolName);
    if (toolName) attributes["autodev.mcp.tool.name"] = toolName;
    const role = safeAutoDevelopmentAgentRole(correlation?.role);
    if (role) attributes[ATTR_AUTODEV_AGENT_ROLE] = role;
    const workspace = safeAutoDevelopmentWorkspaceKey(correlation?.workspace);
    if (workspace) attributes[ATTR_AUTODEV_WORKSPACE] = workspace;
    const sessionId = safeAutoDevelopmentSessionId(correlation?.sessionId);
    if (sessionId) attributes[ATTR_AUTODEV_SESSION_ID] = sessionId;
    const provider = safeTrim(correlation?.provider);
    if (provider) attributes[ATTR_GEN_AI_PROVIDER_NAME] = provider;
    const model = safeTrim(correlation?.model);
    if (model) attributes[ATTR_GEN_AI_REQUEST_MODEL] = model;
    if (typeof correlation?.goalId === "string" && GOAL_ID_PATTERN.test(correlation.goalId)) {
        attributes[ATTR_AUTODEV_GOAL_ID] = correlation.goalId;
        if (correlation.goalCallKind === "diagnostic" || correlation.goalCallKind === "operation") {
            attributes["autodev.goal.call.kind"] = correlation.goalCallKind;
        }
    }
    return attributes;
}

export interface ToolCallOutcome {
    status: "ok" | "error";
    /**
    Goal ID returned by the authenticated goal mutation owner (including replays).
    */
    readonly resultGoalId?: string;
    // Per-invocation result, not a count of committed transitions or native delivery.
    readonly goalContinuation?:
        | "request_ready"
        | "request_stopped"
        | "request_waiting"
        | "request_unavailable"
        | "request_reconciliation"
        | "request_error"
        | "claim_authorized"
        | "claim_error"
        | "settlement_bridge_acknowledged"
        | "settlement_denied"
        | "settlement_ambiguous"
        | "settlement_cancelled"
        | "settlement_unconfirmed"
        | "settlement_error";
    /**
  Categorical error tag; never includes tool arguments or output.
  */
    errorType?: string;
}

function attachOutcome(span: Span, outcome: ToolCallOutcome): void {
    if (outcome.goalContinuation) {
        try {
            span.setAttribute(ATTR_GOAL_CONTINUATION_INVOCATION_OUTCOME, outcome.goalContinuation);
        } catch {
            // Attribute failure must not change the tool result.
        }
    }
    if (outcome.status === "error") {
        const errorType = safeTrim(outcome.errorType);
        if (errorType) {
            try {
                span.setAttribute(ATTR_ERROR_TYPE, errorType);
            } catch {
                /*
        ignore attribute failures
        */
            }
        }
        try {
            span.setStatus({ code: SpanStatusCode.ERROR });
        } catch {
            /*
      ignore
      */
        }
        return;
    }
    try {
        span.setStatus({ code: SpanStatusCode.OK });
    } catch {
        /*
    ignore
    */
    }
}

function traceContextCarrier(metadata: unknown): Record<string, string> {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return {};
    }
    const fields = metadata as Record<string, unknown>;
    const carrier: Record<string, string> = {};
    for (const key of ["traceparent", "tracestate", "baggage"] as const) {
        const value = fields[key];
        if (typeof value === "string" && value.length <= 4096) {
            carrier[key] = value;
        }
    }
    return carrier;
}

function endSpan(span: Span): void {
    try {
        span.end();
    } catch {
        // Exporter/span finalization failures must not change the MCP response.
    }
}

/**
Record one source-owned observation of the MCP `tools/call` operation
handled by the codex-tools-shim. The callback runs to completion
regardless of telemetry state; telemetry is never allowed to block,
mutate, or fail the call it observes. Tool arguments, results,
prompts, request IDs, and JSON-RPC ids are never attached to the span;
`correlation` adds only the validated admission facts described on
`McpToolCallCorrelation`.

The MCP and GenAI attribute names are from the incubating semantic-
conventions package entrypoint; their source mapping is pinned by
`MCP_SEMCONV_GENAI_REVISION` and asserted in tests.

Returns the outcome reported by the callback. If the callback throws,
the span is finalized as ERROR and the throw propagates so the shim's
own error handling remains the single owner of caller-visible
failure semantics.
*/
function mcpMetricAttributes(outcome: ToolCallOutcome, correlation?: McpToolCallCorrelation): Record<string, string> {
    // Strictly bounded dimensions: per-call workspace and role belong on the
    // span, never the metric point. Never include tool names, session IDs,
    // arguments, results, or paths.
    const attributes: Record<string, string> = {
        "autodev.mcp.outcome": outcome.status
    };
    if (outcome.goalContinuation) {
        attributes[ATTR_GOAL_CONTINUATION_INVOCATION_OUTCOME] = outcome.goalContinuation;
    }
    const server = safeTrim(correlation?.server ?? externalTelemetryState.value?.server);
    if (server) attributes[ATTR_AUTODEV_MCP_SERVER] = server;
    if (outcome.status === "error") {
        const errorType = safeTrim(outcome.errorType);
        if (errorType) attributes[ATTR_ERROR_TYPE] = errorType;
    }
    return attributes;
}

function recordToolCallMetrics(outcome: ToolCallOutcome, durationMs: number, correlation?: McpToolCallCorrelation): void {
    const instruments = state.instruments;
    if (!instruments) return;
    try {
        const attributes = mcpMetricAttributes(outcome, correlation);
        instruments.mcpToolCalls.add(1, attributes);
        instruments.mcpToolCallDuration.record(Math.max(0, durationMs), attributes);
    } catch {
        // Metric recording failures must never alter the MCP response.
    }
}

export async function recordToolCallSpan(
    name: string,
    callback: () => Promise<ToolCallOutcome>,
    metadata?: unknown,
    correlation?: McpToolCallCorrelation
): Promise<ToolCallOutcome> {
    let span: Span | null = null;
    const started = performance.now();
    try {
        const tracer = ensureOtelInitialized();
        const attributes: Record<string, string> = {
            [ATTR_MCP_METHOD_NAME]: MCP_METHOD_NAME_VALUE_TOOLS_CALL,
            [ATTR_GEN_AI_OPERATION_NAME]: MCP_OPERATION_NAME_EXECUTE_TOOL,
            [ATTR_NETWORK_TRANSPORT]: "pipe"
        };
        if (externalTelemetryState.value) attributes[ATTR_AUTODEV_MCP_SERVER] = externalTelemetryState.value.server;
        Object.assign(attributes, correlationAttributes(correlation));
        const toolName = safeTrim(name);
        if (toolName) attributes[ATTR_GEN_AI_TOOL_NAME] = toolName;
        const spanName = toolName ? `tools/call ${toolName}` : "tools/call";
        const parentContext = propagation.extract(context.active(), traceContextCarrier(metadata));
        span = tracer.startSpan(spanName, { kind: SpanKind.SERVER, attributes }, parentContext);
    } catch {
        // If tracing cannot initialize, run the operation without instrumentation.
        // This branch must not skip or retry the callback.
        logTelemetryError("tool_call_span_initialization_failed");
    }

    if (!span) return callback();

    try {
        const outcome = await callback();
        // A registration can create a goal after admission; a replay can return
        // an older incarnation. Only the owning goal mutation result may override it.
        if (outcome.status === "ok" && typeof outcome.resultGoalId === "string" && GOAL_ID_PATTERN.test(outcome.resultGoalId)) {
            try {
                span.setAttribute(ATTR_AUTODEV_GOAL_ID, outcome.resultGoalId);
                if (correlation?.goalCallKind === "diagnostic" || correlation?.goalCallKind === "operation") {
                    span.setAttribute("autodev.goal.call.kind", correlation.goalCallKind);
                }
            } catch {
                // Attribute failure must not change the MCP result.
            }
        }
        attachOutcome(span, outcome);
        recordToolCallMetrics(outcome, performance.now() - started, correlation);
        return outcome;
    } catch (error) {
        const errorOutcome: ToolCallOutcome = {
            status: "error",
            errorType: "_OTHER"
        };
        attachOutcome(span, errorOutcome);
        recordToolCallMetrics(errorOutcome, performance.now() - started, correlation);
        throw error;
    } finally {
        endSpan(span);
    }
}

/**
Record a bounded refusal of a Commands MCP invocation before launch.
*/
export function recordCommandDenial(
    commandId: string,
    executionClass: CommandDefinition["executionClass"],
    reason: CommandDenialReason,
    admittedContext?: { role: string; workspace: string | null }
): void {
    if (!admittedContext && !commandExecutionContextState.value) return;
    try {
        ensureOtelInitialized();
        state.instruments?.commandDenials.add(1, {
            "autodev.command.id": safeTrim(commandId) ?? "_OTHER",
            "autodev.command.class": executionClass,
            "autodev.command.denial_reason": reason
        });
    } catch {
        // Observation cannot alter denial behavior.
    }
}

/**
Record whether descendant process cleanup was verified after command settlement.
*/
export function recordCommandScheduling(
    commandId: string,
    executionClass: CommandDefinition["executionClass"],
    event: CommandSchedulingEvent,
    elapsedMs: number,
    admittedContext?: { role: string; workspace: string | null }
): void {
    if (!admittedContext && !commandExecutionContextState.value) return;
    try {
        ensureOtelInitialized();
        const attributes = {
            "autodev.command.id": safeTrim(commandId) ?? "_OTHER",
            "autodev.command.class": executionClass,
            "autodev.command.scheduling_event": event
        };
        state.instruments?.commandScheduling.add(1, attributes);
        if (event === "execute" || event === "join") state.instruments?.commandSchedulingWait.record(Math.max(0, elapsedMs), attributes);
    } catch {
        // Scheduling never depends on telemetry.
    }
}

export function recordCommandCleanupOutcome(
    commandId: string,
    executionClass: CommandDefinition["executionClass"],
    outcome: CommandCleanupOutcome,
    admittedContext?: { role: string; workspace: string | null }
): void {
    if (!admittedContext && !commandExecutionContextState.value) return;
    try {
        ensureOtelInitialized();
        state.instruments?.commandCleanups.add(1, {
            "autodev.command.id": safeTrim(commandId) ?? "_OTHER",
            "autodev.command.class": executionClass,
            "autodev.command.cleanup_outcome": outcome
        });
    } catch {
        // Observation cannot alter cleanup behavior.
    }
}

/**
Record bounded input-freshness verification outcomes and observation pass
durations. Dimensions are strictly bounded enums; never include paths or
digests.
*/
export function recordCommandInputObservation(
    commandId: string,
    executionClass: CommandDefinition["executionClass"],
    result: Pick<CommandResult, "inputFreshness" | "inputObservationFailure" | "inputObservationDiagnostics">,
    admittedContext?: { role: string; workspace: string | null }
): void {
    if ((!admittedContext && !commandExecutionContextState.value) || !result.inputFreshness) return;
    try {
        ensureOtelInitialized();
        const attributes: Record<string, string> = {
            "autodev.command.id": safeTrim(commandId) ?? "_OTHER",
            "autodev.command.class": executionClass,
            "autodev.command.input_freshness": result.inputFreshness
        };
        if (result.inputObservationFailure) {
            attributes["autodev.command.input_failure"] = result.inputObservationFailure;
        }
        state.instruments?.commandInputObservations.add(1, attributes);
        const totalElapsed = (result.inputObservationDiagnostics ?? []).reduce((sum, entry) => sum + entry.elapsedMs, 0);
        if (totalElapsed > 0) {
            state.instruments?.commandInputObservationDuration.record(totalElapsed, {
                "autodev.command.id": safeTrim(commandId) ?? "_OTHER",
                "autodev.command.input_freshness": result.inputFreshness
            });
        }
    } catch {
        // Observation cannot alter command settlement.
    }
}

/**
Observe actual command execution once, independent of how many times its
native MCP task is polled or its result retrieved. This internal span is
deliberately not a tools/call span, so existing MCP counts do not double.
Never export argv, paths, output, messages, or task/session identifiers.
*/
/**
The attributes a completed command execution contributes to its span.
*/
function applyCommandOutcomeAttributes(span: Span, result: CommandResult): void {
    try {
        span.setAttribute("autodev.command.outcome", result.status);
        span.setAttribute("autodev.command.duration_ms", result.durationMs);
        if (result.exitCode !== null) span.setAttribute("autodev.command.exit_code", result.exitCode);
        span.setAttribute("autodev.command.output_truncated", result.outputTruncated);
        if (result.inputFreshness) span.setAttribute("autodev.command.input_freshness", result.inputFreshness);
        if (result.inputObservationFailure) span.setAttribute("autodev.command.input_failure", result.inputObservationFailure);
        if (result.cleanupVerified !== undefined) span.setAttribute("autodev.command.cleanup_verified", result.cleanupVerified);
    } catch {
        /*
        observation cannot change the command result
        */
    }
}

/**
The metrics one command execution contributes.
*/
function recordCommandExecutionMetrics(input: {
    readonly safeCommandId: string;
    readonly executionClass: CommandDefinition["executionClass"];
    readonly outcome: string;
    readonly durationMs: number;
}): void {
    try {
        const metricAttributes = {
            "autodev.command.id": input.safeCommandId,
            "autodev.command.class": input.executionClass,
            "autodev.command.outcome": input.outcome
        };
        state.instruments?.commandExecutions.add(1, metricAttributes);
        state.instruments?.commandDuration.record(Math.max(0, input.durationMs), metricAttributes);
    } catch {
        /*
observation cannot change the command result
*/
    }
}

/**
The span attribute a command execution that never produced a result carries.
*/
function applyCommandFailureAttribute(span: Span): void {
    try {
        span.setAttribute("autodev.command.outcome", "infrastructure_error");
    } catch {
        /*
ignore attribute failures
*/
    }
}

export async function recordCommandExecutionSpan(
    commandId: string,
    executionClass: CommandDefinition["executionClass"],
    callback: () => Promise<CommandResult>,
    options?: {
        readonly metadata?: unknown;
        readonly admittedContext?: { role: string; workspace: string | null } | undefined;
    }
): Promise<CommandResult> {
    const metadata = options?.metadata;
    const admittedContext = options?.admittedContext;
    // Gateway-owned Commands frontends share a tracer, not a global role.
    const executionContext = admittedContext ?? commandExecutionContextState.value;
    if (!executionContext) return callback();
    let span: Span | null = null;
    const safeCommandId = safeTrim(commandId) ?? "_OTHER";
    const started = performance.now();
    let isTrackedActive = false;
    try {
        span = ensureOtelInitialized().startSpan(
            "command.execute",
            {
                kind: SpanKind.INTERNAL,
                attributes: {
                    "autodev.command.id": safeCommandId,
                    "autodev.command.class": executionClass,
                    ...(safeAutoDevelopmentAgentRole(executionContext.role) && {
                        [ATTR_AUTODEV_AGENT_ROLE]: safeAutoDevelopmentAgentRole(executionContext.role)!
                    }),
                    ...(safeAutoDevelopmentWorkspaceKey(executionContext.workspace) && {
                        [ATTR_AUTODEV_WORKSPACE]: safeAutoDevelopmentWorkspaceKey(executionContext.workspace)!
                    })
                }
            },
            propagation.extract(context.active(), traceContextCarrier(metadata))
        );
        if (state.instruments) {
            state.instruments.commandActive.add(1, {
                "autodev.command.class": executionClass
            });
            isTrackedActive = true;
        }
    } catch {
        logTelemetryError("command_span_initialization_failed");
    }
    try {
        const result = await callback();
        if (span) {
            applyCommandOutcomeAttributes(span, result);
            attachOutcome(span, result.status === "succeeded" ? { status: "ok" } : { status: "error", errorType: result.status });
        }
        recordCommandExecutionMetrics({
            safeCommandId,
            executionClass,
            outcome: result.status,
            durationMs: result.durationMs
        });
        return result;
    } catch (error) {
        if (span) {
            applyCommandFailureAttribute(span);
            attachOutcome(span, {
                status: "error",
                errorType: "infrastructure_error"
            });
        }
        recordCommandExecutionMetrics({
            safeCommandId,
            executionClass,
            outcome: "infrastructure_error",
            durationMs: performance.now() - started
        });
        throw error;
    } finally {
        if (isTrackedActive) {
            try {
                state.instruments?.commandActive.add(-1, {
                    "autodev.command.class": executionClass
                });
            } catch {
                /*
        ignore metric failures
        */
            }
        }
        if (span) endSpan(span);
    }
}

/**
Record one browser goal coordinator decision. Dimensions are bounded enums
only; goal, conversation, enrollment and session identities never appear.
Observed delivery latency is recorded only for observed deliveries, never for
acknowledgments.
*/
export function recordGoalBrowserContinuation(event: {
    readonly decision: string;
    readonly lifecycle: string | null;
    readonly deliveryLatencyMs?: number;
}): void {
    try {
        ensureOtelInitialized();
        const attributes = {
            "autodev.goal.browser_continuation.decision": event.decision,
            "autodev.goal.browser_continuation.lifecycle": event.lifecycle ?? "unobserved"
        };
        state.instruments?.goalBrowserDecisions.add(1, attributes);
        if (event.decision === "delivery_observed" && event.deliveryLatencyMs !== undefined) {
            state.instruments?.goalBrowserDeliveryLatency.record(Math.max(0, event.deliveryLatencyMs));
        }
    } catch {
        // Continuation never depends on telemetry.
    }
}
