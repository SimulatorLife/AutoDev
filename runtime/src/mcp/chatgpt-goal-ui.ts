import { randomUUID } from "node:crypto";

import type { ChatgptGoalProbeAmbiguity } from "@simulatorlife/autodev-core";

import {
    CONTINUATION_PERMIT_TTL_MS,
    GOAL_PROBE_PERMIT_TTL_MS,
    type GoalProbeBridgeOutcome,
    goalProbeReceiptEvidence,
    type GoalProbeReceiptStore,
    type GoalProbeScope
} from "./chatgpt-goals.ts";

export interface GoalContinuationPermitScope {
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly session: string;
}

/**
Reviewed, static MCP App for qualifying the host's follow-up message bridge
and delivering user-confirmed, single-flight goal continuations.
No workspace data, network access, or unattended native turn-readiness claims.
*/
export const GOAL_UI_TOOL = "render_goal_probe";
export const GOAL_UI_CLAIM_TOOL = "claim_goal_probe";
export const GOAL_UI_STATUS_TOOL = "get_goal_probe_status";
export const GOAL_CONTINUE_TOOL = "request_goal_continuation";
export const GOAL_CONTINUE_BRIDGE_TOOL = "goal_continuation_bridge";

const qualifyWorkspaceTool = (toolName: string): string => `workspace__${toolName}`;

export function hasGoalContinuationWidget(tools: ReadonlySet<string>): boolean {
    return tools.has(GOAL_CONTINUE_TOOL) && tools.has(GOAL_CONTINUE_BRIDGE_TOOL);
}

export function goalUiToolMetadata(tool: string, hasContinuationWidget: boolean): { _meta?: { ui: { resourceUri: string } } } {
    return tool === "set_goal" || tool === GOAL_UI_TOOL || (tool === GOAL_CONTINUE_TOOL && hasContinuationWidget)
        ? { _meta: { ui: { resourceUri: GOAL_UI_URI } } }
        : {};
}

export function hasGoalUiResource(tools: ReadonlySet<string>): boolean {
    const hasContinuationWidget = hasGoalContinuationWidget(tools);
    return [...tools].some((tool) => goalUiToolMetadata(tool, hasContinuationWidget)._meta !== undefined);
}
const GOAL_UI_VERSION = "4.5.2";
export const GOAL_UI_URI = `ui://autodev/goal-probe-v${GOAL_UI_VERSION.replaceAll(".", "-")}.html`;
export const GOAL_UI_MIME = "text/html;profile=mcp-app";
export const GOAL_UI_NAME = "AutoDev goal transport probe";

const MAX_CONTINUATION_PERMITS = 256;
export const GOAL_CONTINUATION_PERMIT_LIMIT = "The goal continuation permit limit is reached.";

const scopeKey = (scope: GoalProbeScope) => JSON.stringify([scope.role, scope.workspace, scope.session]);

function pruneExpiredPermits(permits: Map<string, { expiresAt: number }>, time: number): void {
    for (const [key, permit] of permits) {
        if (permit.expiresAt <= time) permits.delete(key);
    }
}

