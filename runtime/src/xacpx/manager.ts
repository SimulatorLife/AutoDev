/**
AutoDev's `xacpx` / ACP orchestration and session-pinning layer.

AutoDev Router retains sole authority for role -> tier -> provider/model/effort
allocation, concurrency admission, and request-outcome cooldowns. Each session
pins strictly to one provider at creation (no mid-session cross-provider hops),
letting each autonomous CLI manage its own context window and native compaction.

Every turn the manager executes is reported through one `XacpxTurnEventSink`
(started, then completed or failed), so the Runtime observes agent turns --
their telemetry and the commits they made -- without `/responses` proxying.
*/

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import {
    type ActiveSession,
    AGENT_METHODS,
    type AgentApp,
    ClientApp,
    type ClientConnection,
    ndJsonStream,
    PROTOCOL_VERSION,
    RequestError,
    type RequestPermissionRequest,
    type RequestPermissionResponse,
    type SendRequestOptions,
    type SessionConfigOption,
    type Stream
} from "@agentclientprotocol/sdk";
import {
    type AllocationCandidateVerdict,
    type ClientSurface,
    clientSurfaceFromCoordinatorSession,
    isRecord,
    isSafeRejectionFailureClass,
    SIGN_IN_REQUIRED_FAILURE_CLASS
} from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { parseMcodeModelValue, selectMcodeModelValue } from "@simulatorlife/autodev-runtime/acp/mcode-model-value";
import { type AcpProviderLaunchSpec, buildAcpProviderLaunchSpec } from "@simulatorlife/autodev-runtime/acp/provider-profiles";
import { agentActivity, type AgentActivityTracker } from "@simulatorlife/autodev-runtime/agents";
import { evaluateOrchestratorToolCall } from "@simulatorlife/autodev-runtime/agents/orchestrator-policy";
import { evaluateReadOnlyToolCall, isShellToolName } from "@simulatorlife/autodev-runtime/agents/read-only-policy";
import { isDisabledNativeFileTool } from "@simulatorlife/autodev-runtime/hooks/file-surface";
import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";
import { classifyProviderFailure } from "@simulatorlife/autodev-runtime/router/events";
import {
    AllocationAttemptRejected,
    AllocationUnavailableError,
    type Candidate,
    type ExcludedCandidates,
    isProviderAllocationLimitReason,
    type ManagedExecutorBinding,
    ManagedTurnAdmissionDenied,
    type ManagedTurnLease,
    NO_EXCLUDED_CANDIDATES,
    providerAllocationLimitReason,
    type RoutingPolicy
} from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import {
    type AcpConfigRejection,
    type AgentLaunchStage,
    recordAgentLaunchStage,
    recordXacpxStartupAttempt
} from "@simulatorlife/autodev-runtime/router/telemetry";
import { type AcpProviderId, resolveAcpProviderId } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { createChatgptConversationRoleStore } from "@simulatorlife/autodev-runtime/shared/chatgpt-conversation-roles";
import { operatorCodexHome } from "@simulatorlife/autodev-runtime/shared/codex-login";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { runtimeBinDirectory } from "@simulatorlife/autodev-runtime/shared/executables";
import { hasRoleContract, providerContract, roleContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { resolveChatgptMcpApp } from "@simulatorlife/autodev-runtime/shared/opencli-mcp-app";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { classifyCliLimit, LIMIT_SOURCE_REPORTED, type ProviderLimit } from "@simulatorlife/autodev-runtime/shared/provider-limits";
import { claudeModelAlias, COPILOT_DEFAULT_MODEL } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { roleSystemPrompt } from "@simulatorlife/autodev-runtime/shared/role-subagents";
import {
    isDisabledNativeDelegationTool,
    isDisabledNativeWebTool,
    mcpToolName,
    normalizeToolName
} from "@simulatorlife/autodev-runtime/shared/tool-names";

import { recordLeaseTransition } from "../mcp/command-recovery-record.ts";
import {
    buildOpencliRoleTaskSpec,
    cancelOpencliRoleTurn,
    classifyOpencliFailure,
    isOpencliProvider,
    type OpencliExecutionLookupResult,
    type OpencliRoleTaskSpec,
    OpencliRoleTurnRejected,
    type OpencliRunner,
    type OpencliRunResult,
    queryOpencliRoleTurn,
    runOpencliRoleTurn
} from "../providers/opencli-role.ts";
import { OpencliCommandError } from "../providers/opencli-turn.ts";
import { didSettleWithin, rejectAfter } from "../shared/bounded-wait.ts";
import { openManagedTurnReceipt } from "../shared/managed-turn-receipt.ts";
import type { ProviderPhaseTiming } from "../telemetry/provider-phases.ts";
import { AcpCompactionCollector, type AcpCompactionObservation, type AcpCompactionUpdate } from "./compaction.ts";
import {
    ACP_EXECUTOR_FAILURE_REASONS,
    ACP_EXECUTOR_SETTLED,
    appendExecutorDiagnostic,
    type ExecutorAttribution,
    ExecutorCleanupFailure,
    ExecutorStartFailure,
    type ExecutorTicket,
    startExecutor
} from "./executor-supervisor.ts";
import type { AcpPinLedgerPublisher } from "./pin-ledger.ts";

export interface XacpxBinaries {
    readonly xacpxBin: string;
    readonly acpxBin: string;
}

export interface PinnedSessionRecord {
    readonly sessionId: string;
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort: string | null;
    readonly cwd: string;
    readonly parentSessionId: string | null;
    readonly createdAt: string;
}

function managedTurnAllocationFailure(session: PinnedSessionRecord, error: unknown, isProvisional: boolean): unknown {
    if (isProvisional && error instanceof ManagedTurnAdmissionDenied && error.reason !== "session_turn_in_progress") {
        const reason = isProviderAllocationLimitReason(error.reason) ? error.reason : "candidate_unavailable";
        return new AllocationAttemptRejected(session, error, reason);
    }
    if (isProvisional) return error;
    if (
        (error instanceof ManagedTurnAdmissionDenied || error instanceof AllocationAttemptRejected) &&
        isProviderAllocationLimitReason(error.reason)
    ) {
        return new AllocationUnavailableError(error.message, { cause: error, providerLimitReached: true });
    }
    return error instanceof AllocationAttemptRejected ? error.cause : error;
}

export type SessionDispatchPlan =
    | {
          readonly kind: "acp";
          readonly session: PinnedSessionRecord;
          readonly launch: AcpProviderLaunchSpec;
          readonly allocation: readonly AllocationCandidateVerdict[];
      }
    | {
          readonly kind: "opencli";
          readonly session: PinnedSessionRecord;
          readonly task: OpencliRoleTaskSpec;
          readonly allocation: readonly AllocationCandidateVerdict[];
      };

/**
The executor a dispatch plan runs on: the ACP executor of an ACP turn (a
model-API provider's chosen host, for one), the site provider of an opencli
turn. Executor-specific diagnostics key off this, not the routing provider.
*/
function acpPlanExecutor(plan: SessionDispatchPlan): string {
    return plan.kind === "acp" ? plan.launch.provider : plan.session.provider;
}

/**
Token usage a provider reported for one turn; absent fields were not
reported and stay unavailable rather than zero.

The input is the prompt's total and the two cache counts are the parts
of that prompt the provider served from its cache and wrote to it.
*/
export interface XacpxTurnUsage {
    readonly input: number | null;
    readonly output: number | null;
    readonly cacheRead: number | null;
    readonly cacheWrite: number | null;
}

/**
One session turn's lifecycle, as the manager executes it. Each turn starts
once and ends once, completed or failed; the session fields are the pinned
session's own.
*/
export type XacpxTurnEvent = {
    /**
  Unique per turn; the start and the end of one turn share it.
  */
    readonly turnId: string;
    readonly sessionId: string;
    readonly parentSessionId: string | null;
    readonly provider: string;
    readonly model: string;
    readonly role: string;
    /**
  The directory the session works in.
  */
    readonly cwd: string;
    readonly transport: "acp" | "opencli";
    readonly clientSurface?: ClientSurface | null;
    /**
  The candidates the routing policy walked for this turn: every provider it
  refused before the one it chose, each with the reason it was refused. The
  turn's diagnostics trail carries it, so the record of the turn says why the
  turn went where it went.
  */
    readonly allocation?: readonly AllocationCandidateVerdict[];
} & (
    | { readonly type: "turn_started" }
    | {
          readonly type: "turn_completed";
          readonly stopReason: string;
          readonly usage: XacpxTurnUsage | null;
          /**
    Where the turn spent its time, waiting for the provider and then on it,
    or null when the transport measured neither.
    */
          readonly phases: ProviderPhaseTiming | null;
          /**
    The model the provider confirmed for this turn's session, or null when
    it confirmed none. It is the provider's own model identity, which is
    not always the id the Router allocated.
    */
          readonly servedModel: string | null;
      }
    | {
          readonly type: "turn_failed";
          readonly cancelled: boolean;
          readonly phases: ProviderPhaseTiming | null;
          /**
    The model the provider confirmed for this turn's session, or null when
    it confirmed none.
    */
          readonly servedModel: string | null;
          /**
      Whether the turn reached a running executor: a live ACP session, or
      an OpenCLI run handed to its site. False when the executor never
      started (not installed, failed ACP initialize or session/new), so the
      failure is a launch failure rather than a failure of the work.
      */
          readonly started: boolean;
          readonly detail: string;
          readonly failureClass?: string | null;
          readonly status?: number | null;
      }
    | {
          /**
    A context compaction the agent reported during the turn.

    The agent owns the context it compacts; the Runtime routes the turn. A
    compaction is therefore reported alongside the turn rather than as part
    of it: it is not a request the Runtime made, and it is published on a
    span of its own.
    */
          readonly type: "turn_compaction";
          readonly compaction: AcpCompactionObservation;
      }
);

export interface XacpxTurnEventSink {
    emit(event: XacpxTurnEvent): void;
}

/**
Content-free progress from the actual turn owner, not a synthetic heartbeat.
*/
export interface XacpxTurnProgress {
    readonly at: string;
    readonly summary: string;
}

export const XACPX_STUCK_AFTER_MS = 5 * 60_000;
const PROGRESS_REPORT_INTERVAL_MS = 5000;
const ACP_CANCEL_GRACE_MS = 5000;
const ACP_STARTUP_TIMEOUT_MS = 60_000;
const WHITESPACE_CHARACTER = /\s/u;
const ACP_AUTHENTICATION_REQUIRED = /^Authentication required\.?$/iu;
const LINE_BREAKS = /\r?\n/u;
const MARKDOWN_FENCE_LINE = /^\s*```/u;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const MCP_SERVER_NAME = /^[a-zA-Z0-9_-]+$/u;
const MCP_TOOL_NAME = /^[a-zA-Z0-9_.-]+$/u;

type TurnProgressObserver = (progress: XacpxTurnProgress) => void;

interface ActiveTurn {
    readonly controller: AbortController;
    readonly settled: Promise<void>;
    readonly onProgress: TurnProgressObserver | undefined;
    progress: XacpxTurnProgress | null;
    lastReportedAt: number;
    observedProviderUpdate: boolean;
}

/** Keep the SDK's single update consumer; retain text exactly as readText did,
while projecting only bounded, content-free execution milestones. */
type AcpTurnUpdateMessage = Awaited<ReturnType<ActiveSession["nextUpdate"]>>;

function acpTurnUpdates(session: ActiveSession): AsyncIterable<AcpTurnUpdateMessage> {
    return {
        [Symbol.asyncIterator]() {
            return {
                async next(): Promise<IteratorResult<AcpTurnUpdateMessage, undefined>> {
                    const message = await session.nextUpdate();
                    if (message.kind === "stop") return { done: true, value: undefined };
                    return { done: false, value: message };
                }
            };
        }
    };
}
function observeAcpTurnUpdate(
    message: AcpTurnUpdateMessage,
    observe: (summary: string) => void,
    onCompaction: (update: AcpCompactionUpdate) => void
): string {
    if (message.kind === "stop") return "";
    const update = message.update;
    switch (update.sessionUpdate) {
        case "agent_message_chunk": {
            observe("Provider producing response");
            return update.content.type === "text" ? update.content.text : "";
        }
        case "agent_thought_chunk": {
            observe("Provider reasoning");
            return "";
        }
        case "tool_call": {
            observe("Provider reported a tool call");
            return "";
        }
        case "tool_call_update": {
            observe("Provider reported a tool update");
            return "";
        }
        case "plan": {
            observe("Provider updated its plan");
            return "";
        }
        case "compaction_update":
        case "compaction_summary_chunk": {
            // The agent owns the context it compacts and reports the
            // compaction through its session. The report is the evidence the
            // Runtime publishes; it is not the agent's work, so it adds
            // nothing to the turn's text.
            onCompaction(update);
            return "";
        }
        default: {
            // Configuration and presentation notifications are not evidence of work.
            return "";
        }
    }
}

async function readAcpTurnText(
    session: ActiveSession,
    observe: (summary: string) => void,
    onCompaction: (update: AcpCompactionUpdate) => void
): Promise<string> {
    let output = "";
    for await (const message of acpTurnUpdates(session)) {
        output += observeAcpTurnUpdate(message, observe, onCompaction);
    }
    return output;
}

function reportedTokenCount(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
The prompt's total tokens, as the agent's own numbers describe them.

An ACP agent reports its prompt as a partition: the uncached input, the
cache reads and the cache writes are separate counts, and the total it
reports is the sum of every token type it counted. The Runtime publishes
the prompt's total as the input tokens, because a cache read is a subset
of the prompt: a count that is not a subset of anything is not a cache
read.

Which reading applies is the agent's own arithmetic, not an assumption
about the provider. An agent whose total equals its input plus its output
reported an input that already includes the cache. An agent whose total
also counts the cache reported the parts of its prompt separately, and
its prompt is their sum. An agent that reported no total is read by its
parts: cache counts that fit inside the input it reported are already
inside it.
*/
function reportedPromptTokens(
    input: number | null,
    cacheRead: number | null,
    cacheWrite: number | null,
    output: number | null,
    total: number | null
): number | null {
    if (input === null) {
        const cachedOnly = (cacheRead ?? 0) + (cacheWrite ?? 0);
        return cachedOnly > 0 ? cachedOnly : null;
    }
    const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
    const parts = input + cached;
    if (total !== null && output !== null) {
        if (total <= input + output) return input;
        if (total >= input + output + cached) return parts;
    }
    return cached <= input ? input : parts;
}

/**
The turn usage an ACP agent reported in its prompt response (an unstable
ACP field many agents omit), or null when it reported none.

The input tokens are the prompt's total and the cache reads and the cache
writes are the parts of that prompt the provider served from its cache and
wrote to it, which is the shape the Usage surface reads: a cache-read rate
is the cached share of the prompt.
*/
function reportedTurnUsage(response: object): XacpxTurnUsage | null {
    const usage: unknown = "usage" in response ? response.usage : null;
    if (!usage || typeof usage !== "object") return null;
    const fields = usage as Record<string, unknown>;
    const cacheRead = reportedTokenCount(fields.cachedReadTokens);
    const cacheWrite = reportedTokenCount(fields.cachedWriteTokens);
    const output = reportedTokenCount(fields.outputTokens);
    const reported: XacpxTurnUsage = {
        input: reportedPromptTokens(reportedTokenCount(fields.inputTokens), cacheRead, cacheWrite, output, reportedTokenCount(fields.totalTokens)),
        output,
        cacheRead,
        cacheWrite
    };
    return reported.input === null && reported.output === null && reported.cacheRead === null && reported.cacheWrite === null ? null : reported;
}

export interface PlanSessionRequest {
    readonly sessionId: string;
    readonly role: string;
    readonly cwd: string;
    readonly systemPrompt: string;
    readonly promptOrTask: string;
    readonly repository?: string;
    readonly parentSessionId?: string | null;
    readonly authorizedWorkspaceRoot?: string | null;
    /**
  The client surface the caller observed at its own ingress, when it observed
  one. The surface is never inferred from the provider that serves the turn.
  */
    readonly clientSurface?: ClientSurface | null;
}

export interface AcpTransportConnection {
    readonly target: Stream | AgentApp;
    isAlive?: () => boolean;
    close?: () => void | Promise<void>;
}

export type AcpTransportFactory = (
    launch: AcpProviderLaunchSpec,
    receipt?: number,
    diagnostics?: number,
    binding?: ManagedExecutorBinding
) => AcpTransportConnection | Promise<AcpTransportConnection>;

export interface SessionTurnResult {
    readonly session: PinnedSessionRecord;
    readonly kind: "acp" | "opencli";
    readonly outputText: string;
    readonly stopReason: string;
    readonly acpSessionId: string | null;
    readonly conversationId?: string;
}

/**
Antigravity's ACP adapter can emit its account-quota banner as an agent
message followed by end_turn. This is an observed provider failure, not
a completed task. Match only the full, provider-specific banner; arbitrary
agent prose, quoted errors and partial results are not CLI diagnostics.
*/
const VARIATION_SELECTOR_16 = "\u{FE0F}";
const WARNING_EMOJI = `⚠${VARIATION_SELECTOR_16}`;

function isAntigravityQuotaBanner(text: string): boolean {
    const warningMarkerLength = text.startsWith(WARNING_EMOJI) ? 2 : text.startsWith("⚠") ? 1 : 0;
    if (warningMarkerLength === 0) return false;

    const quotaMessage = " Individual quota reached. Please upgrade your subscription to increase your limits.";
    const suffixStart = warningMarkerLength + quotaMessage.length;
    if (!text.startsWith(quotaMessage, warningMarkerLength)) return false;

    const suffix = text.slice(suffixStart);
    if (suffix.length === 0) return true;

    const resetPrefix = " Resets in ";
    if (!suffix.startsWith(resetPrefix) || !suffix.endsWith(".")) return false;

    const durations = suffix.slice(resetPrefix.length, -1);
    if (durations.length === 0) return false;

    let index = 0;
    while (index < durations.length) {
        const numberStart = index;
        while (index < durations.length && durations[index]! >= "0" && durations[index]! <= "9") {
            index += 1;
        }
        const digitCount = index - numberStart;
        if (digitCount < 1 || digitCount > 6) return false;

        const unit = durations[index];
        if (!"hms".includes(unit ?? "")) return false;
        index += 1;
    }
    return true;
}

type AcpStartupStage = "transport" | "initialize" | "auth_status" | "session_new" | "configuration";
type AcpStartupFailureKind = "deadline" | "cancelled" | "rejected";

export interface AcpCleanupTaskFailure {
    readonly message: string;
    readonly failureClass: string | null;
    readonly partialOutput: string;
}

export class AcpSessionCleanupFailure extends Error {
    readonly cleanupReason: string;
    readonly taskFailure: AcpCleanupTaskFailure | null;

    constructor(
        cause: unknown,
        startup?: {
            stage: AcpStartupStage;
            kind: AcpStartupFailureKind;
            error: unknown;
        },
        taskFailure?: AcpCleanupTaskFailure | null
    ) {
        // Only locally generated fixed diagnostics are exposed; arbitrary
        // provider stderr, request data and credentials must not enter history.
        const cleanup = cause instanceof ExecutorCleanupFailure ? cause.reason : "cleanup_unverified";
        super(`ACP session cleanup failed (${cleanup})${startup ? ` after ${startup.stage} ${startup.kind}` : ""}.`, {
            cause: startup ? new AggregateError([startup.error, cause], "ACP startup and cleanup failed.") : cause
        });
        this.name = "AcpSessionCleanupFailure";
        this.cleanupReason = cleanup;
        this.taskFailure = taskFailure ?? null;
    }
}

export class AcpTurnFailure extends Error {
    readonly limit: ProviderLimit | null;
    readonly partialOutput: string;
    readonly failureClass: string | null;
    readonly status: number | null;

    constructor(
        message: string,
        limit: ProviderLimit | null = null,
        partialOutput = "",
        failureClass: string | null = null,
        status: number | null = null
    ) {
        super(message);
        this.name = "AcpTurnFailure";
        this.limit = limit;
        this.partialOutput = partialOutput;
        this.failureClass = failureClass;
        this.status = status;
    }
}

/**
The adapter would not apply the allocated model or effort. It names which,
so diagnostics distinguish a missing option from an unconfirmed one.
*/
class AcpConfigRejected extends AcpTurnFailure {
    readonly reason: AcpConfigRejection;

    constructor(message: string, reason: AcpConfigRejection) {
        super(message, null, "", "invalid_model");
        this.name = "AcpConfigRejected";
        this.reason = reason;
    }
}

/**
Startup rejected before task submission, after verified executor cleanup.
*/
class AcpStartupRejected extends AcpTurnFailure {}

/** Recognize the observed Codex adapter's complete diagnostic, not JSON
embedded in an agent's explanation, code block, or partial answer.
*/
function stripCodexWarningPrefix(text: string): string {
    const warningPrefix = "Warning: Model metadata for `";
    if (!text.startsWith(warningPrefix)) return text;

    const modelStart = warningPrefix.length;
    const modelEnd = text.indexOf("`", modelStart);
    if (modelEnd === -1) return text;

    const modelName = text.slice(modelStart, modelEnd);
    if (modelName.length === 0 || modelName.includes("\r") || modelName.includes("\n")) return text;

    const warningSuffix = "` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
    const warningEnd = modelEnd + warningSuffix.length;
    if (!text.startsWith(warningSuffix, modelEnd)) return text;

    let remainderStart = warningEnd;
    while (remainderStart < text.length && WHITESPACE_CHARACTER.test(text[remainderStart]!)) {
        remainderStart += 1;
    }
    return text.slice(remainderStart);
}

