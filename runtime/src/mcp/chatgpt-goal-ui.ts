import { randomUUID } from "node:crypto";

/** Diagnostic scope is not a workspace grant. A null binding represents an
 * authenticated conversation with no usable workspace authorization. */
export interface GoalProbeScope {
  readonly conversationKey: string;
  readonly role: string;
  readonly workspace: string | null;
  readonly session: string | null;
}

/**
Reviewed, static MCP App for qualifying the host's follow-up message bridge.
No workspace data, network access, production continuation or readiness claims.
*/
export const GOAL_UI_TOOL = "render_goal_probe";
export const GOAL_UI_CLAIM_TOOL = "claim_goal_probe";
export const GOAL_UI_URI = "ui://autodev/goal-probe-v3.html";
export const GOAL_UI_MIME = "text/html;profile=mcp-app";
export const GOAL_UI_NAME = "AutoDev goal transport probe";

const PROBE_TTL_MS = 60_000;
const MAX_PROBE_PERMITS = 256;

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
      scope: string;
      revision: number | null;
      expiresAt: number;
      consumed: boolean;
    }
  >();
  const scopeKey = (scope: GoalProbeScope) =>
    JSON.stringify([scope.role, scope.workspace, scope.session]);
  const prune = (time: number) => {
    for (const [key, permit] of permits) {
      if (permit.expiresAt <= time) permits.delete(key);
    }
  };
  return {
    issue(scope: GoalProbeScope, revision: number | null): string {
      const time = now();
      prune(time);
      if (permits.has(scope.conversationKey))
        throw new Error(
          "A recent probe already exists; do not retry automatically."
        );
      if (permits.size >= MAX_PROBE_PERMITS)
        throw new Error("The goal probe permit limit is reached.");
      const token = randomUUID();
      permits.set(scope.conversationKey, {
        token,
        scope: scopeKey(scope),
        revision,
        expiresAt: time + PROBE_TTL_MS,
        consumed: false
      });
      return token;
    },
    claim(scope: GoalProbeScope, token: string, revision: number | null): boolean {
      prune(now());
      const permit = permits.get(scope.conversationKey);
      if (
        !permit ||
        permit.consumed ||
        permit.token !== token ||
        permit.scope !== scopeKey(scope) ||
        permit.revision !== revision
      )
        return false;
      permit.consumed = true;
      return true;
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
<h2>AutoDev goal transport probe</h2>
<p>Test one harmless follow-up in this conversation. The optional no-click diagnostic requires an explicitly requested, single-use permit. No development action or continuation loop is enabled.</p>
<button id="send" type="button" disabled>Send test message</button>
<p id="status" role="status">Connecting to ChatGPT…</p>
<script>
(() => {
  const button = document.getElementById("send");
  const status = document.getElementById("status");
  let ready = false;
  let toolReady = false;
  let automatic = false;
  let claimStarted = false;
  let claimPending = false;
  let claimDeadline = 0;
  let serverTools = false;
  let sent = false;
  let closed = false;
  const post = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const refresh = () => {
    button.disabled = !ready || !toolReady || automatic || sent || closed;
    if (!button.disabled) status.textContent = "Ready for a user-confirmed test.";
  };
  const send = () => {
    if (!ready || !toolReady || sent || closed) return;
    sent = true;
    button.disabled = true;
    status.textContent = "Request sent; awaiting host acknowledgment. Do not retry automatically.";
    post({
      id: 2,
      method: "ui/message",
      params: {
        role: "user",
        content: [{
          type: "text",
          text: automatic
            ? "AutoDev MCP Apps no-click transport probe. Reply exactly AUTODEV_GOAL_AUTO_PROBE_OK. Do not call tools or change any files."
            : "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files."
        }]
      }
    });
  };
  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.jsonrpc !== "2.0" || closed) return;
    const data = event.data;
    if (data.method === "ui/resource-teardown") {
      closed = true;
      button.disabled = true;
      post({ id: data.id, result: {} });
    } else if (data.method === "ping" && data.id !== undefined) {
      post({ id: data.id, result: {} });
    } else if (data.id === 1 && data.method === undefined && !ready) {
      if (data.error || data.result?.protocolVersion !== "2026-01-26") {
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
      toolReady = !data.params?.isError && result?.probeReady === true;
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
        claimDeadline = Date.now() + 15_000;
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
      // Report bounded, non-sensitive failure categories, never raw host
      // payloads, permit tokens, or request metadata. Do not weaken admission.
      let failure;
      if (!toolReady) {
        failure = "Original probe result no longer ready";
      } else if (Date.now() >= claimDeadline) {
        failure = "Claim acknowledgment arrived after the deadline";
      } else if (data.error) {
        const code = Number.isInteger(data.error.code) ? " (" + data.error.code + ")" : "";
        failure = "Host RPC error" + code;
      } else if (data.result?.isError) {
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
      } else if (data.result?.structuredContent?.probeAuthorized !== true) {
        failure = "Claim response missing the required authorization result";
      }
      if (failure) {
        closed = true;
        button.disabled = true;
        status.textContent = failure + ". No message sent. No retry.";
        return;
      }
      send();
    } else if (data.method === "ui/notifications/tool-cancelled") {
      closed = true;
      button.disabled = true;
      status.textContent = "Probe cancelled.";
    } else if (data.id === 2 && data.method === undefined && sent) {
      status.textContent = data.error || data.result?.isError || !data.result
        ? "Host rejected the message or delivery is unknown. No retry."
        : "Host acknowledged the request. Check the conversation for the test reply.";
    }
  });
  button.addEventListener("click", (event) => {
    if (!event.isTrusted || automatic) return;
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
      appInfo: { name: "AutoDev goal transport probe", version: "3.0.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }
  });
})();
</script>
</body>
</html>`;