/**
A gateway generation owns the claim permit. The receipt authorizes only
the claimed widget's report and cannot authorize a new claim.
*/
export function createGoalProbePermits(receipts: GoalProbeReceiptStore, now: () => number = Date.now) {
    const permits = new Map<
        string,
        {
            token: string;
            receiptId: string;
            scope: string;
            revision: number | null;
            expiresAt: number;
        }
    >();
    return {
        issue(scope: GoalProbeScope, revision: number | null): string {
            const time = now();
            pruneExpiredPermits(permits, time);
            const token = randomUUID();
            const receiptId = randomUUID();
            receipts.issue(scope.conversationKey, scope.role, receiptId, time);
            permits.set(scope.conversationKey, {
                token,
                receiptId,
                scope: scopeKey(scope),
                revision,
                expiresAt: time + GOAL_PROBE_PERMIT_TTL_MS
            });
            return token;
        },
        claim(scope: GoalProbeScope, token: string, revision: number | null) {
            const time = now();
            pruneExpiredPermits(permits, time);
            const permit = permits.get(scope.conversationKey);
            if (!permit || permit.token !== token || permit.scope !== scopeKey(scope) || permit.revision !== revision) return null;
            const settlementToken = receipts.claim(scope, permit.receiptId, revision, GOAL_UI_URI, time);
            permits.delete(scope.conversationKey);
            return settlementToken ? { probeId: permit.receiptId, settlementToken } : null;
        },
        report(
            scope: GoalProbeScope,
            token: string,
            revision: number | null,
            outcome: GoalProbeBridgeOutcome,
            ambiguity?: ChatgptGoalProbeAmbiguity
        ): boolean {
            return receipts.report(scope, token, revision, outcome, now(), ambiguity);
        },
        status(conversationKey: string, role: string) {
            const time = now();
            pruneExpiredPermits(permits, time);
            const receipt = receipts.get(conversationKey, role, time);
            if (!receipt)
                return {
                    status: "not_observed" as const,
                    hostDelivery: "not_observed" as const,
                    widgetBridgeOutcome: "not_observed" as const
                };

            const expiresAt = receipt.issuedAt + GOAL_PROBE_PERMIT_TTL_MS;
            let status: "claimed" | "issued" | "expired" | "invalidated";
            if (receipt.claimedAt !== null) status = "claimed";
            else if (expiresAt <= time) status = "expired";
            else if (permits.get(conversationKey)?.receiptId === receipt.receiptId) status = "issued";
            else status = "invalidated";

            return { status, ...goalProbeReceiptEvidence(receipt) };
        }
    };
}

/**
Generation-local, single-use continuation permits bound to an active goal's
dispatchId, conversation, role, workspace, session, and exact revision.
The durable store fences replacement of a reservation when its permit is unavailable.
*/
export function createGoalContinuationPermits(now: () => number = Date.now) {
    const permits = new Map<
        string,
        {
            dispatchId: string;
            token: string;
            scope: string;
            revision: number;
            prompt: string;
            expiresAt: number;
        }
    >();
    const hasCapacity = (scope: GoalContinuationPermitScope): boolean => {
        pruneExpiredPermits(permits, now());
        return permits.has(scope.conversationKey) || permits.size < MAX_CONTINUATION_PERMITS;
    };
    const getUnclaimedPermit = (scope: GoalContinuationPermitScope, dispatchId: string, revision: number) => {
        const permit = permits.get(scope.conversationKey);
        if (
            !permit ||
            permit.expiresAt <= now() ||
            permit.dispatchId !== dispatchId ||
            permit.revision !== revision ||
            permit.scope !== scopeKey(scope)
        )
            return null;
        return permit;
    };
    return {
        hasCapacity,
        hasUnclaimed(scope: GoalContinuationPermitScope, dispatchId: string, revision: number): boolean {
            return getUnclaimedPermit(scope, dispatchId, revision) !== null;
        },
        issue(scope: GoalContinuationPermitScope, dispatchId: string, revision: number, prompt: string): string {
            if (!hasCapacity(scope)) {
                throw new Error(GOAL_CONTINUATION_PERMIT_LIMIT);
            }
            const time = now();
            const token = randomUUID();
            permits.set(scope.conversationKey, {
                dispatchId,
                token,
                scope: scopeKey(scope),
                revision,
                prompt,
                expiresAt: time + CONTINUATION_PERMIT_TTL_MS
            });
            return token;
        },
        claim(scope: GoalContinuationPermitScope, dispatchId: string, token: string, revision: number): { readonly prompt: string } | null {
            const permit = getUnclaimedPermit(scope, dispatchId, revision);
            if (!permit || permit.token !== token) return null;
            permits.delete(scope.conversationKey);
            return { prompt: permit.prompt };
        },
        invalidate(scope: GoalContinuationPermitScope, attempt: { dispatchId: string } | { revision: number }): void {
            const permit = permits.get(scope.conversationKey);
            if (
                permit?.scope === scopeKey(scope) &&
                ("dispatchId" in attempt ? permit.dispatchId === attempt.dispatchId : permit.revision === attempt.revision)
            ) {
                permits.delete(scope.conversationKey);
            }
        }
    };
}