function codexErrorEnvelope(text: string): { status: number; code: string; body: string } | null {
    if (text.length > 16_384) return null;
    const body = stripCodexWarningPrefix(text);
    try {
        const value: unknown = JSON.parse(body);
        if (
            !isRecord(value) ||
            value.type !== "error" ||
            typeof value.status !== "number" ||
            !Number.isSafeInteger(value.status) ||
            value.status < 400 ||
            value.status > 599 ||
            !isRecord(value.error) ||
            typeof value.error.code !== "string" ||
            typeof value.error.message !== "string"
        )
            return null;
        return { status: value.status, code: value.error.code, body };
    } catch {
        return null;
    }
}

/**
MiniMax Code's fixed refusals of an unusable OAuth credential store
(`AUTH_CREDENTIAL_STORE_PERMISSION`, `CREDENTIAL_RECORD_CORRUPT`). Both are
definitive pre-work provider rejections that persist until the operator
repairs or re-signs the profile, so they cool the provider down.
*/
const MCODE_CREDENTIAL_STORE_FAILURES: ReadonlySet<string> = new Set([
    "The OAuth credential file permissions are not private.",
    "The stored OAuth credential record is invalid."
]);
const MCODE_BYOK_UPSTREAM_FAILURE =
    /^MiniMax Code Runtime failed: BYOK provider custom_provider:([^\s]{1,128}) upstream error: ([1-5]\d{2}) status code \(no body\)$/u;

function isAcpAuthenticationFailure(text: string): boolean {
    return ACP_AUTHENTICATION_REQUIRED.test(text.trim());
}

/**
Extract the most specific diagnostic message from an ACP error.
`@agentclientprotocol/sdk` wraps uncaught handler errors as JSON-RPC
`-32603 Internal error` with the underlying text in `data.details` (or
parsed JSON error payload in `data`).
*/
function acpErrorDetail(error: unknown): string {
    if (error instanceof RequestError) {
        if (isRecord(error.data)) {
            if (typeof error.data.details === "string" && error.data.details.trim()) return error.data.details;
            if (error.data.type === "error") return JSON.stringify(error.data);
            if (typeof error.data.message === "string" && error.data.message.trim()) return error.data.message;
        } else if (typeof error.data === "string" && error.data.trim()) {
            return error.data;
        }
    }
    return errorMessage(error);
}

function classifyAcpError(executor: string, error: unknown, routedProvider?: string): AcpTurnFailure | null {
    if (error instanceof AcpTurnFailure) return error;
    if (error instanceof RequestError && error.code === RequestError.authRequired().code)
        return new AcpTurnFailure(error.message, null, "", SIGN_IN_REQUIRED_FAILURE_CLASS);
    return classifyAcpDiagnostic(executor, acpErrorDetail(error), routedProvider);
}

function classifyCodexDiagnostic(text: string): AcpTurnFailure | null {
    const envelope = codexErrorEnvelope(text);
    if (!envelope) return null;
    const failureClass = envelope.code === "model_not_found" ? "invalid_model" : classifyProviderFailure(envelope.status, envelope.body);
    const limit = ["quota_exhausted", "session_limit", "throttled"].includes(failureClass) ? classifyCliLimit(envelope.body) : null;
    return new AcpTurnFailure(text, limit, "", failureClass);
}

function classifyMcodeDiagnostic(text: string, routedProvider?: string): AcpTurnFailure | null {
    const upstreamFailure = MCODE_BYOK_UPSTREAM_FAILURE.exec(text);
    if (upstreamFailure && upstreamFailure[1] === routedProvider) {
        const status = Number(upstreamFailure[2]);
        return new AcpTurnFailure(text, null, "", classifyProviderFailure(status), status);
    }
    return MCODE_CREDENTIAL_STORE_FAILURES.has(text) ? new AcpTurnFailure(text, null, "", "authentication") : null;
}

function classifyAntigravityDiagnostic(text: string): AcpTurnFailure | null {
    if (text.length <= 256 && isAntigravityQuotaBanner(text)) {
        const limit = classifyCliLimit(text);
        if (limit) return new AcpTurnFailure(text, limit, "", "quota_exhausted");
    }
    // Antigravity can emit progress text earlier in a turn and then append its
    // standalone quota banner as the final line before stopping with end_turn.
    // Ignore banners inside open fenced code blocks or quoted prose.
    const lines = text.split(LINE_BREAKS);
    let lastNonEmptyIndex = lines.length - 1;
    while (lastNonEmptyIndex >= 0 && !lines[lastNonEmptyIndex]!.trim()) {
        lastNonEmptyIndex -= 1;
    }
    if (lastNonEmptyIndex <= 0) return null;
    const candidate = lines[lastNonEmptyIndex]!.trim();
    if (candidate.length > 256 || !isAntigravityQuotaBanner(candidate)) return null;
    let isInFence = false;
    for (let index = 0; index < lastNonEmptyIndex; index += 1) {
        if (MARKDOWN_FENCE_LINE.test(lines[index]!)) isInFence = !isInFence;
    }
    if (isInFence) return null;
    const limit = classifyCliLimit(candidate);
    if (!limit) return null;
    const partialOutput = lines.slice(0, lastNonEmptyIndex).join("\n").trimEnd();
    return new AcpTurnFailure(candidate, limit, partialOutput, "quota_exhausted");
}

/**
Provider-specific recognition of complete, fixed provider diagnostics.
*/
const PROVIDER_DIAGNOSTIC_CLASSIFIERS: Readonly<Partial<Record<AcpProviderId, (text: string, routedProvider?: string) => AcpTurnFailure | null>>> = {
    codex: classifyCodexDiagnostic,
    mcode: classifyMcodeDiagnostic,
    antigravity: classifyAntigravityDiagnostic
};

function classifyAcpDiagnostic(executor: string, outputText: string, routedProvider?: string): AcpTurnFailure | null {
    const text = outputText.trim();
    if (isAcpAuthenticationFailure(text)) return new AcpTurnFailure(text, null, "", SIGN_IN_REQUIRED_FAILURE_CLASS);
    const providerId = resolveAcpProviderId(executor);
    return (providerId && PROVIDER_DIAGNOSTIC_CLASSIFIERS[providerId]?.(text, routedProvider)) ?? null;
}

const PASSTHROUGH_FAILURE_CLASSES: ReadonlySet<string> = new Set([
    "invalid_model",
    SIGN_IN_REQUIRED_FAILURE_CLASS,
    "authentication",
    "unsupported_request",
    "request_error"
]);

const NON_COOLDOWN_FAILURE_CLASSES: ReadonlySet<string> = new Set(["unsupported_request", "request_error"]);

/**
The failure class a failed turn is recorded under, or null when the turn
carries no provider verdict (e.g. an unclassified stop reason).
*/
function turnFailureClass(failureClass: string | null, limit: ProviderLimit | null): string | null {
    if (!failureClass && !limit) return null;
    if (failureClass && PASSTHROUGH_FAILURE_CLASSES.has(failureClass)) {
        return failureClass;
    }
    return limit?.limitClass ?? failureClass ?? "upstream_error";
}

export function verifyAcpTurnCompletion(
    executor: string,
    stopReason: string,
    outputText: string,
    signal?: AbortSignal,
    routedProvider?: string
): void {
    if (signal?.aborted) throw new AcpTurnFailure("ACP turn cancelled.");
    const diagnostic = classifyAcpDiagnostic(executor, outputText, routedProvider);
    if (diagnostic) throw diagnostic;
    // ACP distinguishes end_turn from cancellation, token/request limits
    // and refusal. A transport response is not itself a successful task.
    if (stopReason !== "end_turn") throw new AcpTurnFailure(`ACP turn ended without completion (stopReason: ${stopReason}).`, null, outputText);
}

