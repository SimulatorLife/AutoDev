import { type ActiveSession, type AgentApp, type ClientConnection, RequestError, type Stream } from "@agentclientprotocol/sdk";
import {
    type AllocationCandidateVerdict,
    type ClientSurface,
    isRecord,
    type ProviderRoutingIntent,
    SIGN_IN_REQUIRED_FAILURE_CLASS
} from "@simulatorlife/autodev-core";
import type { AcpProviderLaunchSpec } from "@simulatorlife/autodev-runtime/acp/provider-profiles";
import { classifyProviderFailure } from "@simulatorlife/autodev-runtime/router/events";
import {
    AllocationAttemptRejected,
    AllocationUnavailableError,
    isProviderAllocationLimitReason,
    type ManagedExecutorBinding,
    ManagedTurnAdmissionDenied,
    providerAllocationLimitReason
} from "@simulatorlife/autodev-runtime/router/routing";
import type { AcpConfigRejection, ProviderToolActivityEvidence } from "@simulatorlife/autodev-runtime/router/telemetry";
import { type AcpProviderId, resolveAcpProviderId } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { classifyCliLimit, LIMIT_SOURCE_REPORTED, type ProviderLimit } from "@simulatorlife/autodev-runtime/shared/provider-limits";

import type { OpencliRoleTaskSpec } from "../providers/opencli-role.ts";
import { normalizeResetsAt } from "../shared/provider-reset-headers.ts";
import type { ProviderPhaseTiming } from "../telemetry/provider-phases.ts";
import type { AcpCompactionCollector, AcpCompactionObservation } from "./compaction.ts";
import { ExecutorCleanupFailure } from "./executor-supervisor.ts";
import type { FRESH_CODEX_TURN_ORIGIN, NativeCodexOrigin } from "./native-codex-origin.ts";
import type { AcpToolActivityCollector, TurnToolProgress } from "./tool-activity.ts";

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