export const GOAL_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
  body { margin: 0; padding: 12px; }
  h2 { font-size: 16px; margin: 0 0 8px; }
  button { font: inherit; padding: 8px 12px; }
</style>
</head>
<body>
<h2 id="heading">AutoDev goal transport probe</h2>
<p id="summary">Test one harmless follow-up in this conversation. The optional no-click diagnostic requires an explicitly requested, single-use permit. No development action or continuation loop is enabled.</p>
<button id="send" type="button" disabled>Send test message</button>
<p id="status" role="status">Connecting to ChatGPT…</p>
<script>
(() => {
  const heading = document.getElementById("heading");
  const summary = document.getElementById("summary");
  const button = document.getElementById("send");
  const status = document.getElementById("status");
  let ready = false;
  let mode = "none";
  let toolReady = false;
  let automatic = false;
  let claimStarted = false;
  let claimPending = false;
  let messagePending = false;
  let continuationState = null;
  let settlementReport;
  let interrupted = false;
  let probeSettlementToken;
  let deadline = 0;
  let deadlineTimer;
  const acknowledgmentTimeout = 15_000;
  let serverTools = false;
  let sent = false;
  let closed = false;
  let nextRpcId = 10;
  const post = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const hasResultObject = (response) => !Object.hasOwn(response, "error")
    && response.result !== null
    && typeof response.result === "object"
    && !Array.isArray(response.result);
  const hasSuccessfulResult = (response) => hasResultObject(response)
    && (response.result.isError === undefined || response.result.isError === false);
  const stopWaiting = () => {
    clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  };
  const finishSettlementReport = (recorded) => {
    clearTimeout(settlementReport.timer);
    settlementReport.ids.length = 0;
    if (!recorded && !interrupted) {
      status.textContent += " Gateway settlement could not be confirmed.";
    }
  };
  const sendSettlementReport = () => {
    const id = ++nextRpcId;
    settlementReport.ids.push(id);
    post({
      id,
      method: "tools/call",
      params: settlementReport.params
    });
    if (interrupted) return;
    settlementReport.timer = setTimeout(() => {
      if (settlementReport.ids.length === 1) sendSettlementReport();
      else finishSettlementReport(false);
    }, acknowledgmentTimeout);
  };
  const reportSettlement = (name, args) => {
    if (settlementReport || !serverTools) return;
    settlementReport = { ids: [], params: { name, arguments: args } };
    sendSettlementReport();
  };
  const reportContinuationSettlement = (outcome, reason) => {
    if (mode !== "continuation" || !continuationState?.settlementToken) return;
    reportSettlement("${qualifyWorkspaceTool(GOAL_CONTINUE_BRIDGE_TOOL)}", {
      action: "settle",
      dispatchId: continuationState.dispatchId,
      settlementToken: continuationState.settlementToken,
      outcome,
      ...(reason ? { reason } : {})
    });
  };
  const reportProbeBridgeOutcome = (outcome, ambiguity) => {
    if (mode !== "probe" || !probeSettlementToken) return;
    const settlementToken = probeSettlementToken;
    probeSettlementToken = undefined;
    reportSettlement("${qualifyWorkspaceTool(GOAL_UI_CLAIM_TOOL)}", { settlementToken, outcome, ...(ambiguity && { ambiguity }) });
  };
  const fail = (message, settleOutcome, ambiguity) => {
    stopWaiting();
    closed = true;
    button.disabled = true;
    status.textContent = message;
    if (settleOutcome) {
      reportContinuationSettlement(settleOutcome, message);
      reportProbeBridgeOutcome(settleOutcome, ambiguity);
    }
  };
  const interrupt = (reason) => {
    interrupted = true;
    clearTimeout(settlementReport?.timer);
    if (closed) return;
    if (messagePending) {
      fail("Interrupted after submission; delivery is unknown. No retry.", "ambiguous", { reason });
    } else if (!sent) {
      fail("Interrupted. No message sent. No retry.");
    } else {
      closed = true;
    }
  };
  const waitForAcknowledgment = (timeoutMessage, settleOutcome, ambiguity) => {
    stopWaiting();
    deadline = Date.now() + acknowledgmentTimeout;
    deadlineTimer = setTimeout(() => fail(timeoutMessage, settleOutcome, ambiguity), acknowledgmentTimeout);
  };
  const claimTimeout = "Claim acknowledgment missing or late. No message sent. No retry.";
  const messageTimeout = "Message acknowledgment missing or late; delivery is unknown. No retry.";
  const acknowledgmentTimeoutReason = { reason: "acknowledgment_timeout" };
  const enterContinuationUi = (summaryText) => {
    mode = "continuation";
    heading.textContent = "AutoDev goal continuation";
    summary.textContent = summaryText;
    button.textContent = "Continue goal";
  };
  const continuationStopReasons = {
    completed_verified: "Goal is already completed.",
    user_paused: "Goal is paused.",
    operator_paused: "Goal is paused by an operator.",
    user_cancelled: "Goal was cancelled.",
    operator_cancelled: "Goal was cancelled by an operator.",
    budget_continuations_exhausted: "Goal stopped: maximum continuation turns reached.",
    budget_wall_time_exhausted: "Goal stopped: maximum active time reached.",
    budget_no_progress_exhausted: "Goal stopped: no-progress continuation limit reached.",
    provider_quota_or_rate_limit: "Goal stopped: provider quota or rate limit reached.",
    human_input_or_approval_required: "Goal stopped: human input or approval is required.",
    external_blocker: "Goal stopped due to an external blocker.",
    transport_unavailable: "Goal stopped: continuation transport is unavailable.",
    transport_ambiguous: "Previous continuation outcome is ambiguous; reconcile the goal before continuing."
  };
  const continuationWaitReasons = {
    dispatch_in_flight: "A continuation dispatch is already in flight. Wait for it to settle.",
    active_work_in_progress: "Active workspace work is still in progress. Wait before continuing.",
    human_input_or_approval_required: "Human input or approval is required before continuing."
  };
  const continuationNotReadyReason = (result, isError) => {
    if (isError) return "Continuation request returned an error. No continuation sent.";
    if (result?.requiresReconciliation === true || result?.stopCode === "transport_ambiguous") {
      return continuationStopReasons.transport_ambiguous;
    }
    if (typeof result?.waitReason === "string") {
      return Object.hasOwn(continuationWaitReasons, result.waitReason)
        ? continuationWaitReasons[result.waitReason]
        : "Continuation is waiting for current work to settle.";
    }
    if (result?.stopped === true) {
      return typeof result.stopCode === "string" && Object.hasOwn(continuationStopReasons, result.stopCode)
        ? continuationStopReasons[result.stopCode]
        : "Goal is stopped; continuation is not eligible.";
    }
    if (
      result?.stopCode === "transport_unavailable" ||
      result?.continuationTransport === "unavailable" ||
      result?.continuationTransport === "unqualified"
    ) {
      return "Continuation transport is unavailable or unqualified for this request.";
    }
    if (typeof result?.stopCode === "string" && Object.hasOwn(continuationStopReasons, result.stopCode)) {
      return continuationStopReasons[result.stopCode];
    }
    if (result?.continuationReady === true) {
      return "Continuation response is missing required authorization details. No continuation sent.";
    }
    return "Continuation is not ready. No continuation sent.";
  };
  const refresh = () => {
    if (mode === "continuation") {
      button.textContent = "Continue goal";
      button.disabled = !ready || !toolReady || !serverTools || sent || claimStarted || closed;
      if (!button.disabled) {
        status.textContent = "Ready for user-confirmed continuation.";
      } else if (ready && toolReady && !serverTools && !sent && !claimStarted && !closed) {
        fail("Host capability unavailable. No continuation sent.");
      }
      return;
    }
    button.disabled = !ready || !toolReady || automatic || sent || closed;
    if (!button.disabled) status.textContent = "Ready for a user-confirmed test.";
  };
  const send = (customText) => {
    if (!ready || !toolReady || sent || closed) return;
    sent = true;
    button.disabled = true;
    status.textContent = "Request sent; awaiting host acknowledgment. Do not retry automatically.";
    messagePending = true;
    waitForAcknowledgment(messageTimeout, "ambiguous", acknowledgmentTimeoutReason);
    const text = customText ??
      "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files.";
    post({
      id: 2,
      method: "ui/message",
      params: {
        role: "user",
        content: [{ type: "text", text }]
      }
    });
  };
  const startContinuationClaim = () => {
    if (!ready || !toolReady || mode !== "continuation" || !continuationState || claimStarted || sent || closed) return;
    claimStarted = true;
    button.disabled = true;
    if (!serverTools) {
      fail("Host capability unavailable. No continuation sent.");
      return;
    }
    claimPending = true;
    waitForAcknowledgment(claimTimeout);
    status.textContent = "Authorizing single-use continuation dispatch…";
    post({
      id: 4,
      method: "tools/call",
      params: {
        name: "workspace__${GOAL_CONTINUE_BRIDGE_TOOL}",
        arguments: {
          action: "claim",
          dispatchId: continuationState.dispatchId,
          permit: continuationState.permit,
          expectedRevision: continuationState.expectedRevision
        }
      }
    });
  };
  const claimFailure = (response, isContinuation) => {
    if (Object.hasOwn(response, "error")) {
      const code = Number.isInteger(response.error?.code) ? " (" + response.error.code + ")" : "";
      return "Host RPC error" + code;
    }
    if (response.result?.isError === true) {
      const known = isContinuation
        ? [
            ["A platform conversation identity is required.", "Gateway did not receive conversation identity"],
            ["A workspace change is in progress; retry after it settles.", "Workspace change in progress"],
            ["An assigned workspace is required to access goals.", "No assigned workspace is bound to this conversation"],
            ["The workspace binding changed during continuation or verification.", "Workspace binding changed before claim completed"],
            ["Continuation permit is no longer valid for the active goal revision.", "Goal state or revision changed before claim"],
            ["Continuation permit is unavailable, expired, or already consumed.", "Continuation permit is unavailable, expired, or already consumed"],
            ["Workspace work is still in progress.", "Workspace work is still in progress"],
            ["Continuation dispatch is no longer pending claim.", "Continuation dispatch is no longer pending claim"]
          ]
        : [
            ["A platform conversation identity is required.", "Gateway did not receive conversation identity"],
            ["Diagnostic permit is unavailable, expired, or already consumed.", "Gateway rejected the permit or its binding"],
            ["A workspace change is in progress; retry after it settles.", "Workspace change in progress"],
            ["Clear the current goal before running an isolated transport probe.", "An active goal prevents the probe"]
          ];
      const items = Array.isArray(response.result.content) ? response.result.content : [];
      const match = known.find(([message]) =>
        items.some(item => item?.type === "text" && item.text === message)
      );
      return match ? match[1] : "Claim tool returned an unclassified error";
    }
    return "Claim response missing the required authorization result";
  };
  const handleClaimReply = (response) => {
    claimPending = false;
    stopWaiting();
    const sc = response.result?.structuredContent;
    const isContinuation = mode === "continuation";
    const authorized = hasSuccessfulResult(response) && typeof sc?.settlementToken === "string" &&
      (isContinuation ? sc.continuationAuthorized === true && typeof sc.prompt === "string" : sc.probeAuthorized === true);
    const isLate = Date.now() >= deadline;
    if (closed || isLate || !toolReady) {
      if (!closed) {
        fail(isLate ? claimTimeout : "Original tool result no longer ready. No message sent. No retry.");
      }
      if (authorized && isContinuation) {
        continuationState.settlementToken = sc.settlementToken;
        reportContinuationSettlement("cancelled", "The widget stopped before submitting a continuation message.");
      } else if (authorized) {
        probeSettlementToken = sc.settlementToken;
        reportProbeBridgeOutcome("not_sent");
      }
      return;
    }
    if (!authorized) {
      fail(claimFailure(response, isContinuation) + ". No message sent. No retry.");
      return;
    }
    if (isContinuation) {
      continuationState.settlementToken = sc.settlementToken;
      send(sc.prompt);
      return;
    }
    probeSettlementToken = sc.settlementToken;
    const probeId = sc.probeId;
    if (typeof probeId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(probeId)) {
      fail("Invalid diagnostic identifier. No message sent. No retry.", "not_sent");
      return;
    }
    send("AutoDev MCP Apps no-click transport probe. Reply exactly AUTODEV_GOAL_AUTO_PROBE_OK:" +
      probeId + ". Do not call tools or change any files.");
  };
  let enrollmentProof = null;
  let proofTimer;
  let proofRefreshTimer;
  let proofRefreshId = 100;
  let pendingEnrollment = null;
  const clearEnrollmentProof = () => {
    clearTimeout(proofTimer);
    clearTimeout(proofRefreshTimer);
    proofTimer = undefined;
    proofRefreshTimer = undefined;
    enrollmentProof = null;
    pendingEnrollment = null;
  };
  const scheduleProofRefresh = (enrollment) => {
    if (closed || interrupted || !ready || !serverTools ||
        enrollment?.state !== "awaiting_identity" ||
        typeof enrollment.enrollmentId !== "string" ||
        !Number.isFinite(Date.parse(enrollment.expiresAt)) ||
        Date.parse(enrollment.expiresAt) <= Date.now()) return;
    clearTimeout(proofRefreshTimer);
    pendingEnrollment = enrollment;
    proofRefreshTimer = setTimeout(() => {
      if (closed || interrupted || enrollmentProof || pendingEnrollment !== enrollment ||
          Date.parse(enrollment.expiresAt) <= Date.now()) return;
      post({
        id: ++proofRefreshId,
        method: "tools/call",
        params: { name: "${qualifyWorkspaceTool("get_goal")}", arguments: { enrollmentProofFor: enrollment.enrollmentId } }
      });
      // Bounded, non-mutating retrieval of the same request. Late replies
      // from a prior attempt cannot replace the current enrollment identity.
      scheduleProofRefresh(enrollment);
    }, 10000);
  };
  const deliverEnrollmentProof = () => {
    clearTimeout(proofTimer);
    const proof = enrollmentProof;
    if (!proof || Date.parse(proof.expiresAt) <= Date.now() || interrupted || closed) return;
    const schedule = () => {
      if (enrollmentProof === proof) proofTimer = setTimeout(deliverEnrollmentProof, 5000);
    };
    // Use Chrome's native externally_connectable messaging. The extension
    // receives browser-attested sender tab/frame/document identity; neither
    // the widget nor the model supplies a conversation URL.
    const runtime = window.chrome?.runtime;
    if (typeof runtime?.sendMessage !== "function") {
      status.textContent = "Browser identity bridge unavailable.";
      schedule();
      return;
    }
    try {
      schedule();
      runtime.sendMessage(proof.extensionId, {
        type: "autodev-enrollment-proof-v1",
        token: proof.token,
        expiresAt: proof.expiresAt
      }, (receipt) => {
        if (enrollmentProof !== proof) return;
        const error = runtime.lastError;
        status.textContent = !error && receipt?.accepted === true
          ? "Browser identity proof submitted; waiting for verification."
          : "Browser identity bridge unavailable; waiting for reconnection.";
        // The already scheduled retry is non-mutating; the bridge deduplicates it.
      });
    } catch {
      status.textContent = "Browser identity bridge unavailable.";
    }
  };
  const publishEnrollmentProof = (result, metadata) => {
    if (closed || interrupted || result?.status !== "enrollment_pending") return false;
    const enrollment = result.enrollment;
    const proof = metadata?.autodevEnrollmentProof;
    if (
      enrollment?.state !== "awaiting_identity" ||
      proof?.enrollmentId !== enrollment.enrollmentId ||
      proof?.expiresAt !== enrollment.expiresAt ||
      typeof proof?.token !== "string" ||
      !/^[0-9a-f]{64}$/.test(proof.token) ||
      typeof proof.extensionId !== "string" ||
      !/^[a-p]{32}$/.test(proof.extensionId) ||
      !Number.isFinite(Date.parse(proof.expiresAt)) ||
      Date.parse(proof.expiresAt) <= Date.now()
    ) return false;
    heading.textContent = "AutoDev goal enrollment";
    summary.textContent = "The request is retained while the browser identity is verified.";
    button.hidden = true;
    status.textContent = "Waiting for authenticated browser identity.";
    if (enrollmentProof?.token !== proof.token || enrollmentProof?.extensionId !== proof.extensionId) {
      clearEnrollmentProof();
      enrollmentProof = proof;
      deliverEnrollmentProof();
    }
    return true;
  };
  // Both host delivery surfaces must recover a pending enrollment even when
  // the initial tool result arrives without its private proof metadata.
  const observePendingEnrollment = (result, ...metadata) => {
    if (closed || interrupted || result?.status !== "enrollment_pending") return false;
    if (metadata.some((meta) => publishEnrollmentProof(result, meta))) return true;
    const enrollment = result.enrollment;
    if (enrollmentProof && enrollmentProof.enrollmentId === enrollment?.enrollmentId &&
        enrollmentProof.expiresAt === enrollment?.expiresAt) return true;
    if (enrollmentProof) clearEnrollmentProof();
    heading.textContent = "AutoDev goal enrollment";
    button.hidden = true;
    summary.textContent = "The request is retained without browser mutation.";
    status.textContent = "Host identity proof is not available; waiting for the bridge.";
    scheduleProofRefresh(enrollment);
    return true;
  };
  const hostEnrollmentMetadata = () => {
    const envelope = window.openai?.toolResponseMetadata;
    return envelope?.mcp_tool_result?._meta ?? envelope?.call_tool_result?._meta ?? envelope?._meta ?? envelope;
  };
  const readHostEnrollmentResult = () => observePendingEnrollment(window.openai?.toolOutput, hostEnrollmentMetadata());
  window.addEventListener("openai:set_globals", readHostEnrollmentResult);
  window.addEventListener("pagehide", clearEnrollmentProof);
  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.jsonrpc !== "2.0") return;
    const data = event.data;
    if (data.method === "ui/resource-teardown") {
      clearEnrollmentProof();
      interrupt("resource_teardown");
      post({ id: data.id, result: {} });
    } else if (data.method === "ui/notifications/tool-cancelled") {
      clearEnrollmentProof();
      interrupt("tool_cancelled");
    } else if (data.method === "ping" && data.id !== undefined) {
      post({ id: data.id, result: {} });
    } else if (claimPending && !sent && data.method === undefined &&
      ((mode === "probe" && data.id === 3) || (mode === "continuation" && data.id === 4))) {
      handleClaimReply(data);
    } else if (!interrupted && data.method === undefined && settlementReport?.ids.includes(data.id)) {
      const receipt = data.result?.structuredContent;
      const recorded = hasSuccessfulResult(data) && (mode === "probe"
        ? receipt?.probeOutcomeRecorded === true
        : receipt?.settled === true && receipt.outcome === settlementReport.params.arguments.outcome);
      if (recorded || data.id === settlementReport.ids.at(-1)) finishSettlementReport(recorded);
    } else if (!interrupted && !closed && pendingEnrollment &&
      data.method === undefined && data.id === proofRefreshId) {
      const result = data.result?.structuredContent;
      if (result?.enrollment?.enrollmentId === pendingEnrollment.enrollmentId &&
          result.enrollment.expiresAt === pendingEnrollment.expiresAt) {
        publishEnrollmentProof({ ...result, status: "enrollment_pending" }, data.result?._meta);
      }
    } else if (closed) {
      return;
    } else if (data.id === 1 && data.method === undefined && !ready) {
      if (!hasSuccessfulResult(data) || data.result.protocolVersion !== "2026-01-26") {
        closed = true;
        status.textContent = "Host protocol not qualified.";
        return;
      }
      ready = true;
      serverTools = !!data.result.hostCapabilities?.serverTools;
      post({ method: "ui/notifications/initialized" });
      if (!readHostEnrollmentResult()) refresh();
    } else if (ready && data.method === "ui/notifications/tool-result") {
      const result = data.params?.structuredContent;
      if (observePendingEnrollment(result, data.params?._meta, hostEnrollmentMetadata())) return;
      clearEnrollmentProof();
      if (result?.status === "set" || result?.status === "updated") {
        heading.textContent = "AutoDev goal";
        summary.textContent = "Goal registered.";
        button.hidden = true;
        status.textContent = "";
        return;
      }
      if (
        !data.params?.isError &&
        result?.continuationReady === true &&
        typeof result.dispatchId === "string" &&
        typeof result.continuationPermit === "string" &&
        Number.isInteger(result.expectedRevision)
      ) {
        if (mode === "none") {
          toolReady = true;
          continuationState = {
            dispatchId: result.dispatchId,
            permit: result.continuationPermit,
            expectedRevision: result.expectedRevision
          };
          const title = typeof result.goalTitle === "string" ? result.goalTitle : "Active goal";
          const remaining = Number.isInteger(result.remainingWorkCount) ? result.remainingWorkCount : 0;
          const turnsLeft = Number.isInteger(result.continuationsRemaining) ? result.continuationsRemaining : 0;
          enterContinuationUi(
            title + " — " + remaining + " remaining item(s), " + turnsLeft + " continuation turn(s) remaining. Click Continue goal to send one bounded follow-up."
          );
          refresh();
        }
        return;
      }
      if (mode === "continuation") return;
      if (
        mode === "none" &&
        (typeof result?.continuationReady === "boolean" || typeof result?.continuationTransport === "string")
      ) {
        toolReady = false;
        enterContinuationUi("No continuation follow-up is available for this turn.");
        fail(continuationNotReadyReason(result, data.params?.isError === true));
        return;
      }
      toolReady = !data.params?.isError && result?.probeReady === true;
      if (toolReady) mode = "probe";
      if (toolReady && result.probeMode === "automatic" && !sent && !claimStarted) {
        automatic = true;
        claimStarted = true;
        refresh();
        if (!serverTools || typeof result.probePermit !== "string") {
          closed = true;
          status.textContent = "Host capability or permit unavailable. No automatic test sent.";
          return;
        }
        claimPending = true;
        waitForAcknowledgment(claimTimeout);
        status.textContent = "Requesting one-time diagnostic authorization…";
        post({
          id: 3,
          method: "tools/call",
          params: {
            name: "workspace__${GOAL_UI_CLAIM_TOOL}",
            arguments: { permit: result.probePermit, widgetResourceUri: "${GOAL_UI_URI}" }
          }
        });
      } else {
        refresh();
      }
    } else if (data.id === 2 && data.method === undefined && messagePending) {
      messagePending = false;
      stopWaiting();
      if (Date.now() >= deadline) {
        fail(messageTimeout, "ambiguous", acknowledgmentTimeoutReason);
        return;
      }
      if (!hasSuccessfulResult(data)) {
        if (hasResultObject(data) && data.result.isError === true) {
          fail("Host reported a send failure; delivery is unknown. No retry.", "ambiguous", { reason: "host_reported_failure" });
          return;
        }
        // The host's generic error response can cover failure after submission.
        // Only explicit refusal or validation errors establish rejection.
        const code = data.error?.code;
        const hasRpcError = !Object.hasOwn(data, "result") && Number.isInteger(code) &&
          code >= -2147483648 && code <= 2147483647;
        const rejected = hasRpcError &&
          (data.error.message === "Message sending denied" || data.error.message === "Invalid message format");
        if (rejected) {
          fail("Host rejected the message. No retry.", "denied");
          return;
        }
        const ambiguity = hasRpcError
          ? { reason: "rpc_error", rpcErrorCode: code }
          : { reason: "malformed_reply" };
        fail("Message delivery is unknown. No retry.", "ambiguous", ambiguity);
        return;
      }
      if (mode === "continuation") {
        reportContinuationSettlement("acknowledged");
        status.textContent = "Host acknowledged the continuation request.";
      } else {
        reportProbeBridgeOutcome("acknowledged");
        status.textContent = "Host acknowledged the request. Check the conversation for the test reply.";
      }
    }
  });
  button.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    if (mode === "continuation") {
      startContinuationClaim();
      return;
    }
    if (automatic) return;
    send();
  });
  if (parent === window) {
    status.textContent = "An MCP Apps host is required.";
    return;
  }
  post({
    id: 1,
    method: "ui/initialize",
    params: {
      appInfo: { name: "AutoDev goal transport probe", version: "${GOAL_UI_VERSION}" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }
  });
})();
</script>
</body>
</html>`;