interface LiveOpencliSessionHandle {
    readonly repository: string;
    conversationId: string | null;
    active: { controller: AbortController; settled: Promise<void> } | null;
    /**
  Conversation outcome is uncertain: refuse further follow-ups on this session.
  */
    uncertain: boolean;
    /**
  Subprocess cleanup is unverified: requires recovery before releasing scope.
  */
    cleanupUncertain: boolean;
}

interface LiveAcpSessionHandle {
    readonly transport: AcpTransportConnection;
    readonly executorId?: string;
    readonly connection: ClientConnection;
    readonly activeSession: ActiveSession;
    readonly acpSessionId: string;
    /**
  The compactions this session's agent reported.

  The collector lives with the session and not with the turn, because a
  compaction may be reported across a turn boundary: the agent can announce
  the compaction in one turn and complete it in the next.
  */
    readonly compactions: AcpCompactionCollector;
    /**
  The model the provider confirmed for this session, or null when it
  confirmed none.

  It is the provider's own model identity, which is not always the id the
  Router allocated: an adapter may split a compound id into a model and a
  reasoning effort, or name the model by a family alias. It is published as
  the served model, and it is never inferred from the requested one.
  */
    readonly servedModel: string | null;
    readonly systemPrompt: string;
    readonly injectSystemPromptOnFirstTurn: boolean;
    promptSent: boolean;
}

function rejectPermissionResponse(request: RequestPermissionRequest): RequestPermissionResponse {
    const rejectOption = request.options.find((option) => option.kind === "reject_once" || option.kind === "reject_always");
    if (rejectOption) {
        return {
            outcome: { outcome: "selected", optionId: rejectOption.optionId }
        };
    }
    return { outcome: { outcome: "cancelled" } };
}

// ACP sessions see each AutoDev MCP server under its own canonical name.
function parseQualifiedMcpTool(rawName: string): { server: string; tool: string } | null {
    const qualifiedName = rawName.trim();
    const prefix = "mcp__";
    if (!qualifiedName.startsWith(prefix)) return null;

    const separatorIndex = qualifiedName.indexOf("__", prefix.length);
    if (separatorIndex === -1) return null;

    const server = qualifiedName.slice(prefix.length, separatorIndex);
    const tool = qualifiedName.slice(separatorIndex + 2);
    if (!MCP_SERVER_NAME.test(server) || !MCP_TOOL_NAME.test(tool)) return null;
    return { server, tool };
}

/**
Validate that a delegated child role exists in the canonical execution contract
and cannot escalate to an orchestrator role.
*/
/**
The project a delegated turn is authorized in.

The gateway authorizes exactly one project directory, so the delegation names
the project the coordinator was admitted to rather than the subdirectory the
worker happens to run in.
*/
function delegatedWorkspaceRoot(request: PlanSessionRequest, cwd: string): string {
    const root = request.authorizedWorkspaceRoot?.trim();
    return root ? realpathSync(root) : cwd;
}

export function validateDelegatedRole(role: string): string {
    const normalized = role.trim().toLowerCase();
    if (!hasRoleContract(normalized)) {
        throw new Error(`Unknown delegated agent role '${role}'.`);
    }
    const contract = roleContract(normalized);
    if (normalized === "orchestrator" || contract.kind === "orchestrator") {
        throw new Error(`Role escalation denied: delegated child agents cannot run as '${normalized}'.`);
    }
    return normalized;
}

/**
Validate that a delegated workspace directory is an existing absolute directory
and stays confined within `authorizedWorkspaceRoot` when provided.
*/
export function validateDelegatedWorkspace(cwd: string, authorizedWorkspaceRoot?: string | null): string {
    const trimmed = cwd.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) {
        throw new Error(`Delegated workspace must be an absolute path: '${cwd}'.`);
    }
    let resolvedCwd: string;
    try {
        resolvedCwd = realpathSync(trimmed);
    } catch {
        throw new Error(`Delegated workspace does not exist: '${trimmed}'.`);
    }
    if (!statSync(resolvedCwd).isDirectory()) {
        throw new Error(`Delegated workspace must be a directory: '${trimmed}'.`);
    }
    if (authorizedWorkspaceRoot?.trim()) {
        const resolvedRoot = realpathSync(authorizedWorkspaceRoot.trim());
        if (!isPathWithin(resolvedRoot, resolvedCwd)) {
            throw new Error(`Workspace confinement violation: '${trimmed}' is outside authorized workspace '${resolvedRoot}'.`);
        }
    }
    return resolvedCwd;
}

/**
Evaluate an ACP `session/request_permission` prompt against AutoDev's canonical
role contract (unknown-role fail-closed, native file-surface block, shell
enablement, role MCP/tool allowlists, and read-only boundary) so delegated
subagents receive exactly their contracted permissions regardless of provider.
*/
export function resolveAcpPermissionResponse(role: string, request: RequestPermissionRequest): RequestPermissionResponse {
    if (!hasRoleContract(role)) {
        return rejectPermissionResponse(request);
    }
    const contract = roleContract(role);
    const toolName = (request.toolCall.name ?? request.toolCall.title ?? "").trim();
    if (!toolName || isDisabledNativeFileTool(toolName) || isDisabledNativeWebTool(toolName) || isDisabledNativeDelegationTool(toolName)) {
        return rejectPermissionResponse(request);
    }
    if (contract.shell === false && isShellToolName(normalizeToolName(toolName))) {
        return rejectPermissionResponse(request);
    }
    const mcpTool = parseQualifiedMcpTool(toolName);
    let policyToolName = toolName;
    if (!mcpTool && toolName.trimStart().startsWith("mcp__")) {
        return rejectPermissionResponse(request);
    }
    if (mcpTool) {
        const matchingServers = contract.mcp.filter((server) => server === mcpTool.server);
        if (matchingServers.length !== 1) {
            return rejectPermissionResponse(request);
        }
        const server = matchingServers[0]!;
        policyToolName = mcpToolName(server, mcpTool.tool);
        const roleTools = contract.mcpTools;
        const serverAllowlist = roleTools && Object.hasOwn(roleTools, server) ? roleTools[server] : undefined;
        if (Array.isArray(serverAllowlist) && !serverAllowlist.includes(mcpTool.tool)) {
            return rejectPermissionResponse(request);
        }
    }
    if (contract.kind === "orchestrator") {
        const orchestratorDecision = evaluateOrchestratorToolCall({
            toolName: policyToolName,
            toolInput: request.toolCall.rawInput
        });
        if (!orchestratorDecision.allowed) {
            return rejectPermissionResponse(request);
        }
    }
    const isReadOnly = contract.readOnly === true;
    if (isReadOnly) {
        const decision = evaluateReadOnlyToolCall({
            toolName: policyToolName,
            toolInput: request.toolCall.rawInput
        });
        if (!decision.allowed) {
            return rejectPermissionResponse(request);
        }
    }
    const allowOption =
        request.options.find((option) => option.kind === "allow_once") ?? request.options.find((option) => option.kind === "allow_always");
    if (!allowOption) {
        return rejectPermissionResponse(request);
    }
    return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
}

const MAX_PENDING_ACP_MCP_CALLS = 128;

function acpToolCallKey(sessionId: string, toolCallId: string): string {
    return JSON.stringify([sessionId, toolCallId]);
}

/**
An ACP permission prompt can be a partial tool update. Codex announces the
MCP server, tool and arguments on session/update, then requests permission
using only the tool call ID. Recover that identity within the same session
and evaluate it through the canonical role policy.
*/
export function createAcpRoleClient(role: string, name: string): ClientApp {
    const pendingMcpCalls = new Map<string, { name: string; rawInput: unknown }>();

    return new ClientApp({ name })
        .onNotification("session/update", ({ params: { sessionId, update } }) => {
            if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
            const key = acpToolCallKey(sessionId, update.toolCallId);
            if (update.status === "completed" || update.status === "failed") {
                pendingMcpCalls.delete(key);
                return;
            }
            if (update.sessionUpdate === "tool_call_update" && !Object.hasOwn(update, "rawInput")) return;
            const wasTracked = pendingMcpCalls.delete(key);
            if (update._meta?.is_mcp_tool_call !== true && (!wasTracked || update.sessionUpdate !== "tool_call_update")) return;

            const input = update.rawInput;
            if (!isRecord(input) || typeof input.server !== "string" || typeof input.tool !== "string") return;
            const qualifiedName = mcpToolName(input.server, input.tool);
            const parsed = parseQualifiedMcpTool(qualifiedName);
            if (parsed?.server !== input.server || parsed.tool !== input.tool) return;
            pendingMcpCalls.set(key, { name: qualifiedName, rawInput: input.arguments });

            if (pendingMcpCalls.size <= MAX_PENDING_ACP_MCP_CALLS) return;
            const oldest = pendingMcpCalls.keys().next();
            if (!oldest.done) pendingMcpCalls.delete(oldest.value);
        })
        .onRequest("session/request_permission", ({ params }) => {
            if (params._meta?.is_mcp_tool_approval !== true) return Promise.resolve(resolveAcpPermissionResponse(role, params));
            const key = acpToolCallKey(params.sessionId, params.toolCall.toolCallId);
            const announced = pendingMcpCalls.get(key);
            pendingMcpCalls.delete(key);
            const reportedName = (params.toolCall.name ?? params.toolCall.title ?? "").trim();
            if (announced && reportedName !== announced.name && parseQualifiedMcpTool(reportedName)) {
                return Promise.resolve(rejectPermissionResponse(params));
            }
            const toolCall = announced ? { ...params.toolCall, ...announced } : params.toolCall;
            if (!parseQualifiedMcpTool(toolCall.name ?? toolCall.title ?? "")) return Promise.resolve(rejectPermissionResponse(params));
            return Promise.resolve(resolveAcpPermissionResponse(role, { ...params, toolCall }));
        });
}

/**
The installed file an ACP launch spawns, or null when the executor is not
installed. `program` is what is spawned -- the vendor CLI, or the Runtime's
own Node for a Runtime-shipped adapter -- and is absolute once the executor
was found; `command` is only the executor's display name and need not be on
the launch PATH (MiniMax Code and the Claude adapter are package entry
scripts, not PATH binaries).
*/
export function acpExecutorProgram(launch: Pick<AcpProviderLaunchSpec, "program">): string | null {
    return path.isAbsolute(launch.program) && existsSync(launch.program) ? launch.program : null;
}

/**
Wait for the ACP supervisor to exit and report a failed wait as a cleanup
failure against the cause that made the supervisor unusable. The conversion
lives here so the caller's own flow stays free of error plumbing.
*/
async function waitForSupervisorExitOrFail(wait: Promise<number | null>, cause: unknown): Promise<number | null> {
    try {
        return await wait;
    } catch (cleanupError: unknown) {
        throw new AcpSessionCleanupFailure(cleanupError, {
            stage: "transport",
            kind: "rejected",
            error: cause
        });
    }
}

/**
Start the executor and wait until it is running. A child that cannot start
(an executor that is not installed, or not executable) reports that as an
`error` event rather than a throw; waiting for `spawn` turns it into a failed
turn instead of an unhandled event that would take the Runtime down.
*/
async function defaultAcpTransportFactory(
    launch: AcpProviderLaunchSpec,
    receipt?: number,
    diagnostics?: number,
    binding?: ManagedExecutorBinding
): Promise<AcpTransportConnection> {
    const settleUnspawnedReceipt = (reason?: string): void => {
        if (receipt === undefined) return;
        try {
            recordLeaseTransition(receipt, ACP_EXECUTOR_SETTLED);
            appendExecutorDiagnostic(diagnostics, {
                event: "settlement",
                at: new Date().toISOString(),
                outcome: "settled",
                ...(reason !== undefined && { source: "acp" as const, reason })
            });
        } catch (receiptError) {
            throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure("receipt_write_failed"), {
                stage: "transport",
                kind: "rejected",
                error: receiptError
            });
        }
    };
    if (acpExecutorProgram(launch) === null) {
        settleUnspawnedReceipt("executable_not_found");
        throw new ExecutorStartFailure(`ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not installed.`);
    }
    if (receipt === undefined && !binding) {
        const executor = await startExecutor(launch);
        return {
            target: executorStream(executor.child),
            close: executor.close,
            isAlive: executor.isAlive
        };
    }
    // The supervisor holds the original private receipt inode and (for
    // managed Router workers) the immutable Runtime release lease.
    const isManaged = Boolean(process.env.AUTODEV_ROUTER_WORKER_GENERATION && process.send);
    const managedReceipt = binding ? openManagedTurnReceipt(binding.receiptPath, binding.id) : undefined;
    let child: ChildProcess;
    try {
        child = spawn(
            process.execPath,
            [
                path.join(import.meta.dirname, "executor-supervisor.ts"),
                receipt === undefined ? "--no-receipt" : "--receipt",
                diagnostics === undefined ? "--no-diagnostics" : "--diagnostics",
                ...(binding ? ["--managed-receipt"] : [])
            ],
            {
                detached: true,
                stdio: [
                    "pipe",
                    "pipe",
                    "ignore",
                    "ipc",
                    receipt ?? "ignore",
                    isManaged ? 4 : "ignore",
                    diagnostics ?? "ignore",
                    managedReceipt ?? "ignore"
                ]
            }
        );
    } finally {
        if (managedReceipt !== undefined) closeSync(managedReceipt);
    }
    const exited = Promise.withResolvers<number | null>();
    const startup = Promise.withResolvers<{
        started: boolean;
        notStarted?: boolean;
        message?: string;
    }>();
    let cleanupReason: ConstructorParameters<typeof ExecutorCleanupFailure>[0] | undefined;
    const disconnect = () => {
        if (child.connected) child.disconnect();
    };
    const waitForSupervisorExit = async (): Promise<number | null> => {
        try {
            return await rejectAfter(exited.promise, 20_000, () => new ExecutorCleanupFailure("supervisor_exit_timeout"));
        } finally {
            disconnect();
        }
    };
    child.once("exit", (code) => {
        exited.resolve(code);
        startup.resolve({
            started: false,
            message: "ACP supervisor exited before startup acknowledgement."
        });
    });
    child.on("error", () => {
        // A post-spawn IPC error is not process exit evidence. Keep waiting
        // for the detached supervisor's actual exit or bounded timeout.
        startup.resolve({
            started: false,
            message: "ACP supervisor transport failed."
        });
    });
    child.on("message", (message: unknown) => {
        if (!message || typeof message !== "object") return;
        if ("type" in message && message.type === "started") startup.resolve({ started: true });
        if ("type" in message && message.type === "cleanup_failed" && "reason" in message) {
            cleanupReason = ACP_EXECUTOR_FAILURE_REASONS.find((reason) => reason === message.reason);
        }
        if ("type" in message && message.type === "startup_failed") {
            startup.resolve({
                started: false,
                notStarted: "notStarted" in message && message.notStarted === true,
                message: "message" in message && typeof message.message === "string" ? message.message : "ACP executor startup failed."
            });
        }
    });
    try {
        await once(child, "spawn");
    } catch (error) {
        // No supervisor was spawned and its launch gate never received a start
        // request. The Router still owns the original receipt descriptor.
        settleUnspawnedReceipt();
        throw new ExecutorStartFailure("ACP supervisor could not spawn.", {
            cause: error
        });
    }
    const target = executorStream(child);
    let acknowledgement: Awaited<typeof startup.promise>;
    try {
        if (binding) {
            if (!child.pid) throw new Error("Managed ACP supervisor PID unavailable.");
            await binding.registerSupervisor(child.pid);
        }
        await rejectAfter(
            new Promise<void>((resolve, reject) => {
                child.send({ type: "start", launch }, (error) => (error ? reject(error) : resolve()));
            }),
            10_000,
            () => new Error("ACP supervisor start message deadline elapsed.")
        );
        acknowledgement = await rejectAfter(startup.promise, 20_000, () => new Error("ACP supervisor startup acknowledgement deadline elapsed."));
    } catch (error) {
        disconnect();
        // A lost start acknowledgement is not necessarily uncertain cleanup:
        // the supervisor can still settle its gate/executor on IPC disconnect.
        const code = await waitForSupervisorExitOrFail(waitForSupervisorExit(), error);
        if (code === 0) {
            throw new ExecutorStartFailure("ACP supervisor startup failed before prompt submission; executor settled.", { cause: error });
        }
        throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure(cleanupReason ?? "supervisor_exit_unknown"), {
            stage: "transport",
            kind: "rejected",
            error
        });
    }
    if (!acknowledgement.started) {
        disconnect();
        const message = acknowledgement.message ?? "ACP executor startup failed.";
        const error = new Error(message);
        const code = await waitForSupervisorExitOrFail(waitForSupervisorExit(), error);
        // No prompt can have been sent while startup was unacknowledged.
        if (code === 0) {
            throw new ExecutorStartFailure(message);
        }
        throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure(cleanupReason ?? "supervisor_exit_unknown"), {
            stage: "transport",
            kind: "rejected",
            error
        });
    }
    let isRetiring = false;
    let closing: Promise<void> | undefined;
    return {
        target,
        isAlive: () => child.exitCode === null && child.signalCode === null && !isRetiring,
        close: () => {
            isRetiring = true;
            return (closing ??= (async () => {
                try {
                    // Keep IPC connected for the supervisor's fixed diagnostic. A lost
                    // IPC channel still closes its launch gate and starts cleanup.
                    if (child.connected) {
                        try {
                            child.send({ type: "close" }, (error) => {
                                if (error) disconnect();
                            });
                        } catch {
                            disconnect();
                        }
                    }
                    const code = await waitForSupervisorExit();
                    if (code !== 0) throw new ExecutorCleanupFailure(cleanupReason ?? "supervisor_exit_unknown");
                } catch (error: unknown) {
                    // The supervisor can settle after the caller's deadline. A rejected
                    // wait must not permanently cache a stale settlement result.
                    closing = undefined;
                    throw error;
                }
            })());
        }
    };
}

