/**
 * Reviewed, static MCP App for qualifying the host's follow-up message bridge.
 * No workspace data, network access, automatic sends, or turn-readiness claims.
 */
export const GOAL_UI_TOOL = "render_goal_probe";
export const GOAL_UI_URI = "ui://autodev/goal-probe-v1.html";
export const GOAL_UI_MIME = "text/html;profile=mcp-app";
export const GOAL_UI_NAME = "AutoDev goal transport probe";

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
<p>Send one harmless test message to this conversation. No automatic continuation or development action is enabled.</p>
<button id="send" type="button" disabled>Send test message</button>
<p id="status" role="status">Connecting to ChatGPT…</p>
<script>
(() => {
  const button = document.getElementById("send");
  const status = document.getElementById("status");
  let ready = false;
  let toolReady = false;
  let sent = false;
  let closed = false;
  const post = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const refresh = () => {
    button.disabled = !ready || !toolReady || sent || closed;
    if (!button.disabled) status.textContent = "Ready for a user-confirmed test.";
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
      post({ method: "ui/notifications/initialized" });
      refresh();
    } else if (ready && data.method === "ui/notifications/tool-result") {
      toolReady = !data.params?.isError && data.params?.structuredContent?.probeReady === true;
      refresh();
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
    if (!event.isTrusted || !ready || !toolReady || sent || closed) return;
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
          text: "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files."
        }]
      }
    });
  });
  if (parent === window) {
    status.textContent = "An MCP Apps host is required.";
    return;
  }
  post({
    id: 1,
    method: "ui/initialize",
    params: {
      appInfo: { name: "AutoDev goal transport probe", version: "1.0.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }
  });
})();
</script>
</body>
</html>`;
