import { randomUUID } from "node:crypto";

import { CONTINUATION_PERMIT_TTL_MS } from "./chatgpt-goals.ts";

/**
Diagnostic scope is not a workspace grant. A null binding represents an
authenticated conversation with no usable workspace authorization.
*/
export interface GoalProbeScope {
  readonly conversationKey: string;
  readonly role: string;
  readonly workspace: string | null;
  readonly session: string | null;
}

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
export const GOAL_UI_URI = "ui://autodev/goal-probe-v4-1.html";
export const GOAL_UI_MIME = "text/html;profile=mcp-app";
export const GOAL_UI_NAME = "AutoDev goal transport probe";

const PROBE_TTL_MS = 60_000;
const PROBE_RECEIPT_RETENTION_MS = 10 * 60_000;
const MAX_PROBE_PERMITS = 256;
const MAX_CONTINUATION_PERMITS = 256;

const scopeKey = (scope: GoalProbeScope) =>
  JSON.stringify([scope.role, scope.workspace, scope.session]);

/**
Single-use diagnostic permits survive UI/backend remounts within the
gateway generation. A restart discards outstanding unclaimed permits,
so an old rendered component cannot obtain a new claim after recovery.
No retries or goals are scheduled by this diagnostic.
*/
export function createGoalProbePermits(now: () => number = Date.now) {
  const permits = new Map<
    string,
    {
      token: string;
      role: string;
      scope: string;
      revision: number | null;
      issuedAt: number;
      expiresAt: number;
      claimedAt: number | null;
    }
  >();
  const prune = (time: number) => {
    for (const [key, permit] of permits) {
      if (permit.expiresAt + PROBE_RECEIPT_RETENTION_MS <= time)
        permits.delete(key);
    }
  };
  return {
    issue(scope: GoalProbeScope, revision: number | null): string {
      const time = now();
      prune(time);
      const previous = permits.get(scope.conversationKey);
      if (previous && previous.expiresAt > time)
        throw new Error(
          "A recent probe already exists; do not retry automatically."
        );
      // Keep bounded diagnostic receipts after expiry, but never let an
      // expired receipt consume capacity needed for a fresh explicit probe.
      if (!previous && permits.size >= MAX_PROBE_PERMITS) {
        const expired = [...permits].find(
          ([, entry]) => entry.expiresAt <= time
        );
        if (!expired)
          throw new Error("The goal probe permit limit is reached.");
        permits.delete(expired[0]);
      }
      const token = randomUUID();
      permits.set(scope.conversationKey, {
        token,
        role: scope.role,
        scope: scopeKey(scope),
        revision,
        issuedAt: time,
        expiresAt: time + PROBE_TTL_MS,
        claimedAt: null
      });
      return token;
    },
    claim(
      scope: GoalProbeScope,
      token: string,
      revision: number | null
    ): boolean {
      const time = now();
      prune(time);
      const permit = permits.get(scope.conversationKey);
      if (
        !permit ||
        permit.expiresAt <= time ||
        permit.claimedAt !== null ||
        permit.token !== token ||
        permit.scope !== scopeKey(scope) ||
        permit.revision !== revision
      )
        return false;
      permit.claimedAt = time;
      return true;
    },
    // Only server-observed issuance/consumption is reported. The host's
    // ui/message request and actual subsequent turn are not visible here.
    status(conversationKey: string, role: string) {
      const time = now();
      prune(time);
      const permit = permits.get(conversationKey);
      const hostDelivery = "not_observed" as const;
      if (!permit || permit.role !== role)
        return { status: "not_observed" as const, hostDelivery };
      return {
        status:
          permit.claimedAt === null
            ? permit.expiresAt <= time
              ? ("expired" as const)
              : ("issued" as const)
            : ("claimed" as const),
        issuedAt: new Date(permit.issuedAt).toISOString(),
        expiresAt: new Date(permit.expiresAt).toISOString(),
        claimedAt:
          permit.claimedAt === null
            ? null
            : new Date(permit.claimedAt).toISOString(),
        hostDelivery
      };
    }
  };
}