function executorStream(child: ChildProcess): Stream {
    if (!child.stdin || !child.stdout) throw new Error("ACP executor did not open stdio pipes.");
    return ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
}

/**
A Runtime dependency's bin shim, from the dependency tree this module
resolves through -- the installed Runtime's protected closure, never a
configured repository root.
*/
function resolvePackageBinary(packageName: string, name: string, environmentKey: string, environment: NodeJS.ProcessEnv): string {
    const configured = environment[environmentKey]?.trim();
    if (configured) return configured;
    const binDirectory = runtimeBinDirectory(packageName);
    const candidate = binDirectory ? path.join(binDirectory, name) : null;
    if (candidate && existsSync(candidate)) return candidate;
    throw new Error(`${name} binary is not in the Runtime dependency tree; reinstall AutoDev or set ${environmentKey}.`);
}

export function resolveXacpxBinaries(environment: NodeJS.ProcessEnv = process.env): XacpxBinaries {
    return {
        xacpxBin: resolvePackageBinary("@ganglion/xacpx", "xacpx", "AUTODEV_XACPX_BIN", environment),
        acpxBin: resolvePackageBinary("acpx", "acpx", "AUTODEV_ACPX_BIN", environment)
    };
}

function connectAgentAppTarget(client: ClientApp, target: AgentApp): ClientConnection {
    return client.connect(target);
}

function connectStreamTarget(client: ClientApp, target: Stream): ClientConnection {
    return client.connect(target);
}

/**
Confirm the ACP adapter's negotiated session model and reasoning effort before
any task is sent. The launch override prevents inheritance of a stale global
model; the ACP selector catches an adapter that substitutes another model.
*/
function findAcpModelOption(list: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
    return list?.find((candidate) => candidate.id === "model" || candidate.category === "model");
}

function findAcpEffortOption(list: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
    return list?.find((candidate) => candidate.id === "reasoning_effort" || candidate.id === "effort" || candidate.category === "thought_level");
}

function acpOptionValues(candidate: SessionConfigOption | undefined): string[] {
    if (candidate?.type !== "select") return [];
    return candidate.options.flatMap((entry) => ("value" in entry ? [entry.value] : entry.options.map((nested) => nested.value)));
}

function hasAcpOptionValue(candidate: SessionConfigOption | undefined, value: string): boolean {
    return acpOptionValues(candidate).includes(value);
}

/**
The model the provider confirmed for a session.

The provider's own configuration carries it: the model option's current
value is what the adapter says it serves. A transport that publishes no
configuration confirms no model, and the served model stays unknown.
*/
export function confirmedAcpModel(options: readonly SessionConfigOption[] | null | undefined): string | null {
    const option = findAcpModelOption(options);
    if (option?.type !== "select") return null;
    return parseMcodeModelValue(option.currentValue)?.model ?? option.currentValue;
}

/**
MiniMax Code advertises each model as `m:<vendor>:<model id>:v:<variant>`
(`m:minimax:MiniMax-M3.1-Flash:v:thinking`), not by the model id the Router
allocates, and a model it offers without a variant as `m:<vendor>:<model id>:u`.
The value for an allocated model is the one already selected when it names that
model, otherwise its thinking variant, then any variant of it.
*/
function mcodeModelValue(candidate: SessionConfigOption | undefined, model: string, routingProvider: string): string | undefined {
    const current = candidate?.type === "select" ? candidate.currentValue : undefined;
    return selectMcodeModelValue(acpOptionValues(candidate), current, model, routingProvider);
}

function isAcpOptionValueSelected(candidate: SessionConfigOption | undefined, value: string): boolean {
    return candidate?.type === "select" && candidate.currentValue === value;
}

async function confirmAcpSessionAllocation(
    connection: ClientConnection,
    activeSession: ActiveSession,
    launch: AcpProviderLaunchSpec,
    optionsForRequest?: SendRequestOptions
): Promise<string | null> {
    let options = activeSession.newSessionResponse.configOptions;
    // Older transports may omit config options; the documented launch
    // override remains the model input in that case, and no model is
    // confirmed by the provider.
    // A model-API provider's host must confirm the allocated model: the host
    // also serves its own models, so an unconfirmed session could run one.
    const isModelApiTurn = launch.modelApi !== null;
    if (!options && !isModelApiTurn) return null;

    const isRequireModelOption = launch.provider === "codex" || isModelApiTurn;
    const initialModelOption = findAcpModelOption(options);
    const initialEffortOption = findAcpEffortOption(options);

    let desiredModel = launch.model;
    let desiredEffort = launch.reasoningEffort;
    if (launch.provider === "mcode" && (isRequireModelOption || initialModelOption?.type === "select")) {
        const encodedModel = mcodeModelValue(initialModelOption, desiredModel, launch.routingProvider);
        if (encodedModel === undefined) {
            throw new AcpConfigRejected(
                `${launch.routingProvider} ACP cannot select allocated provider-qualified model '${desiredModel}'.`,
                "model_not_offered"
            );
        }
        desiredModel = encodedModel;
    } else if (initialModelOption?.type === "select" && !hasAcpOptionValue(initialModelOption, desiredModel)) {
        // Some ACP adapters (e.g. Antigravity) separate compound Router model ids
        // like `gemini-4-hydrogen-medium` into a base `model` option plus a
        // `thought_level` option.
        const lastDash = desiredModel.lastIndexOf("-");
        if (lastDash > 0 && lastDash < desiredModel.length - 1) {
            const baseModel = desiredModel.slice(0, lastDash);
            const effortSuffix = desiredModel.slice(lastDash + 1);
            if (
                hasAcpOptionValue(initialModelOption, baseModel) &&
                hasAcpOptionValue(initialEffortOption, effortSuffix) &&
                (!desiredEffort || desiredEffort === effortSuffix)
            ) {
                desiredModel = baseModel;
                desiredEffort = effortSuffix;
            }
        }
        // Claude ACP exposes family aliases (`opus`, `sonnet`, `haiku`) rather than
        // full versioned model ids in its `model` select option.
        if (launch.provider === "claude" && !hasAcpOptionValue(initialModelOption, desiredModel)) {
            const alias = claudeModelAlias(desiredModel);
            if (alias && hasAcpOptionValue(initialModelOption, alias)) {
                desiredModel = alias;
            }
        }
    }

    const shouldCheckModel =
        isRequireModelOption || (initialModelOption?.type === "select" && (launch.provider !== "copilot" || launch.model !== COPILOT_DEFAULT_MODEL));
    const shouldCheckEffort = Boolean(desiredEffort && (isRequireModelOption || initialEffortOption?.type === "select"));
    if (!shouldCheckModel && !shouldCheckEffort) return confirmedAcpModel(options);

    const confirm = async (
        label: "model" | "reasoning_effort",
        findOption: (list: readonly SessionConfigOption[] | null | undefined) => SessionConfigOption | undefined,
        desired: string,
        currentOptions: SessionConfigOption[] | null | undefined
    ): Promise<SessionConfigOption[] | null | undefined> => {
        const option = findOption(currentOptions);

        if (isAcpOptionValueSelected(option, desired)) return currentOptions;
        const setting = label === "model" ? "model" : "effort";
        if (!option || !hasAcpOptionValue(option, desired)) {
            throw new AcpConfigRejected(`${launch.provider} ACP cannot select allocated ${label} '${desired}'.`, `${setting}_not_offered`);
        }
        const response = await connection.agent.request(
            AGENT_METHODS.session_set_config_option,
            {
                sessionId: activeSession.sessionId,
                configId: option.id,
                value: desired
            },
            optionsForRequest
        );
        const updatedOptions = response.configOptions;
        if (!isAcpOptionValueSelected(findOption(updatedOptions), desired)) {
            throw new AcpConfigRejected(`${launch.provider} ACP did not confirm allocated ${label} '${desired}'.`, `${setting}_not_confirmed`);
        }
        return updatedOptions;
    };

    if (shouldCheckModel) {
        options = await confirm("model", findAcpModelOption, desiredModel, options);
    }
    if (shouldCheckEffort && desiredEffort) {
        options = await confirm("reasoning_effort", findAcpEffortOption, desiredEffort, options);
    }
    // Changing effort must not silently change the model.
    if (shouldCheckModel) {
        const model = findAcpModelOption(options);
        if (model?.type !== "select" || model.currentValue !== desiredModel) {
            throw new AcpConfigRejected(`${launch.provider} ACP changed the allocated model during configuration.`, "model_changed");
        }
    }
    return confirmedAcpModel(options);
}

/** Read-only ACP auth capability. An explicit unauthenticated verdict is
a pre-task rejection; unknown, unsupported and failed probes are not.
Keep probing bounded independently of the provider's implementation.
*/
async function verifyAcpAuthentication(connection: ClientConnection, capabilities: unknown, startupSignal: AbortSignal): Promise<void> {
    if (!isRecord(capabilities) || !isRecord(capabilities.auth) || !isRecord(capabilities.auth.status)) return;
    let status: unknown;
    try {
        status = await connection.agent.request(
            "auth/status",
            {},
            {
                cancellationSignal: AbortSignal.any([startupSignal, AbortSignal.timeout(7000)]),
                stopWaitingOnCancel: true
            }
        );
    } catch (error) {
        startupSignal.throwIfAborted();
        if (error instanceof RequestError && error.code === RequestError.authRequired().code) throw error;
        // A failed status probe is not evidence that the user is logged out.
        return;
    }
    if (isRecord(status) && status.state === "unauthenticated") throw RequestError.authRequired();
}

/**
Dispose only local SDK resources; this is not executor settlement.
*/
function disposeAcpClient(connection: ClientConnection | undefined, activeSession?: ActiveSession, cause?: unknown): unknown {
    let sdkFailure: unknown;
    try {
        activeSession?.dispose();
    } catch (error) {
        sdkFailure = error;
    }
    try {
        connection?.close(cause);
    } catch (error) {
        sdkFailure ??= error;
    }
    return sdkFailure;
}

/** The owned transport's settlement is the cleanup authority. Never allow
a local SDK close exception to skip or override verified process cleanup. */
async function disposeAcpTransport(
    transport: AcpTransportConnection,
    connection: ClientConnection | undefined,
    activeSession?: ActiveSession,
    cause?: unknown
): Promise<void> {
    const sdkFailure = disposeAcpClient(connection, activeSession, cause);
    if (transport.close) {
        await transport.close();
    } else if (sdkFailure !== undefined) {
        // In-memory SDK transports have no independent executor close hook.
        throw sdkFailure;
    }
}