export function managedTurnAllocationFailure(session: PinnedSessionRecord, error: unknown, isProvisional: boolean): unknown {
    if (isProvisional && error instanceof ManagedTurnAdmissionDenied && error.reason !== "session_turn_in_progress") {
        return new AllocationAttemptRejected(session, error, error.reason);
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
export function acpPlanExecutor(plan: SessionDispatchPlan): string {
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
  The build the peer host reported about itself when it opened the session.
  A delegated child inherits its parent's, so the whole delegation carries
  the host that started it.
  */
    readonly clientVersion?: string | null;
    /**
  The candidates the routing policy walked for this turn: every provider it
  refused before the one it chose, each with the reason it was refused. The
  turn's diagnostics trail carries it, so the record of the turn says why the
  turn went where it went.
  */
    readonly allocation?: readonly AllocationCandidateVerdict[];
} & (
    | {
          readonly type: "turn_started";
          /**
    The effort the session was allocated, or null when its provider or
    assignment names none.
    */
          readonly reasoningEffort: string | null;
      }
    | {
          /**
    The model's first text, reasoning or tool call, timed from the prompt
    and reported as the prompt ends.
    */
          readonly type: "turn_first_output";
          readonly elapsedMs: number;
      }
    | { readonly type: "turn_tool_activity"; readonly activity: ProviderToolActivityEvidence }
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
          /**
    What the agent reported it spent before the turn failed, or null when
    it reported nothing. A turn cut off at a limit, refused or cancelled
    still consumed these tokens.
    */
          readonly usage: XacpxTurnUsage | null;
          readonly phases: ProviderPhaseTiming | null;
          /**
    The model the provider confirmed for this session, or null when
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
    /**
    Two reports can read the same while the agent did different work, so the
    tool activity is reported beside the summary. Null: no tool activity yet.
    */
    readonly tools: TurnToolProgress | null;
}

export type TurnProgressObserver = (progress: XacpxTurnProgress) => void;

export const XACPX_STUCK_AFTER_MS = 5 * 60_000;
export const PROGRESS_REPORT_INTERVAL_MS = 5000;
export const ACP_CANCEL_GRACE_MS = 5000;
export const ACP_STARTUP_TIMEOUT_MS = 60_000;
export const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

const WHITESPACE_CHARACTER = /\s/u;
const ACP_AUTHENTICATION_REQUIRED = /^Authentication required\.?$/iu;
const LINE_BREAKS = /\r?\n/u;
const MARKDOWN_FENCE_LINE = /^\s*```/u;

export interface PlanSessionRequest {
    readonly sessionId: string;
    readonly role: string;
    readonly cwd: string;
    readonly systemPrompt: string;
    readonly promptOrTask: string;
    readonly repository?: string;
    readonly parentSessionId?: string | null;
    readonly routingConstraint?: ProviderRoutingIntent;
    readonly rootRoutingIntent?: ProviderRoutingIntent;
    readonly authorizedWorkspaceRoot?: string | null;
    /**
  The client surface the caller observed at its own ingress, when it observed
  one. The surface is never inferred from the provider that serves the turn.
  */
    readonly clientSurface?: ClientSurface | null;
    /**
  The build the caller reported about itself at its own ingress, when it
  reported one that identifies the client itself. Never an engine, adapter
  or executor build.
  */
    readonly clientVersion?: string | null;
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
    readonly [FRESH_CODEX_TURN_ORIGIN]?: NativeCodexOrigin;
}

/**
Antigravity's ACP adapter can emit its account-quota banner as an agent
message followed by end_turn. This is an observed provider failure, not
a completed task. Match only the full, provider-specific banner; arbitrary
agent prose, quoted errors and partial results are not CLI diagnostics.
*/
const VARIATION_SELECTOR_16 = "\u{FE0F}";
const WARNING_EMOJI = `⚠${VARIATION_SELECTOR_16}`;

export function isAntigravityQuotaBanner(text: string): boolean {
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

export type AcpStartupStage = "transport" | "initialize" | "auth_status" | "session_new" | "configuration";
export type AcpStartupFailureKind = "deadline" | "cancelled" | "rejected";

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
export class AcpConfigRejected extends AcpTurnFailure {
    readonly reason: AcpConfigRejection;

    constructor(message: string, reason: AcpConfigRejection, diagnostic?: AcpTurnFailure) {
        super(message, diagnostic?.limit ?? null, "", diagnostic ? diagnostic.failureClass : "invalid_model", diagnostic?.status ?? null);
        this.name = "AcpConfigRejected";
        this.reason = reason;
    }
}

/**
Startup rejected before task submission, after verified executor cleanup.
*/
export class AcpStartupRejected extends AcpTurnFailure {}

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
const MCODE_TOKEN_PLAN_LIMIT =
    /^MiniMax Code Runtime failed: Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage\. \(2056\)$/u;
/**
The upstream failure of a hosted provider. An HTTP failure is its status, then
the response body, which may be a whole page, or `status code (no body)` when
there was none. A connection that failed or a response that was cut off has no
status, only the client's own message.
*/
const MCODE_BYOK_UPSTREAM_FAILURE = /^(MiniMax Code Runtime failed: BYOK provider custom_provider:([^\s]{1,128}) upstream error:) /u;
const HTTP_STATUS = /^([1-5]\d{2}) /u;
const MCODE_UNANSWERED_REQUEST = /^(?:Connection error\.?|terminated|Stream ended without finish_reason)$/u;
const HTML_DOCUMENT = /^<(?:!doctype html|html)\b/iu;
const HTML_TITLE = /<title[^>]*>([^<]+)<\/title>/iu;
const WHITESPACE_RUN = /\s+/gu;
const UPSTREAM_MESSAGE_LIMIT = 500;

function isAcpAuthenticationFailure(text: string): boolean {
    return ACP_AUTHENTICATION_REQUIRED.test(text.trim());
}

const INTERNAL_ERROR = RequestError.internalError();
const INTERNAL_ERROR_FRAMING = `${INTERNAL_ERROR.message}: `;

/**
Extract the most specific diagnostic message from an ACP error.
`@agentclientprotocol/sdk` wraps uncaught handler errors as JSON-RPC
`-32603 Internal error` with the underlying text in `data.details` (or
parsed JSON error payload in `data`), or after the SDK's own framing in the
message. Diagnostics are recognized by their exact text, so the framing is
not part of the detail.
*/
export function acpErrorDetail(error: unknown): string {
    if (error instanceof RequestError) {
        if (isRecord(error.data)) {
            if (typeof error.data.details === "string" && error.data.details.trim()) return error.data.details;
            if (error.data.type === "error") return JSON.stringify(error.data);
            if (typeof error.data.message === "string" && error.data.message.trim()) return error.data.message;
        } else if (typeof error.data === "string" && error.data.trim()) {
            return error.data;
        }
        if (error.code === INTERNAL_ERROR.code && error.message.startsWith(INTERNAL_ERROR_FRAMING)) {
            return error.message.slice(INTERNAL_ERROR_FRAMING.length);
        }
    }
    return errorMessage(error);
}

/**
Claude usage windows that hold one model family while the account's other
models still serve.
*/
const CLAUDE_MODEL_LIMIT_TYPES: ReadonlySet<string> = new Set(["seven_day_opus", "seven_day_sonnet"]);

/**
The account limit that ended a Claude turn, from the data the adapter attaches
to the error: the window the account used up and when it opens again. The text
beside it is a sentence for a person, whose wording and time format change.
*/
function classifyClaudeTurnLimit(error: RequestError): AcpTurnFailure | null {
    if (!isRecord(error.data) || error.data.errorKind !== "rate_limit") return null;
    const detail = acpErrorDetail(error);
    const window = error.data.rateLimit;
    // Without a refused window the request met a short rate limit.
    if (!isRecord(window) || window.status !== "rejected") {
        return new AcpTurnFailure(
            detail,
            { limitClass: "throttled", limitType: "rate", resetsAt: null, source: LIMIT_SOURCE_REPORTED },
            "",
            "throttled"
        );
    }
    const limitType = typeof window.rateLimitType === "string" ? window.rateLimitType : null;
    if (limitType !== null && CLAUDE_MODEL_LIMIT_TYPES.has(limitType)) return new AcpTurnFailure(detail, null, "", "model_unavailable");
    const limitClass = limitType === "five_hour" ? "session_limit" : "quota_exhausted";
    return new AcpTurnFailure(
        detail,
        { limitClass, limitType, resetsAt: normalizeResetsAt(window.resetsAt), source: LIMIT_SOURCE_REPORTED },
        "",
        limitClass
    );
}

export function classifyAcpError(executor: string, error: unknown, routedProvider?: string): AcpTurnFailure | null {
    if (error instanceof AcpTurnFailure) return error;
    if (
        executor === "codex" &&
        error instanceof RequestError &&
        error.code === RequestError.internalError().code &&
        isRecord(error.data) &&
        error.data.autodevFailureClass === "tool_channel_unavailable"
    ) {
        // The managed adapter emits a structured pre-prompt inventory failure.
        // Do not publish arbitrary upstream error details or credentials.
        return new AcpTurnFailure(
            "Managed MCP session inventory incomplete or unauthorized; inspect gateway and native session discovery.",
            null,
            "",
            "tool_channel_unavailable"
        );
    }
    if (error instanceof RequestError && error.code === RequestError.authRequired().code)
        return new AcpTurnFailure(error.message, null, "", SIGN_IN_REQUIRED_FAILURE_CLASS);
    const claudeLimit = executor === "claude" && error instanceof RequestError ? classifyClaudeTurnLimit(error) : null;
    if (claudeLimit) return claudeLimit;
    const detail = acpErrorDetail(error);
    // An error is the diagnostic alone, so its body may span lines. In an
    // answer's text only a whole single line is one.
    const upstreamFailure = resolveAcpProviderId(executor) === "mcode" ? classifyMcodeUpstreamFailure(detail.trim(), routedProvider) : null;
    return upstreamFailure ?? classifyAcpDiagnostic(executor, detail, routedProvider);
}

/**
The failure of a prompt the agent accepted, with the text it had produced. The
agent may have worked by then, so the text is the task's only account of it.
*/
export function acpPromptFailure(executor: string, error: unknown, partialOutput: string, routedProvider: string): AcpTurnFailure {
    const detail = acpErrorDetail(error);
    const diagnostic =
        classifyAcpError(executor, error, routedProvider) ?? new AcpTurnFailure(detail, classifyCliLimit(detail), "", "upstream_error");
    return new AcpTurnFailure(diagnostic.message, diagnostic.limit, partialOutput, diagnostic.failureClass, diagnostic.status);
}

const CLAUDE_MODEL_CHECK_AUTHENTICATION = /\bauthenticat(?:e|ion)\b|\bOAuth\b/iu;

/**
Classify a Claude model selection that failed without judging the model.

The Claude adapter answers `invalid params` only when the CLI says the session
cannot use the model. Every other failure means the CLI could not check it. The
check is a request for this one model, and the account's other models may still
serve when it meets a limit, so a limit holds only the model. Sign-in and
network failures concern the provider. The provider's own text can carry
account details, so only its class is published.
*/
export function classifyClaudeModelCheckFailure(error: unknown): AcpTurnFailure | null {
    if (!(error instanceof RequestError) || error.code === RequestError.invalidParams().code) return null;
    const detail = acpErrorDetail(error);
    const stated = classifyProviderFailure(0, detail);
    const failureClass = CLAUDE_MODEL_CHECK_AUTHENTICATION.test(detail)
        ? "authentication"
        : providerAllocationLimitReason(stated)
          ? "model_unavailable"
          : ["invalid_model", "request_error"].includes(stated)
            ? "unavailable"
            : stated;
    return new AcpTurnFailure(`Claude Code could not check the allocated model (${failureClass}).`, null, "", failureClass);
}

/**
The limit an upstream message states, for a failure classified as one.
*/
function statedLimit(failureClass: string, message: string): ProviderLimit | null {
    return ["quota_exhausted", "session_limit", "throttled"].includes(failureClass) ? classifyCliLimit(message) : null;
}

function classifyCodexDiagnostic(text: string): AcpTurnFailure | null {
    const envelope = codexErrorEnvelope(text);
    if (!envelope) return null;
    const failureClass = envelope.code === "model_not_found" ? "invalid_model" : classifyProviderFailure(envelope.status, envelope.body);
    return new AcpTurnFailure(text, statedLimit(failureClass, envelope.body), "", failureClass);
}

/**
What an upstream's response body says: an error page says it in its title.
*/
function upstreamMessage(body: string): string {
    const message = HTML_DOCUMENT.test(body) ? (HTML_TITLE.exec(body)?.[1] ?? "HTML error page") : body;
    return message.replaceAll(WHITESPACE_RUN, " ").trim().slice(0, UPSTREAM_MESSAGE_LIMIT);
}

function classifyUpstreamFailure(status: number | null, message: string): string {
    if (status !== null) return classifyProviderFailure(status, message);
    if (MCODE_UNANSWERED_REQUEST.test(message)) return "unavailable";
    const stated = classifyProviderFailure(0, message);
    // Without a status nothing says the request was at fault.
    return stated === "request_error" ? "upstream_error" : stated;
}

function classifyMcodeUpstreamFailure(text: string, routedProvider?: string): AcpTurnFailure | null {
    const failure = MCODE_BYOK_UPSTREAM_FAILURE.exec(text);
    if (!failure || failure[2] !== routedProvider) return null;
    const detail = text.slice(failure[0].length);
    const statusText = HTTP_STATUS.exec(detail)?.[1];
    const status = statusText === undefined ? null : Number(statusText);
    const message = upstreamMessage(statusText === undefined ? detail : detail.slice(statusText.length).trimStart());
    const failureClass = classifyUpstreamFailure(status, message);
    const summary = [failure[1], status, message].filter((part) => part !== null).join(" ");
    return new AcpTurnFailure(summary, statedLimit(failureClass, message), "", failureClass, status);
}

function classifyMcodeDiagnostic(text: string, routedProvider?: string): AcpTurnFailure | null {
    if (routedProvider === "minimax" && MCODE_TOKEN_PLAN_LIMIT.test(text)) {
        const limit: ProviderLimit = {
            limitClass: "quota_exhausted",
            limitType: "token_plan",
            resetsAt: null,
            source: LIMIT_SOURCE_REPORTED
        };
        return new AcpTurnFailure(text, limit, "", "quota_exhausted");
    }
    const upstreamFailure = LINE_BREAKS.test(text) ? null : classifyMcodeUpstreamFailure(text, routedProvider);
    if (upstreamFailure) return upstreamFailure;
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
The Copilot CLI refuses to open a session on a model the account does not
have. Only that model is at fault; the account's others still serve.
*/
const COPILOT_MODEL_REFUSAL = /\bModel "[^"]+" is not available\b/u;

function classifyCopilotDiagnostic(text: string): AcpTurnFailure | null {
    return COPILOT_MODEL_REFUSAL.test(text) ? new AcpTurnFailure(text, null, "", "invalid_model") : null;
}

/**
Provider-specific recognition of complete, fixed provider diagnostics.
*/
const PROVIDER_DIAGNOSTIC_CLASSIFIERS: Readonly<Partial<Record<AcpProviderId, (text: string, routedProvider?: string) => AcpTurnFailure | null>>> = {
    codex: classifyCodexDiagnostic,
    mcode: classifyMcodeDiagnostic,
    antigravity: classifyAntigravityDiagnostic,
    copilot: classifyCopilotDiagnostic
};

function classifyAcpDiagnostic(executor: string, outputText: string, routedProvider?: string): AcpTurnFailure | null {
    const text = outputText.trim();
    if (isAcpAuthenticationFailure(text)) return new AcpTurnFailure(text, null, "", SIGN_IN_REQUIRED_FAILURE_CLASS);
    const providerId = resolveAcpProviderId(executor);
    return (providerId && PROVIDER_DIAGNOSTIC_CLASSIFIERS[providerId]?.(text, routedProvider)) ?? null;
}

const PASSTHROUGH_FAILURE_CLASSES: ReadonlySet<string> = new Set([
    "invalid_model",
    "model_unavailable",
    SIGN_IN_REQUIRED_FAILURE_CLASS,
    "authentication",
    "unsupported_request",
    "request_error"
]);

export const NON_COOLDOWN_FAILURE_CLASSES: ReadonlySet<string> = new Set(["unsupported_request", "request_error"]);

/**
The failure class a failed turn is recorded under, or null when the turn
carries no provider verdict (e.g. an unclassified stop reason).
*/
export function turnFailureClass(failureClass: string | null, limit: ProviderLimit | null): string | null {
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
    if (signal?.aborted) throw new AcpTurnFailure("ACP turn cancelled.", null, outputText);
    const diagnostic = classifyAcpDiagnostic(executor, outputText, routedProvider);
    if (diagnostic) throw diagnostic;
    // ACP distinguishes end_turn from cancellation, token/request limits
    // and refusal. A transport response is not itself a successful task.
    if (stopReason !== "end_turn") throw new AcpTurnFailure(`ACP turn ended without completion (stopReason: ${stopReason}).`, null, outputText);
}

export interface LiveOpencliSessionHandle {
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

export interface LiveAcpSessionHandle {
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
    readonly toolActivity: AcpToolActivityCollector;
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
    readonly nativeCodexOrigin?: NativeCodexOrigin;
    promptSent: boolean;
}
