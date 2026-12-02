import {
  CHATGPT_TUNNEL_CONTROL_PATH,
  type ChatgptTunnelMutation
} from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import {
  postControlApi,
  readControlApiConfig
} from "../../../src/lib/server/control-api.ts";
import {
  isSameOriginMutation,
  readStrictUrlEncodedFormBody
} from "../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../src/lib/server/mutation-rejection.ts";

const EXPECTED_REVISION_PATTERN = /^[a-f0-9]{64}$/u;
const SIMPLE_TUNNEL_ACTIONS = new Set(["enable", "disable", "forget"]);

function isSimpleTunnelAction(
  action: string | null
): action is "enable" | "disable" | "forget" {
  return action !== null && SIMPLE_TUNNEL_ACTIONS.has(action);
}

function redirectTunnel(result: string): NextResponse {
  return redirectTo("/mcps?tunnel=" + result);
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isSameOriginMutation(request)) return redirectTunnel("failed");
  const form = await readStrictUrlEncodedFormBody(request, 32_768);
  if (
    !form ||
    form.getAll("action").length !== 1 ||
    form.getAll("expectedRevision").length !== 1
  )
    return redirectTunnel("failed");
  const action = form.get("action");
  const expectedRevision = form.get("expectedRevision") ?? "";
  if (!EXPECTED_REVISION_PATTERN.test(expectedRevision))
    return redirectTunnel("failed");
  let mutation: ChatgptTunnelMutation;
  if (isSimpleTunnelAction(action)) {
    if (form.size !== 2) return redirectTunnel("failed");
    mutation = { action, expectedRevision };
  } else if (action === "rotate") {
    const runtimeKey = form.get("runtimeKey");
    if (
      !runtimeKey ||
      form.size !== 3 ||
      form.getAll("runtimeKey").length !== 1
    )
      return redirectTunnel("failed");
    mutation = { action, expectedRevision, runtimeKey };
  } else return redirectTunnel("failed");
  const config = readControlApiConfig();
  if (!config) return redirectTunnel("failed");
  const result = await postControlApi(
    CHATGPT_TUNNEL_CONTROL_PATH,
    mutation,
    config,
    { timeoutMs: 250_000 }
  );
  return redirectTunnel(result.kind === "ok" ? "ok" : "failed");
}