async function connectLiveAcpSession(
    request: PlanSessionRequest,
    launch: AcpProviderLaunchSpec,
    acpTransportFactory: AcpTransportFactory,
    ticket?: ExecutorTicket,
    signal?: AbortSignal,
    observe: (summary: string) => void = () => {},
    binding?: ManagedExecutorBinding
): Promise<LiveAcpSessionHandle> {
    let transport: AcpTransportConnection;
    try {
        transport = await acpTransportFactory(launch, ticket?.receipt, ticket?.diagnostics, binding);
    } catch (error) {
        const isSettledRejection = error instanceof ExecutorStartFailure;
        const isCleanupFailure = error instanceof AcpSessionCleanupFailure || error instanceof ExecutorCleanupFailure;
        let cleanup: "verified" | "failed" | "unverified" = "unverified";
        let failureClass: string | null = signal?.aborted ? "cancelled" : null;
        if (isCleanupFailure) {
            cleanup = "failed";
            failureClass = "cleanup_failed";
        } else if (isSettledRejection) {
            cleanup = "verified";
            failureClass ??= "unavailable";
        }
        recordXacpxStartupAttempt({
            provider: launch.routingProvider,
            model: launch.model,
            sessionId: request.sessionId,
            stage: "transport",
            failureClass,
            cleanup,
            fallback: isSettledRejection && !signal?.aborted ? "eligible" : "not_eligible"
        });
        if (isSettledRejection) {
            throw new AcpStartupRejected(error.message, null, "", "unavailable");
        }
        throw error;
    }
    let connection: ClientConnection | undefined;
    let stage: AcpStartupStage = "initialize";
    // Keep cooperative cancellation during negotiation, but stop waiting for
    // an adapter that never answers. Closing the transport below is still
    // required; the SDK cancellation is not evidence of executor settlement.
    const cancellation = new AbortController();
    let cancelDeadline: NodeJS.Timeout | undefined;
    const onAbort = () => {
        cancelDeadline = setTimeout(() => cancellation.abort(signal?.reason), ACP_CANCEL_GRACE_MS);
        cancelDeadline.unref();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const startupSignal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(ACP_STARTUP_TIMEOUT_MS)]);
    const optionsForRequest = {
        cancellationSignal: startupSignal,
        stopWaitingOnCancel: true
    };
    try {
        const client = createAcpRoleClient(request.role, `autodev-xacpx-${launch.provider}`);
        connection = "builder" in transport.target ? connectAgentAppTarget(client, transport.target) : connectStreamTarget(client, transport.target);
        observe("ACP initialize; awaiting adapter handshake");
        const initialized = await connection.agent.request(
            AGENT_METHODS.initialize,
            {
                protocolVersion: PROTOCOL_VERSION,
                // The compaction contract is the one session capability the
                // Runtime consumes: an agent that supports it reports every
                // context compaction it runs, and the Runtime publishes what
                // the agent reported. An agent that does not implement it is
                // unaffected by the advertisement.
                clientCapabilities: { session: { compaction: {} } }
            },
            optionsForRequest
        );
        signal?.throwIfAborted();
        stage = "auth_status";
        observe("ACP authentication capability check");
        await verifyAcpAuthentication(connection, initialized.agentCapabilities, startupSignal);
        signal?.throwIfAborted();
        startupSignal.throwIfAborted();
        stage = "session_new";
        observe("ACP session/new; awaiting provider and MCP initialization");
        const activeSession = await connection.agent
            .buildSession({
                cwd: launch.cwd,
                mcpServers: [...launch.acpMcpServers]
            })
            .start(optionsForRequest);
        signal?.throwIfAborted();
        startupSignal.throwIfAborted();
        stage = "configuration";
        observe("ACP session configuration; verifying allocated model and effort");
        const servedModel = await confirmAcpSessionAllocation(connection, activeSession, launch, optionsForRequest);
        signal?.throwIfAborted();
        startupSignal.throwIfAborted();
        return {
            transport,
            ...(binding && { executorId: binding.id }),
            connection,
            activeSession,
            acpSessionId: activeSession.sessionId,
            compactions: new AcpCompactionCollector(),
            servedModel,
            systemPrompt: launch.systemPrompt,
            injectSystemPromptOnFirstTurn: launch.isolation.systemPromptInjection === "initial_turn",
            promptSent: false
        };
    } catch (error) {
        const kind: AcpStartupFailureKind = signal?.aborted ? "cancelled" : startupSignal.aborted ? "deadline" : "rejected";
        observe(`ACP startup ${kind} at ${stage}; verifying executor cleanup`);
        try {
            await disposeAcpTransport(transport, connection, undefined, error);
        } catch (cleanupError) {
            recordXacpxStartupAttempt({
                provider: launch.routingProvider,
                model: launch.model,
                sessionId: request.sessionId,
                stage,
                failureClass: "cleanup_failed",
                cleanup: "failed",
                fallback: "not_eligible"
            });
            throw new AcpSessionCleanupFailure(cleanupError, { stage, kind, error });
        }
        // A startup deadline before prompt submission with verified cleanup
        // is a safe pre-work rejection, not an uncertain or replayed turn.
        if (kind === "deadline") {
            recordXacpxStartupAttempt({
                provider: launch.routingProvider,
                model: launch.model,
                sessionId: request.sessionId,
                stage,
                failureClass: "timeout",
                cleanup: "verified",
                fallback: "eligible"
            });
            throw new AcpStartupRejected(`ACP startup deadline elapsed at ${stage}; executor settled.`, null, "", "timeout");
        }
        // The task has not been submitted and transport cleanup is verified.
        // Any non-cancelled pre-prompt startup failure (classified or generic)
        // is a safe pre-work rejection eligible for provider fallback.
        const detail = acpErrorDetail(error);
        const diagnostic = classifyAcpError(launch.provider, error, launch.routingProvider);
        const isClassifiedRetryable = Boolean(diagnostic && (diagnostic.failureClass || diagnostic.limit));
        const isPrePromptFallback = kind !== "cancelled";
        const effectiveFailureClass = kind === "cancelled" ? "cancelled" : (diagnostic?.failureClass ?? (isPrePromptFallback ? "unavailable" : null));
        recordXacpxStartupAttempt({
            provider: launch.routingProvider,
            model: launch.model,
            sessionId: request.sessionId,
            stage,
            failureClass: effectiveFailureClass,
            cleanup: "verified",
            fallback: isPrePromptFallback ? "eligible" : "not_eligible",
            ...(error instanceof AcpConfigRejected && { configurationReason: error.reason })
        });
        if (isClassifiedRetryable && diagnostic) {
            throw new AcpStartupRejected(detail, diagnostic.limit, diagnostic.partialOutput, diagnostic.failureClass);
        }
        if (isPrePromptFallback) {
            throw new AcpStartupRejected(`ACP startup failed at ${stage}; executor settled: ${detail}`, null, "", "unavailable");
        }
        throw error;
    } finally {
        clearTimeout(cancelDeadline);
        signal?.removeEventListener("abort", onAbort);
    }
}

async function closeLiveAcpSession(live: LiveAcpSessionHandle): Promise<void> {
    // Agent may already have closed the session or not implement session/close;
    // a rejection or a missed deadline both proceed to local disposal.
    try {
        // Calling an already closed SDK connection can throw synchronously.
        // Regardless of its close acknowledgement, settle the owning executor.
        await didSettleWithin(
            (async () => {
                await live.connection.agent.request(AGENT_METHODS.session_close, {
                    sessionId: live.acpSessionId
                });
            })(),
            2000
        );
    } finally {
        await disposeAcpTransport(live.transport, live.connection, live.activeSession);
    }
}

/**
In-memory registry pinning each session to its chosen provider and enforcing
role/provider eligibility boundaries.

Eligibility is a capability question, never a transport question: a provider
serves a role when its transport can reach that role's MCP surface, and the
orchestrator tier additionally requires the canonical XACPX delegation path.
*/
export class XacpxSessionManager {
    private readonly pins = new Map<string, PinnedSessionRecord>();
    private readonly liveSessions = new Map<string, LiveAcpSessionHandle>();
    private readonly opencliSessions = new Map<string, LiveOpencliSessionHandle>();
    private readonly policy: RoutingPolicy;
    private readonly eventSink: XacpxTurnEventSink | null;
    private readonly acpTransportFactory: AcpTransportFactory;
    private readonly opencliRunner: OpencliRunner;
    private readonly opencliReconciler: (executionId: string, options?: { readonly cancel?: boolean }) => Promise<OpencliExecutionLookupResult>;
    private readonly pinLedger: AcpPinLedgerPublisher | null;
    private readonly closingSessions = new Map<string, Promise<boolean>>();
    private readonly activeTurns = new Map<string, ActiveTurn>();
    private readonly uncertainCoordinatorCleanup = new Set<string>();
    private readonly uncertainWorkerCleanup = new Map<string, string>();
    private readonly recoveryTicketFactories = new Map<
        string,
        (attribution: Omit<ExecutorAttribution, "taskId">, executionId?: string) => ExecutorTicket
    >();

    /**
  The client surface each session was started from, kept for the life of the
  session so a delegated child inherits the surface of the session that
  delegated it.
  */
    private readonly clientSurfaces = new Map<string, ClientSurface>();

    private readonly activityTracker: AgentActivityTracker;

    constructor(options?: {
        readonly policy?: RoutingPolicy;
        readonly eventSink?: XacpxTurnEventSink | null;
        readonly acpTransportFactory?: AcpTransportFactory;
        readonly opencliRunner?: OpencliRunner;
        readonly opencliReconciler?: (executionId: string, options?: { readonly cancel?: boolean }) => Promise<OpencliExecutionLookupResult>;
        readonly pinLedger?: AcpPinLedgerPublisher | null;
        readonly activityTracker?: AgentActivityTracker;
    }) {
        this.policy = options?.policy ?? ROUTING_POLICY;
        this.eventSink = options?.eventSink ?? null;
        this.acpTransportFactory = options?.acpTransportFactory ?? defaultAcpTransportFactory;
        this.opencliRunner = options?.opencliRunner ?? runOpencliRoleTurn;
        this.opencliReconciler =
            options?.opencliReconciler ??
            ((executionId, reconcileOptions) => (reconcileOptions?.cancel ? cancelOpencliRoleTurn(executionId) : queryOpencliRoleTurn(executionId)));
        this.pinLedger = options?.pinLedger ?? null;
        this.activityTracker = options?.activityTracker ?? agentActivity;
    }

    private recoveryTicket(
        session: PinnedSessionRecord,
        transport: ExecutorAttribution["transport"],
        executionId?: string
    ): ExecutorTicket | undefined {
        return session.parentSessionId
            ? this.recoveryTicketFactories.get(session.parentSessionId)?.(
                  {
                      workerSession: session.sessionId,
                      role: session.role,
                      provider: session.provider,
                      model: session.model,
                      transport
                  },
                  executionId
              )
            : undefined;
    }

    private settleRecoveryTicket(ticket: ExecutorTicket | undefined, source?: "acp" | "opencli", reason?: string): void {
        if (!ticket) return;
        recordLeaseTransition(ticket.receipt, ACP_EXECUTOR_SETTLED);
        appendExecutorDiagnostic(ticket.diagnostics, {
            event: "settlement",
            at: new Date().toISOString(),
            outcome: "settled",
            ...(source !== undefined && { source }),
            ...(reason !== undefined && { reason })
        });
    }

    private closeRecoveryTicket(ticket: ExecutorTicket | undefined): void {
        if (!ticket) return;
        try {
            closeSync(ticket.receipt);
        } finally {
            if (ticket.diagnostics !== undefined) closeSync(ticket.diagnostics);
        }
    }

    /**
    Withdraw a role binding challenge no conversation presented.

    A challenge is a single-use grant to bind one conversation to one role. A
    turn that ends without a conversation presenting it leaves that grant
    behind, where a later conversation could still present it. The store drops
    it; a challenge that was presented keeps the binding it produced.
    */
    private withdrawUnpresentedRoleBinding(plan: SessionDispatchPlan, environment: NodeJS.ProcessEnv): void {
        if (plan.kind !== "opencli") return;
        const binding = plan.task.roleBinding;
        if (!binding) return;
        try {
            const roles = createChatgptConversationRoleStore(operatorCodexHome(environment));
            if (roles.presentedBy(binding.id) === null) roles.withdraw(binding.id);
        } catch {
            // A challenge that cannot be withdrawn expires on its own, and
            // only a presentation can ever turn one into a binding.
        }
    }

    /**
    Report the phases the browser service observed while a turn runs.

    The browser service owns the only evidence of what the site did, so the
    task reads it from there while the turn is still in flight. Without this a
    turn that never reaches the site looks exactly like one that is waiting for
    it: the timeline showed "awaiting provider" for the whole of a turn that
    had already been refused.
    */
    private watchOpencliProgress(sessionId: string, executionId: string | undefined, signal: AbortSignal): { stop(): void } {
        if (!executionId) return { stop: () => {} };
        const seen = new Set<string>();
        const timer = setInterval(() => {
            void this.readOpencliProgress(sessionId, executionId, seen).catch(() => undefined);
        }, 2000);
        timer.unref?.();
        const stop = (): void => {
            clearInterval(timer);
            signal.removeEventListener("abort", stop);
        };
        signal.addEventListener("abort", stop, { once: true });
        return { stop };
    }

    /**
    Read the phases the browser service has recorded so far and report the
    ones the task has not seen. A reading that cannot be taken is not a
    failure: the next one reports the phases it missed.
    */
    private async readOpencliProgress(sessionId: string, executionId: string, seen: Set<string>): Promise<void> {
        const lookup = await this.opencliReconciler(executionId);
        if (lookup.status !== "found") return;
        const diagnostics = lookup.execution.diagnostics ?? [];
        for (const diagnostic of diagnostics) {
            const key = `${diagnostic.phase}@${diagnostic.at}`;
            if (seen.has(key)) continue;
            seen.add(key);
            this.reportTurnProgress(sessionId, `OpenCLI ${diagnostic.phase.replaceAll("_", " ")}`);
        }
    }

    /**
    Name the provider attempt that failed, and what the operator can do about
    it. A readiness refusal names the part of the browser path that refused
    and the action that resolves it, so the timeline says what to do, not
    only what went wrong.
    */
    private reportProviderFailure(sessionId: string, session: PinnedSessionRecord, error: unknown): void {
        const failureCode = error instanceof OpencliCommandError ? error.code : "unknown";
        const readiness = classifyOpencliFailure(error);
        const remedy = readiness ? ` (${readiness.dimension}: ${readiness.remedy})` : "";
        this.reportTurnProgress(
            sessionId,
            `Provider attempt ${session.provider}/${session.model} failed: ${failureCode} — ${errorMessage(error)}${remedy}`
        );
    }

    private reportTurnProgress(sessionId: string, summary: string, isProviderUpdate = false): void {
        const turn = this.activeTurns.get(sessionId);
        if (!turn) return;
        const now = Date.now();
        const progress = { at: new Date(now).toISOString(), summary };
        turn.progress = progress;
        const firstProviderUpdate = isProviderUpdate && !turn.observedProviderUpdate;
        turn.observedProviderUpdate = isProviderUpdate;
        if (isProviderUpdate) this.activityTracker.touch(sessionId, { timestamp: now });
        // Stream chunks can be numerous: keep latest evidence in memory but
        // checkpoint only bounded samples; phase transitions are always recorded.
        if (isProviderUpdate && !firstProviderUpdate && now - turn.lastReportedAt < PROGRESS_REPORT_INTERVAL_MS) return;
        turn.lastReportedAt = now;
        turn.onProgress?.(progress);
    }