/**
Generation-local, single-use continuation permits bound to an active goal's
dispatchId, conversation, role, workspace, session, and exact revision.
Gateway restarts discard unclaimed permits cleanly.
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
      claimedAt: number | null;
    }
  >();
  const prune = (time: number) => {
    for (const [key, permit] of permits) {
      if (permit.expiresAt <= time) permits.delete(key);
    }
  };
  return {
    issue(
      scope: GoalContinuationPermitScope,
      dispatchId: string,
      revision: number,
      prompt: string
    ): string {
      const time = now();
      prune(time);
      if (
        !permits.has(scope.conversationKey) &&
        permits.size >= MAX_CONTINUATION_PERMITS
      ) {
        throw new Error("The goal continuation permit limit is reached.");
      }
      const token = randomUUID();
      permits.set(scope.conversationKey, {
        dispatchId,
        token,
        scope: scopeKey(scope),
        revision,
        prompt,
        expiresAt: time + CONTINUATION_PERMIT_TTL_MS,
        claimedAt: null
      });
      return token;
    },
    claim(
      scope: GoalContinuationPermitScope,
      dispatchId: string,
      token: string,
      revision: number
    ): { readonly authorized: true; readonly prompt: string } | null {
      const time = now();
      prune(time);
      const permit = permits.get(scope.conversationKey);
      if (
        !permit ||
        permit.expiresAt <= time ||
        permit.claimedAt !== null ||
        permit.dispatchId !== dispatchId ||
        permit.token !== token ||
        permit.scope !== scopeKey(scope) ||
        permit.revision !== revision
      ) {
        return null;
      }
      permit.claimedAt = time;
      return { authorized: true, prompt: permit.prompt };
    },
    invalidate(
      scope: GoalContinuationPermitScope,
      attempt: { dispatchId: string } | { revision: number }
    ): void {
      const permit = permits.get(scope.conversationKey);
      if (
        permit?.scope === scopeKey(scope) &&
        ("dispatchId" in attempt
          ? permit.dispatchId === attempt.dispatchId
          : permit.revision === attempt.revision)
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
  let deadline = 0;
  let deadlineTimer;
  const acknowledgmentTimeout = 15_000;
  let serverTools = false;
  let sent = false;
  let closed = false;
  let nextRpcId = 10;
  const post = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const hasSuccessfulResult = (response) => {
    const { result } = response;
    return !Object.hasOwn(response, "error")
      && result !== null
      && typeof result === "object"
      && !Array.isArray(result)
      && (result.isError === undefined || result.isError === false);
  };
  const stopWaiting = () => {
    clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  };
  const reportContinuationSettlement = (outcome, reason) => {
    if (mode !== "continuation" || !continuationState || continuationState.settled || !serverTools) return;
    continuationState.settled = true;
    post({
      id: ++nextRpcId,
      method: "tools/call",
      params: {
        name: "workspace__${GOAL_CONTINUE_BRIDGE_TOOL}",
        arguments: {
          action: "settle",
          dispatchId: continuationState.dispatchId,
          outcome,
          ...(reason ? { reason } : {})
        }
      }
    });
  };
  const fail = (message, settleOutcome) => {
    stopWaiting();
    closed = true;
    button.disabled = true;
    status.textContent = message;
    if (settleOutcome) reportContinuationSettlement(settleOutcome, message);
  };
  const interrupt = () => {
    if (closed) return;
    const continuation = mode === "continuation";
    if (messagePending) {
      fail("Interrupted after submission; delivery is unknown. No retry.", continuation ? "ambiguous" : undefined);
    } else if (!sent) {
      fail("Interrupted. No message sent. No retry.", continuation ? "cancelled" : undefined);
    } else {
      closed = true;
    }
  };
  const waitForAcknowledgment = (timeoutMessage, settleOutcome) => {
    stopWaiting();
    deadline = Date.now() + acknowledgmentTimeout;
    deadlineTimer = setTimeout(() => fail(timeoutMessage, settleOutcome), acknowledgmentTimeout);
  };
  const claimTimeout = "Claim acknowledgment missing or late. No message sent. No retry.";
  const messageTimeout = "Message acknowledgment missing or late; delivery is unknown. No retry.";
  const refresh = () => {
    if (mode === "continuation") {
      button.textContent = "Continue goal";
      button.disabled = !ready || !toolReady || !serverTools || sent || claimStarted || closed;
      if (!button.disabled) status.textContent = "Ready for user-confirmed continuation.";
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
    waitForAcknowledgment(messageTimeout, mode === "continuation" ? "ambiguous" : undefined);
    const text = typeof customText === "string"
      ? customText
      : automatic
        ? "AutoDev MCP Apps no-click transport probe. Reply exactly AUTODEV_GOAL_AUTO_PROBE_OK. Do not call tools or change any files."
        : "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files.";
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
      fail("Host capability unavailable. No continuation sent.", "denied");
      return;
    }
    claimPending = true;
    waitForAcknowledgment(claimTimeout, "denied");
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
  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.jsonrpc !== "2.0") return;
    const data = event.data;
    if (data.method === "ui/resource-teardown") {
      interrupt();
      post({ id: data.id, result: {} });
    } else if (data.method === "ping" && data.id !== undefined) {
      post({ id: data.id, result: {} });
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
      refresh();
    } else if (ready && data.method === "ui/notifications/tool-result") {
      const result = data.params?.structuredContent;
      if (
        !data.params?.isError &&
        result?.continuationReady === true &&
        typeof result.dispatchId === "string" &&
        typeof result.continuationPermit === "string" &&
        Number.isInteger(result.expectedRevision)
      ) {
        if (mode === "none") {
          mode = "continuation";
          toolReady = true;
          continuationState = {
            dispatchId: result.dispatchId,
            permit: result.continuationPermit,
            expectedRevision: result.expectedRevision,
            settled: false
          };
          heading.textContent = "AutoDev goal continuation";
          const title = typeof result.goalTitle === "string" ? result.goalTitle : "Active goal";
          const remaining = Number.isInteger(result.remainingWorkCount) ? result.remainingWorkCount : 0;
          const turnsLeft = Number.isInteger(result.continuationsRemaining) ? result.continuationsRemaining : 0;
          summary.textContent =
            title + " — " + remaining + " remaining item(s), " + turnsLeft + " continuation turn(s) remaining. Click Continue goal to send one bounded follow-up.";
          refresh();
        }
        return;
      }
      if (mode === "continuation") return;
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
            arguments: { permit: result.probePermit }
          }
        });
      } else {
        refresh();
      }
    } else if (data.id === 3 && data.method === undefined && claimPending && !sent) {
      claimPending = false;
      stopWaiting();
      // Report bounded, non-sensitive failure categories, never raw host
      // payloads, permit tokens, or request metadata. Do not weaken admission.
      let failure;
      if (!toolReady) {
        failure = "Original probe result no longer ready";
      } else if (Date.now() >= deadline) {
        fail(claimTimeout);
        return;
      } else if (Object.hasOwn(data, "error")) {
        const code = Number.isInteger(data.error?.code) ? " (" + data.error.code + ")" : "";
        failure = "Host RPC error" + code;
      } else if (data.result?.isError === true) {
        const known = [
          ["A platform conversation identity is required.", "Gateway did not receive conversation identity"],
          ["Diagnostic permit is unavailable, expired, or already consumed.", "Gateway rejected the permit or its binding"],
          ["A workspace change is in progress; retry after it settles.", "Workspace change in progress"],
          ["Clear the current goal before running an isolated transport probe.", "An active goal prevents the probe"]
        ];
        const items = Array.isArray(data.result.content) ? data.result.content : [];
        const match = known.find(([message]) =>
          items.some(item => item?.type === "text" && item.text === message)
        );
        failure = match ? match[1] : "Claim tool returned an unclassified error";
      } else if (!hasSuccessfulResult(data) || data.result.structuredContent?.probeAuthorized !== true) {
        failure = "Claim response missing the required authorization result";
      }
      if (failure) {
        fail(failure + ". No message sent. No retry.");
        return;
      }
      send();
    } else if (data.id === 4 && data.method === undefined && claimPending && !sent) {
      claimPending = false;
      stopWaiting();
      if (Date.now() >= deadline) {
        fail(claimTimeout, "denied");
        return;
      }
      const sc = data.result?.structuredContent;
      if (!hasSuccessfulResult(data) || sc?.continuationAuthorized !== true || typeof sc?.prompt !== "string") {
        fail("Continuation permit rejected or unavailable. No message sent. No retry.", "denied");
        return;
      }
      send(sc.prompt);
    } else if (data.method === "ui/notifications/tool-cancelled") {
      interrupt();
    } else if (data.id === 2 && data.method === undefined && messagePending) {
      messagePending = false;
      stopWaiting();
      if (Date.now() >= deadline) {
        fail(messageTimeout, mode === "continuation" ? "ambiguous" : undefined);
        return;
      }
      const failed = !hasSuccessfulResult(data);
      if (mode === "continuation") {
        const rejected = Object.hasOwn(data, "error")
          ? !Object.hasOwn(data, "result") && Number.isInteger(data.error?.code) && typeof data.error?.message === "string"
          : data.result?.isError === true;
        reportContinuationSettlement(
          failed ? (rejected ? "denied" : "ambiguous") : "acknowledged",
          failed ? "Host rejection or uncertain delivery" : undefined
        );
        status.textContent = failed
          ? "Host rejected the continuation or delivery is unknown. No retry."
          : "Host acknowledged the continuation request.";
      } else {
        status.textContent = failed
          ? "Host rejected the message or delivery is unknown. No retry."
          : "Host acknowledged the request. Check the conversation for the test reply.";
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
      appInfo: { name: "AutoDev goal transport probe", version: "4.1.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }
  });
})();
</script>
</body>
</html>`;