    /**
  Whether a turn on this session has to start its executor: no live ACP
  session holds it and no OpenCLI conversation continues it.
  */
    private startsExecutor(sessionId: string): boolean {
        return !this.liveSessions.has(sessionId) && !this.opencliSessions.get(sessionId)?.conversationId;
    }

    /**
  The client surface a session was started from.

  A session keeps the surface it was first observed with: the caller's own
  ingress observation, else the surface of the session that delegated it,
  else the client namespace AutoDev gave the coordinator that owns it. A
  session with no source-confirmed surface stays unobserved; the provider
  that serves it never names the client.
  */
    private resolveClientSurface(sessionId: string, parentSessionId: string | null, observed: ClientSurface | null): ClientSurface | null {
        const known = this.clientSurfaces.get(sessionId);
        if (known) return known;
        const inherited = parentSessionId ? (this.clientSurfaces.get(parentSessionId) ?? clientSurfaceFromCoordinatorSession(parentSessionId)) : null;
        const surface = observed ?? inherited;
        if (surface) this.clientSurfaces.set(sessionId, surface);
        return surface ?? null;
    }

    /**
  The activity record's attribution for one session turn.

  A delegated child is tagged with the session that delegated it, so the
  parent can be seen waiting for its children, and its origin names the
  delegation rather than the transport: a child serves the session that
  spawned it whichever transport runs the turn.
  */
    private sessionAttribution(
        session: PinnedSessionRecord,
        transport: "acp" | "opencli",
        clientSurface: ClientSurface | null
    ): {
        readonly kind: string;
        readonly tag: string | null;
        readonly origin: string;
        readonly workspace: string;
        readonly sessionId: string;
        readonly provider: string;
        readonly model: string;
        readonly role: string;
        readonly clientSurface: ClientSurface | null;
    } {
        return {
            kind: "session",
            tag: session.parentSessionId,
            origin: session.parentSessionId ? "subagent" : transport,
            workspace: path.basename(session.cwd),
            sessionId: session.sessionId,
            provider: session.provider,
            model: session.model,
            role: session.role,
            clientSurface
        };
    }

    /**
  The turn started: the session is serving work now.
  */
    private beginSessionActivity(
        session: PinnedSessionRecord,
        transport: "acp" | "opencli",
        turnId: string,
        clientSurface: ClientSurface | null
    ): void {
        this.activityTracker.beginRequest(session.sessionId, {
            ...this.sessionAttribution(session, transport, clientSurface),
            requestId: turnId
        });
    }

    /**
  The turn ended. A session that stays pinned waits for the next turn of the
  client that started it, and a session whose children are still running waits
  for them instead; a failed turn ends the session's activity.
  */
    private endSessionActivity(session: PinnedSessionRecord, turnId: string, outcome: "success" | "failure"): void {
        if (outcome === "failure") {
            this.activityTracker.endRequest(session.sessionId, {
                requestId: turnId,
                outcome: "failure"
            });
            return;
        }
        const waitingForChildren = this.activityTracker.hasLiveChildren(session.sessionId);
        this.activityTracker.endRequest(session.sessionId, {
            requestId: turnId,
            // The session is pinned and alive: it waits for the next turn of the
            // client that started it, or for the children it delegated to.
            inputRequired: !waitingForChildren,
            hasActiveSubagents: waitingForChildren
        });
    }

    /**
  The session is closed: it is no longer live.
  */
    private finishSessionActivity(sessionId: string): void {
        this.activityTracker.finish(sessionId, {
            requestId: `closed:${sessionId}`
        });
    }

    private async executeTurnOnce(
        request: PlanSessionRequest,
        environment: NodeJS.ProcessEnv,
        signal: AbortSignal | undefined,
        excluded: ExcludedCandidates,
        isProvisional: boolean
    ): Promise<SessionTurnResult> {
        if (signal?.aborted) {
            throw new Error("Session turn cancelled before dispatch.");
        }
        // A turn that must start the session's executor is a launch attempt:
        // the first turn of a session, or one whose executor is gone.
        const launchKind = this.startsExecutor(request.sessionId) ? (request.parentSessionId ? "child" : "root") : null;
        const recordLaunch = (stage: AgentLaunchStage, session?: PinnedSessionRecord): void => {
            if (!launchKind) return;
            recordAgentLaunchStage({
                kind: launchKind,
                stage,
                role: session?.role ?? request.role,
                workspace: path.basename(session?.cwd ?? request.cwd),
                provider: session?.provider,
                model: session?.model,
                ...(stage === "rejected" && { reason: "dispatch_refused" })
            });
        };
        recordLaunch("attempted");
        let plan: SessionDispatchPlan;
        try {
            plan = this.planDispatch(request, environment, excluded);
        } catch (error) {
            if (isProvisional) this.clearPinnedSession(request.sessionId);
            recordLaunch("rejected");
            throw error;
        }
        // Every provider attempt is named in the task's timeline: which
        // provider served the turn, and which one refused it and why.
        this.reportTurnProgress(request.sessionId, `Provider attempt: ${plan.session.provider}/${plan.session.model}`);
        let lease: ManagedTurnLease;
        try {
            lease = await this.policy.reserveManagedTurn(
                plan.session,
                plan.session.sessionId,
                plan.session.parentSessionId ?? plan.session.sessionId,
                plan.kind
            );
        } catch (error) {
            if (isProvisional) this.clearPinnedSession(request.sessionId);
            recordLaunch("rejected", plan.session);
            // The turn never reached the site, so no conversation can present
            // the challenge this plan issued.
            this.withdrawUnpresentedRoleBinding(plan, environment);
            throw managedTurnAllocationFailure(plan.session, error, isProvisional);
        }
        let isSettled = true;
        try {
            if (signal?.aborted || this.pins.get(request.sessionId) !== plan.session || this.closingSessions.has(request.sessionId)) {
                if (isProvisional) this.clearPinnedSession(request.sessionId);
                throw new Error("Session turn cancelled or closed before dispatch.");
            }
            return await this.executeAdmittedTurn(request, plan, signal, isProvisional, recordLaunch, lease);
        } catch (error) {
            isSettled = !(error instanceof AcpSessionCleanupFailure) && !this.opencliSessions.get(request.sessionId)?.cleanupUncertain;
            throw error;
        } finally {
            // A challenge no conversation presented is a grant nobody used: a
            // turn that was refused, cancelled or served by another provider
            // leaves it behind, and a later conversation could still present
            // it. The turn that issued it withdraws it when it settles.
            this.withdrawUnpresentedRoleBinding(plan, environment);
            // Unknown cleanup retains the reservation, including after
            // generation retirement. A lost release response is not a retry.
            try {
                await lease.release(isSettled);
            } catch {
                writeErrorLine("Managed turn admission release failed.");
            }
        }
    }

    private async executeAdmittedTurn(
        request: PlanSessionRequest,
        plan: SessionDispatchPlan,
        signal: AbortSignal | undefined,
        isProvisional: boolean,
        recordLaunch: (stage: AgentLaunchStage, session?: PinnedSessionRecord) => void,
        lease: ManagedTurnLease
    ): Promise<SessionTurnResult> {
        recordLaunch("admitted", plan.session);
        this.reportTurnProgress(request.sessionId, "Turn admitted; preparing executor");
        const clientSurface = this.resolveClientSurface(plan.session.sessionId, plan.session.parentSessionId, request.clientSurface ?? null);
        const turn = {
            turnId: randomUUID(),
            sessionId: plan.session.sessionId,
            parentSessionId: plan.session.parentSessionId,
            provider: plan.session.provider,
            model: plan.session.model,
            role: plan.session.role,
            cwd: plan.session.cwd,
            transport: plan.kind,
            clientSurface,
            allocation: plan.allocation
        } as const;
        this.beginSessionActivity(plan.session, plan.kind, turn.turnId, clientSurface);
        this.eventSink?.emit({ ...turn, type: "turn_started" });
        let isOpencliCancelled = false;
        let isExecutorStarted = false;
        let opencli: LiveOpencliSessionHandle | undefined;
        if (plan.kind === "opencli") {
            opencli = this.opencliSessions.get(request.sessionId) ?? {
                repository: plan.task.repository ?? "",
                conversationId: null,
                active: null,
                uncertain: false,
                cleanupUncertain: false
            };
            this.opencliSessions.set(request.sessionId, opencli);
        }
        try {
            signal?.throwIfAborted();
            if (opencli && plan.kind === "opencli") {
                const controller = new AbortController();
                const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
                opencli.active = { controller, settled };
                const abort = (): void => controller.abort();
                signal?.addEventListener("abort", abort, { once: true });
                let result: OpencliRunResult;
                let ticket: ExecutorTicket | undefined;
                let isRunnerInvoked = false;
                let isTicketSettled = false;
                let isReleaseProvisionalPin = false;
                isExecutorStarted = true;
                recordLaunch("started", plan.session);
                try {
                    ticket = this.recoveryTicket(plan.session, "opencli", lease.id);
                    this.reportTurnProgress(request.sessionId, "OpenCLI request submitted; awaiting provider");
                    isRunnerInvoked = true;
                    const taskWithExecutionId: OpencliRoleTaskSpec = { ...plan.task, executionId: lease.id };
                    const progressWatch = this.watchOpencliProgress(request.sessionId, taskWithExecutionId.executionId, controller.signal);
                    try {
                        result = await this.opencliRunner(taskWithExecutionId, controller.signal);
                    } finally {
                        progressWatch.stop();
                    }
                    // Once opencliRunner resolves, the subprocess has exited and settled.
                    // Validate the response after recording settlement so response-shape
                    // errors do not misclassify a settled execution as uncertain cleanup.
                    this.settleRecoveryTicket(ticket, "opencli", "completed");
                    isTicketSettled = true;
                    this.reportTurnProgress(request.sessionId, "OpenCLI response received; settling turn");
                    if (controller.signal.aborted) {
                        throw new Error("OpenCLI turn cancelled.");
                    }
                    if (
                        result.exitCode !== 0 ||
                        typeof result.conversationId !== "string" ||
                        !SAFE_CONVERSATION_ID.test(result.conversationId) ||
                        (opencli.conversationId !== null && result.conversationId !== opencli.conversationId)
                    ) {
                        throw new Error("OpenCLI response does not match the pinned conversation.");
                    }
                    opencli.conversationId = result.conversationId;
                    this.pinLedger?.recordOpencliConversation(request.sessionId, result.conversationId);
                } catch (error) {
                    isOpencliCancelled = controller.signal.aborted;
                    this.reportProviderFailure(request.sessionId, plan.session, error);
                    if (isTicketSettled) {
                        // Subprocess settlement was already recorded durably, so executor
                        // cleanup is verified. Mark conversation outcome uncertain so
                        // follow-up turns never replay on a mismatched/cancelled chat.
                        opencli.uncertain = true;
                    } else if (!isRunnerInvoked || error instanceof OpencliRoleTurnRejected) {
                        // The local owner or authenticated service definitively refused
                        // admission. There is no remote turn to cancel or reconcile.
                        isExecutorStarted = false;
                        // The refusal settles the outcome, so the session is not pinned to
                        // this provider: another candidate may serve the request.
                        try {
                            this.settleRecoveryTicket(
                                ticket,
                                "opencli",
                                error instanceof OpencliRoleTurnRejected
                                    ? (error.settlementReason ?? "rejected_before_start")
                                    : "rejected_before_start"
                            );
                            isTicketSettled = true;
                            isReleaseProvisionalPin = isProvisional;
                        } catch (settlementError) {
                            opencli.uncertain = true;
                            opencli.cleanupUncertain = true;
                            throw settlementError;
                        }
                    } else if (error instanceof OpencliCommandError && error.settled === true) {
                        // Authoritative settlement from the OpenCLI browser owner: the
                        // subprocess exited cleanly, so task failure is separate from
                        // executor cleanup and does not quarantine the coordinator.
                        const failureLimit = classifyCliLimit(error.message);
                        const opencliFailureClass = turnFailureClass("upstream_error", failureLimit);
                        const canReleasePin = isProvisional && opencli.conversationId === null && isSafeRejectionFailureClass(opencliFailureClass);
                        if (!canReleasePin) opencli.uncertain = true;
                        try {
                            this.settleRecoveryTicket(
                                ticket,
                                "opencli",
                                error.settlementReason ?? (isOpencliCancelled ? "cancelled" : "provider_failed")
                            );
                            isTicketSettled = true;
                            isReleaseProvisionalPin = canReleasePin;
                        } catch (settlementError) {
                            opencli.uncertain = true;
                            opencli.cleanupUncertain = true;
                            throw settlementError;
                        }
                    } else {
                        opencli.uncertain = true;
                        opencli.cleanupUncertain = true;
                    }
                    throw error;
                } finally {
                    this.closeRecoveryTicket(ticket);
                    signal?.removeEventListener("abort", abort);
                    opencli.active = null;
                    // A provisional pin is removable only after this attempt's
                    // verified settlement and active handle release.
                    if (isReleaseProvisionalPin) this.clearPinnedSession(request.sessionId);
                    settle();
                }
                COOLDOWNS.clearAfterSuccess(plan.session.provider, plan.session.model);
                recordLaunch("succeeded", plan.session);
                this.endSessionActivity(plan.session, turn.turnId, "success");
                this.eventSink?.emit({
                    ...turn,
                    type: "turn_completed",
                    stopReason: "end_turn",
                    usage: null,
                    phases: result.phases,
                    // The browser-backed transport confirms no model: it runs
                    // the conversation the operator's own session carries.
                    servedModel: null
                });
                return {
                    session: plan.session,
                    kind: "opencli",
                    outputText: result.outputText,
                    stopReason: "end_turn",
                    acpSessionId: null,
                    conversationId: result.conversationId
                };
            }
            if (plan.kind !== "acp") throw new Error("Missing OpenCLI session state.");

            let handle = this.liveSessions.get(request.sessionId);
            if (handle && !handle.executorId && lease.bindExecutor) throw new Error("Persistent ACP executor has no managed settlement identity.");
            const binding = await lease.bindExecutor?.(handle?.executorId);
            if (!handle) {
                this.reportTurnProgress(request.sessionId, "Starting ACP executor and negotiating session");
                const ticket = this.recoveryTicket(plan.session, "acp");
                try {
                    handle = await connectLiveAcpSession(
                        request,
                        plan.launch,
                        this.acpTransportFactory,
                        ticket,
                        signal,
                        (summary) => this.reportTurnProgress(request.sessionId, summary),
                        binding
                    );
                } finally {
                    this.closeRecoveryTicket(ticket);
                }
                if (signal?.aborted) {
                    try {
                        await closeLiveAcpSession(handle);
                    } catch (error) {
                        throw new AcpSessionCleanupFailure(error);
                    }
                    signal.throwIfAborted();
                }
                this.liveSessions.set(request.sessionId, handle);
                this.pinLedger?.recordAcpSession(request.sessionId, handle.acpSessionId, handle.servedModel);
            }
            isExecutorStarted = true;
            recordLaunch("started", plan.session);

            signal?.throwIfAborted();
            const activeHandle = handle;
            let cancelDeadline: NodeJS.Timeout | undefined;
            const onAbort = (): void => {
                this.reportTurnProgress(request.sessionId, "Cancellation requested; awaiting executor settlement");
                void this.cancelTransport(request.sessionId).catch(() => undefined);
                // Cooperative ACP cancellation is preferred. If the provider never
                // acknowledges it, close the SDK connection to reject pending reads
                // and let the existing supervised cleanup verify executor settlement.
                cancelDeadline = setTimeout(() => {
                    activeHandle.connection.close(new Error("ACP cancellation acknowledgement deadline elapsed."));
                }, ACP_CANCEL_GRACE_MS);
                cancelDeadline.unref();
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            let promptResponse: Awaited<ReturnType<ActiveSession["prompt"]>>;
            let outputText: string;
            const turnPrompt =
                !handle.promptSent && handle.injectSystemPromptOnFirstTurn && handle.systemPrompt.trim().length > 0
                    ? `<system_instructions>\n${handle.systemPrompt.trim()}\n</system_instructions>\n\n${request.promptOrTask}`
                    : request.promptOrTask;
            handle.promptSent = true;
            try {
                this.reportTurnProgress(request.sessionId, "ACP prompt submitted; awaiting provider");
                [promptResponse, outputText] = await Promise.all([
                    handle.activeSession.prompt(turnPrompt),
                    readAcpTurnText(
                        handle.activeSession,
                        (summary) => {
                            if (!signal?.aborted) this.reportTurnProgress(request.sessionId, summary, true);
                        },
                        (update) => {
                            const observation = activeHandle.compactions.observe(update);
                            if (!observation) return;
                            this.eventSink?.emit({
                                ...turn,
                                type: "turn_compaction",
                                compaction: observation
                            });
                        }
                    )
                ]);
                this.reportTurnProgress(request.sessionId, "ACP response received; settling turn");
            } finally {
                clearTimeout(cancelDeadline);
                signal?.removeEventListener("abort", onAbort);
            }
            verifyAcpTurnCompletion(acpPlanExecutor(plan), promptResponse.stopReason, outputText, signal, plan.session.provider);
            COOLDOWNS.clearAfterSuccess(plan.session.provider, plan.session.model);
            recordLaunch("succeeded", plan.session);
            this.endSessionActivity(plan.session, turn.turnId, "success");
            this.eventSink?.emit({
                ...turn,
                type: "turn_completed",
                stopReason: promptResponse.stopReason,
                usage: reportedTurnUsage(promptResponse),
                phases: null,
                servedModel: handle.servedModel
            });
            return {
                session: plan.session,
                kind: "acp",
                outputText,
                stopReason: promptResponse.stopReason,
                acpSessionId: handle.acpSessionId
            };
        } catch (error) {
            if ((error instanceof AcpSessionCleanupFailure || opencli?.uncertain) && plan.session.parentSessionId) {
                this.uncertainWorkerCleanup.set(plan.session.sessionId, plan.session.parentSessionId);
                this.uncertainCoordinatorCleanup.add(plan.session.parentSessionId);
            }
            const detail = acpErrorDetail(error);
            const cancelled = signal?.aborted === true || isOpencliCancelled;
            const isCleanupFailure = error instanceof AcpSessionCleanupFailure;
            const diagnostic = isCleanupFailure ? null : classifyAcpError(acpPlanExecutor(plan), error, plan.session.provider);
            const limit = isCleanupFailure ? null : diagnostic ? diagnostic.limit : classifyCliLimit(detail);
            const failureClass = isCleanupFailure ? null : diagnostic ? diagnostic.failureClass : "upstream_error";
            const effectiveFailureClass = cancelled || isCleanupFailure ? null : turnFailureClass(failureClass, limit);
            if (effectiveFailureClass !== null && !NON_COOLDOWN_FAILURE_CLASSES.has(effectiveFailureClass)) {
                COOLDOWNS.cooldownProvider(plan.session.provider, {
                    failureClass: effectiveFailureClass,
                    ...(limit && {
                        resetsAt: limit.resetsAt ?? null,
                        structured:
                            limit.source === LIMIT_SOURCE_REPORTED ||
                            (acpPlanExecutor(plan) === "antigravity" && isAntigravityQuotaBanner(detail.trim()) && limit.resetsAt !== null)
                    }),
                    detail,
                    model: plan.session.model
                });
            }
            recordLaunch(isExecutorStarted ? (cancelled ? "cancelled" : "failed") : "failed_before_start", plan.session);
            this.endSessionActivity(plan.session, turn.turnId, "failure");
            this.eventSink?.emit({
                ...turn,
                type: "turn_failed",
                cancelled,
                phases: plan.kind === "opencli" && error instanceof OpencliCommandError ? error.phases : null,
                started: isExecutorStarted,
                detail,
                failureClass: effectiveFailureClass,
                status: diagnostic?.status ?? null,
                servedModel: this.liveSessions.get(request.sessionId)?.servedModel ?? null
            });
            // Retire a provider-failed ACP executor at the transport owner, not
            // only at delegate.request: peer and direct ACP turns share this path.
            if (
                !isCleanupFailure &&
                plan.kind === "acp" &&
                ((!cancelled && (failureClass || limit)) || (cancelled && this.liveSessions.get(request.sessionId)?.connection.signal.aborted))
            ) {
                try {
                    // Internal failure cleanup must not wait for its own turn to settle.
                    await this.closeSessionOnce(plan.session.sessionId);
                } catch (cleanupError) {
                    throw new AcpSessionCleanupFailure(cleanupError, undefined, {
                        message: detail,
                        failureClass: effectiveFailureClass,
                        partialOutput: error instanceof AcpTurnFailure ? error.partialOutput : ""
                    });
                }
            }
            // A provider that refused the request without doing the work settles the
            // outcome: there is nothing to reconcile and nothing to replay, so
            // another candidate may serve the request. The refusal is safe on the
            // provider's own evidence -- it refused the model, the request shape or
            // the authentication -- and it is safe whether it arrived before the
            // request was submitted or after. A turn that ran and answered with an
            // error is not a refusal: the provider did the work of the turn, so
            // what that work produced -- a tool call, a partial answer -- is
            // unknown, and an unknown outcome is never replayed.
            const refusedWithoutWork =
                error instanceof AcpStartupRejected ||
                error instanceof OpencliRoleTurnRejected ||
                (isSafeRejectionFailureClass(effectiveFailureClass) && !(error instanceof AcpTurnFailure));
            if (isProvisional && !cancelled && refusedWithoutWork && !this.pins.has(request.sessionId)) {
                throw new AllocationAttemptRejected(plan.session, error, providerAllocationLimitReason(effectiveFailureClass) ?? "safe_rejection");
            }
            if (error instanceof RequestError && error.code === -32_603 && detail !== error.message) {
                throw new Error(detail, { cause: error });
            }
            throw error;
        }
    }

    private async cancelTransport(sessionId: string): Promise<boolean> {
        const opencli = this.opencliSessions.get(sessionId);
        if (opencli?.active) {
            opencli.active.controller.abort();
            return true;
        }
        const live = this.liveSessions.get(sessionId);
        if (!live) return false;
        await live.connection.agent.notify(AGENT_METHODS.session_cancel, {
            sessionId: live.acpSessionId
        });
        return true;
    }

    private async closeSessionOnce(sessionId: string): Promise<boolean> {
        const parent = this.pins.get(sessionId)?.parentSessionId;
        const opencli = this.opencliSessions.get(sessionId);
        try {
            if (opencli?.active) {
                opencli.active.controller.abort();
                await opencli.active.settled;
            }
            if (parent && opencli?.cleanupUncertain) {
                this.uncertainWorkerCleanup.set(sessionId, parent);
                this.uncertainCoordinatorCleanup.add(parent);
            }
            const live = this.liveSessions.get(sessionId);
            if (live) {
                await closeLiveAcpSession(live);
                this.liveSessions.delete(sessionId);
            }
            if (!opencli?.cleanupUncertain) {
                this.uncertainWorkerCleanup.delete(sessionId);
            }
            const hadPin = this.clearPinnedSession(sessionId);
            this.finishSessionActivity(sessionId);
            return live !== undefined || hadPin;
        } catch (error) {
            if (parent) {
                this.uncertainWorkerCleanup.set(sessionId, parent);
                this.uncertainCoordinatorCleanup.add(parent);
            }
            throw error;
        }
    }

    registerCoordinatorRecovery(
        session: string,
        createTicket: (attribution: Omit<ExecutorAttribution, "taskId">, executionId?: string) => ExecutorTicket
    ): void {
        this.recoveryTicketFactories.set(session, createTicket);
    }

    unregisterCoordinatorRecovery(session: string): void {
        this.recoveryTicketFactories.delete(session);
    }

    reconcileOpencliExecution(executionId: string, options?: { readonly cancel?: boolean }): Promise<OpencliExecutionLookupResult> {
        return this.opencliReconciler(executionId, options);
    }

    getPinnedSession(sessionId: string): PinnedSessionRecord | null {
        return this.pins.get(sessionId) ?? null;
    }

    listPinnedSessions(): PinnedSessionRecord[] {
        return this.pins.values().toArray();
    }

    hasLiveAcpSession(sessionId: string): boolean {
        return this.liveSessions.has(sessionId);
    }

    getSessionProgress(sessionId: string): XacpxTurnProgress | null {
        return this.activeTurns.get(sessionId)?.progress ?? null;
    }

    /**
  Wire-compatible XACPX activity view. Outstanding work is not liveness.
  */
    describeSessionActivity(sessionId: string): {
        state: "idle" | "running" | "unreachable";
        activity: { status: "idle" | "working" | "waiting"; summary?: string };
    } {
        const turn = this.activeTurns.get(sessionId);
        const live = this.liveSessions.get(sessionId);
        if (live && (live.connection.signal.aborted || live.transport.isAlive?.() === false)) {
            return {
                state: "unreachable",
                activity: {
                    status: "waiting",
                    summary: "ACP transport is closed or its executor has exited"
                }
            };
        }
        if (!turn) return { state: "idle", activity: { status: "idle" } };
        const progress = turn.progress;
        const age = progress ? Date.now() - Date.parse(progress.at) : Infinity;
        const working = turn.observedProviderUpdate && age < XACPX_STUCK_AFTER_MS;
        return {
            state: "running",
            activity: {
                status: working ? "working" : "waiting",
                summary: progress
                    ? `${progress.summary}; last observed ${progress.at}${age >= XACPX_STUCK_AFTER_MS ? " (no recent progress)" : ""}`
                    : "Turn outstanding; no progress observed"
            }
        };
    }

    /**
  A new delegation may continue an existing idle executor only while its
  provider/model pin is still eligible. A pin without an executor is not a
  reusable conversation. This never changes an existing session's pin.
  */
    canReuseIdleSession(sessionId: string): boolean {
        const pinned = this.pins.get(sessionId);
        const opencli = this.opencliSessions.get(sessionId);
        if (
            !pinned ||
            this.closingSessions.has(sessionId) ||
            this.activeTurns.has(sessionId) ||
            this.startsExecutor(sessionId) ||
            opencli?.active ||
            opencli?.uncertain ||
            this.liveSessions.get(sessionId)?.transport.isAlive?.() === false ||
            this.liveSessions.get(sessionId)?.connection.signal.aborted === true
        )
            return false;
        try {
            this.selectCandidateForSession(sessionId, pinned.role);
            return true;
        } catch {
            return false;
        }
    }

    clearPinnedSession(sessionId: string): boolean {
        if (this.opencliSessions.get(sessionId)?.active) return false;
        this.opencliSessions.delete(sessionId);
        this.clientSurfaces.delete(sessionId);
        this.pinLedger?.markClosed(sessionId);
        return this.pins.delete(sessionId);
    }

    /**
  Select an eligible provider/model via AutoDev's RoutingPolicy while honoring
  strict per-session pinning.

  Eligibility is the routing policy's own capability verdict: a candidate is
  eligible when the provider is enabled, ranked for the tier, can reach the
  role's MCP surface, and -- for the orchestrator -- holds the canonical
  XACPX delegation path. The transport (ACP or an opencli site) is never a
  reason to reject a candidate.
  */
    /**
    Read-only eligibility for a fresh delegated allocation; not a reservation.
    */
    hasEligibleProviderForRole(role: string, coordinatorSession: string): Promise<boolean> {
        return this.policy.hasEligibleRoleCapacity(validateDelegatedRole(role), coordinatorSession);
    }

    selectCandidateForSession(sessionId: string, role: string, excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES): Candidate {
        return this.policy.selectSessionCandidate(role, {
            pinned: this.pins.get(sessionId) ?? null,
            excluded
        });
    }

    providerInventory(role: string) {
        const normalizedRole = role.trim().toLowerCase();
        if (!hasRoleContract(normalizedRole)) throw new Error(`Unknown agent role '${role}'.`);
        const scope = this.policy.scopeForRole(normalizedRole);
        if (!scope) throw new Error(`Unknown agent role '${role}'.`);
        const allocation = this.policy.allocationRoleVerdict(normalizedRole);
        const candidates =
            scope === "orchestrator" ? this.policy.orchestratorCandidates(() => 0) : this.policy.roleCandidates(normalizedRole, () => 0);
        const candidateFor = (provider: string, model: string | null) =>
            candidates.find((candidate) => candidate.provider === provider && candidate.model === model);
        const selected = allocation.candidates.find((candidate) => candidate.status === "selected");
        const selectedCandidate = selected ? candidateFor(selected.provider, selected.model) : undefined;
        const allDiscoveredModels = this.policy.discoveredModels();

        return {
            observedAt: new Date().toISOString(),
            role: normalizedRole,
            scope,
            roleEnabled: this.policy.isAgentEnabled(normalizedRole) !== false,
            selection: selected
                ? {
                      provider: selected.provider,
                      model: selected.model,
                      reasoningEffort: selectedCandidate?.reasoningEffort ?? null
                  }
                : null,
            providers: this.policy.providerIds().map((provider) => {
                const priorityGroups = this.policy.providerScopePriorities(provider);
                const priority = (tier: "orchestrator" | "subagent") => ({
                    configured: this.policy.assignmentFor(provider, tier)?.priority ?? null,
                    effectiveGroup: priorityGroups.find((entry) => entry.tier === tier)?.group ?? null
                });
                const assignment = this.policy.assignmentFor(provider, scope);
                const namedRoleModel = normalizedRole === "orchestrator" ? undefined : this.policy.agentModelFor(provider, normalizedRole);
                const decision = allocation.candidates.find((candidate) => candidate.provider === provider);
                const effectiveCandidate = decision && decision.status !== "excluded" ? candidateFor(provider, decision.model) : undefined;
                const modelApiHost = this.policy.modelApiHostFor(provider);
                const discoveredModels = allDiscoveredModels
                    .filter((model) => model.provider === provider)
                    .map((model) => ({
                        ...model,
                        enabled: this.policy.isModelEnabled(provider, model.id)
                    }));
                return {
                    id: provider,
                    enabled: this.policy.isProviderEnabled(provider),
                    enabledForScope: this.policy.isProviderEnabledForRole(provider, scope),
                    priorities: {
                        orchestrator: priority("orchestrator"),
                        subagent: priority("subagent")
                    },
                    assigned: {
                        model: namedRoleModel ?? assignment?.model ?? null,
                        modelSource: namedRoleModel ? "named_role" : assignment?.model ? "scope" : "automatic",
                        reasoningEffort: assignment?.reasoningEffort ?? null
                    },
                    effective: effectiveCandidate
                        ? {
                              model: effectiveCandidate.model,
                              reasoningEffort: effectiveCandidate.reasoningEffort ?? null,
                              selected: decision?.status === "selected"
                          }
                        : null,
                    eligibility: decision
                        ? { status: decision.status, reason: decision.reason, detail: decision.detail }
                        : { status: "excluded", reason: "candidate_unavailable", detail: "No Router verdict is available for this role." },
                    discovery: {
                        status: this.policy.providerDiscoveryStatus(provider),
                        models: discoveredModels
                    },
                    capacity: {
                        maxConcurrentRequests: this.policy.providerRoute(provider)?.maxConcurrentRequests ?? null,
                        limits: this.policy.limitsFor(provider) ?? null
                    },
                    modelApi: this.policy.modelApiFor(provider)
                        ? {
                              configuredHost: this.policy.chosenModelApiHost(provider),
                              effectiveHost: modelApiHost
                                  ? { id: modelApiHost.id, label: modelApiHost.label, executor: modelApiHost.executor }
                                  : null,
                              executor: this.policy.acpExecutorFor(provider)
                          }
                        : null
                };
            })
        };
    }

    /**
  Plan a session dispatch, pinning newly created sessions.

  The transport follows the provider the routing policy chose: an ACP
  provider runs the role's contracted MCP servers itself, and an opencli
  provider drives the site with the role's MCP app selected.
  */
    planDispatch(
        request: PlanSessionRequest,
        environment: NodeJS.ProcessEnv = process.env,
        excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES
    ): SessionDispatchPlan {
        if (this.closingSessions.has(request.sessionId)) throw new Error("XACPX session is closing.");
        const role = request.parentSessionId ? validateDelegatedRole(request.role) : request.role.trim().toLowerCase();
        if (!hasRoleContract(role)) {
            throw new Error(`Unknown agent role '${request.role}'.`);
        }
        const cwd = request.authorizedWorkspaceRoot ? validateDelegatedWorkspace(request.cwd, request.authorizedWorkspaceRoot) : request.cwd;
        const authorizedWorkspace = delegatedWorkspaceRoot(request, cwd);
        const systemPrompt = request.systemPrompt.trim() || roleSystemPrompt(role);
        const existing = this.pins.get(request.sessionId);
        if (existing && (existing.cwd !== cwd || existing.parentSessionId !== (request.parentSessionId ?? null))) {
            throw new Error("Pinned session workspace or parent identity cannot change.");
        }
        const opencli = this.opencliSessions.get(request.sessionId);
        if (opencli?.active) {
            throw new Error("An OpenCLI turn is already active for this session.");
        }
        if (opencli?.uncertain) {
            throw new Error("Previous OpenCLI turn outcome is uncertain; reconcile it before starting another session.");
        }
        if (opencli && request.repository && request.repository !== opencli.repository) {
            throw new Error("Pinned OpenCLI session repository cannot change.");
        }
        // The request's own record of the decision: every candidate the tier
        // names, each with the reason it was refused, and the candidate this
        // request used marked as the one that was chosen. The request's
        // diagnostics trail carries it, so an operator can read why a request
        // went where it went without reading the allocation telemetry.
        const chosen = this.selectCandidateForSession(request.sessionId, role, excluded);
        const allocation = this.policy.allocationTrail(role, chosen, {}, excluded);

        const session: PinnedSessionRecord = existing ?? {
            sessionId: request.sessionId,
            role,
            provider: chosen.provider,
            model: chosen.model,
            reasoningEffort: chosen.reasoningEffort ?? null,
            cwd,
            parentSessionId: request.parentSessionId ?? null,
            createdAt: new Date().toISOString()
        };
        const transport = isOpencliProvider(chosen.provider) ? "opencli" : "acp";
        if (!existing) {
            this.pins.set(request.sessionId, session);
            this.pinLedger?.recordPin({ ...session, transport });
        }

        if (isOpencliProvider(chosen.provider)) {
            // The site's one MCP app carries every role's tools. A new
            // conversation is first bound to this role with a single-use
            // challenge, so its calls run with the role's canonical contract
            // under the coordinator that owns its delegated children.
            const mcpApp = providerContract(chosen.provider).mcpIngress === "gateway" ? resolveChatgptMcpApp(environment) : null;
            const conversationId = opencli?.conversationId ?? null;
            // The challenge carries the delegation it was issued for: the
            // worker session that runs the turn, the coordinator that owns it,
            // and the workspace it was admitted to. The browser service stamps
            // the execution id when it admits the turn, so the binding can
            // only authorize this one delegated turn.
            const coordinatorSession = session.parentSessionId ?? request.sessionId;
            const roleBinding =
                mcpApp !== null && conversationId === null
                    ? createChatgptConversationRoleStore(operatorCodexHome(environment)).issueChallenge(role, {
                          workerSession: request.sessionId,
                          coordinatorSession,
                          workspace: authorizedWorkspace
                      })
                    : null;
            return {
                kind: "opencli",
                session,
                allocation,
                task: buildOpencliRoleTaskSpec({
                    role,
                    provider: chosen.provider,
                    model: chosen.model,
                    reasoningEffort: chosen.reasoningEffort ?? null,
                    repository: opencli?.repository ?? request.repository ?? path.basename(cwd),
                    task: request.promptOrTask,
                    sessionId: request.sessionId,
                    coordinatorSession,
                    conversationId,
                    workspace: authorizedWorkspace,
                    mcpApp,
                    roleBinding: roleBinding && { id: roleBinding.id, challenge: roleBinding.challenge },
                    systemPrompt
                })
            };
        }

        const acpProvider: AcpProviderId | null = this.policy.acpExecutorFor(chosen.provider);
        if (!acpProvider) {
            throw new Error(`Provider '${chosen.provider}' does not map to a supported execution transport.`);
        }
        const route = this.policy.providerRoute(chosen.provider);
        return {
            kind: "acp",
            session,
            allocation,
            launch: buildAcpProviderLaunchSpec({
                provider: acpProvider,
                routingProvider: chosen.provider,
                ...(route?.modelApi &&
                    route.envKey && {
                        modelApi: { spec: route.modelApi, envKey: route.envKey }
                    }),
                role,
                model: chosen.model,
                cwd,
                systemPrompt,
                sessionId: request.sessionId,
                ...(request.authorizedWorkspaceRoot &&
                    session.parentSessionId && {
                        parentCoordinator: session.parentSessionId
                    }),
                reasoningEffort: chosen.reasoningEffort ?? null,
                env: environment
            })
        };
    }

    /**
  Dispatch and execute one turn for a session via native ACP or an opencli
  site, reusing pinned live sessions across follow-up turns.
  */
    async executeTurn(
        request: PlanSessionRequest,
        environment: NodeJS.ProcessEnv = process.env,
        signal?: AbortSignal,
        onProgress?: TurnProgressObserver
    ): Promise<SessionTurnResult> {
        if (this.closingSessions.has(request.sessionId)) throw new Error("XACPX session is closing.");
        if (this.activeTurns.has(request.sessionId)) throw new ManagedTurnAdmissionDenied("session_turn_in_progress");
        const controller = new AbortController();
        const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
        this.activeTurns.set(request.sessionId, {
            controller,
            settled,
            onProgress,
            progress: null,
            lastReportedAt: 0,
            observedProviderUpdate: false
        });
        const turnSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        try {
            this.reportTurnProgress(request.sessionId, "Selecting provider and admitting turn");
            if (this.pins.has(request.sessionId)) return await this.executeTurnOnce(request, environment, turnSignal, NO_EXCLUDED_CANDIDATES, false);
            return await this.policy.executeWithAllocationFallback(
                request.role,
                (excluded) => this.executeTurnOnce(request, environment, turnSignal, excluded, true),
                { signal: turnSignal }
            );
        } finally {
            this.activeTurns.delete(request.sessionId);
            settle();
        }
    }

    /**
  Send a prompt turn on an already-pinned session without re-specifying routing inputs.
  */
    promptSession(
        sessionId: string,
        promptText: string,
        environment: NodeJS.ProcessEnv = process.env,
        signal?: AbortSignal
    ): Promise<SessionTurnResult> {
        const pinned = this.pins.get(sessionId);
        if (!pinned) {
            throw new Error(`No pinned session found for '${sessionId}'.`);
        }
        const live = this.liveSessions.get(sessionId);
        return this.executeTurn(
            {
                sessionId: pinned.sessionId,
                role: pinned.role,
                cwd: pinned.cwd,
                systemPrompt: live?.systemPrompt ?? "",
                promptOrTask: promptText,
                ...(pinned.parentSessionId && {
                    parentSessionId: pinned.parentSessionId
                })
            },
            environment,
            signal
        );
    }

    /**
  Request cancellation of the active ACP or OpenCLI turn for `sessionId`.
  */
    cancelSession(sessionId: string): Promise<boolean> {
        const active = this.activeTurns.get(sessionId);
        if (active) {
            active.controller.abort();
            return Promise.resolve(true);
        }
        return this.cancelTransport(sessionId);
    }

    /**
  Close live transport, settle any cancelled OpenCLI turn, and clear session pin state.
  */
    closeSession(sessionId: string): Promise<boolean> {
        const existing = this.closingSessions.get(sessionId);
        if (existing) return existing;
        const active = this.activeTurns.get(sessionId);
        active?.controller.abort();
        const operation = (async () => {
            try {
                if (active) await active.settled;
                return await this.closeSessionOnce(sessionId);
            } finally {
                this.closingSessions.delete(sessionId);
            }
        })();
        this.closingSessions.set(sessionId, operation);
        return operation;
    }

    hasUncertainCoordinatorCleanup(coordinatorSession: string): boolean {
        if (this.uncertainCoordinatorCleanup.has(coordinatorSession)) return true;
        for (const owner of this.uncertainWorkerCleanup.values()) {
            if (owner === coordinatorSession) return true;
        }
        return false;
    }

    listUncertainWorkers(coordinatorSession: string): string[] {
        const workers: string[] = [];
        for (const [workerSession, owner] of this.uncertainWorkerCleanup) {
            if (owner === coordinatorSession) workers.push(workerSession);
        }
        return workers;
    }

    /**
  Retire one specific worker whose durable settlement has been verified,
  without disturbing unrelated healthy persistent workers on the same
  coordinator.
  */
    retireVerifiedSettledWorker(coordinatorSession: string, workerSession: string): boolean {
        const pinned = this.pins.get(workerSession);
        if (pinned && pinned.parentSessionId !== coordinatorSession) {
            return false;
        }
        if (this.activeTurns.has(workerSession) || this.closingSessions.has(workerSession) || this.opencliSessions.get(workerSession)?.active) {
            return false;
        }
        const live = this.liveSessions.get(workerSession);
        if (live) {
            disposeAcpClient(live.connection, live.activeSession);
            this.liveSessions.delete(workerSession);
        }
        this.uncertainWorkerCleanup.delete(workerSession);
        this.clearPinnedSession(workerSession);
        this.finishSessionActivity(workerSession);
        if (this.listUncertainWorkers(coordinatorSession).length === 0) {
            this.uncertainCoordinatorCleanup.delete(coordinatorSession);
        }
        return true;
    }

    /**
  Only the exclusive journal owner calls this after verifying every admitted
  executor's settlement. A timed-out close can leave an otherwise dead
  transport and its pin in memory. Drop those local resources without sending
  another provider request or waiting on a previously rejected close.
  */
    retireVerifiedSettledWorkers(coordinatorSession: string, workerSessions: readonly string[]): boolean {
        if (!this.hasUncertainCoordinatorCleanup(coordinatorSession)) return false;
        const owned = this.listPinnedSessions().filter((session) => session.parentSessionId === coordinatorSession);
        const requested = new Set(workerSessions);
        if (
            owned.length !== requested.size ||
            owned.some((session) => !requested.has(session.sessionId)) ||
            workerSessions.some((id) => this.activeTurns.has(id) || this.closingSessions.has(id) || this.opencliSessions.get(id)?.active)
        ) {
            return false;
        }
        for (const id of workerSessions) {
            const live = this.liveSessions.get(id);
            if (live) {
                disposeAcpClient(live.connection, live.activeSession);
                this.liveSessions.delete(id);
            }
            this.uncertainWorkerCleanup.delete(id);
            this.clearPinnedSession(id);
            this.finishSessionActivity(id);
        }
        return true;
    }

    /**
  The exclusive journal owner may clear this in-memory guard only after
  durable proof of every admitted executor's settlement and publication of
  a clean checkpoint. This does not close, resume or replay any session.
  */
    acknowledgeCoordinatorSettlement(coordinatorSession: string): void {
        this.uncertainCoordinatorCleanup.delete(coordinatorSession);
        for (const [worker, owner] of this.uncertainWorkerCleanup) {
            if (owner === coordinatorSession) this.uncertainWorkerCleanup.delete(worker);
        }
    }

    async closeAllSessions(): Promise<void> {
        const ids = [...new Set([...this.activeTurns.keys(), ...this.liveSessions.keys(), ...this.pins.keys()])];
        await Promise.all(ids.map((id) => this.closeSession(id)));
    }
}
