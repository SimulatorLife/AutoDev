import {
  EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH,
  type ExternalWorkspaceAdmissionMutation
} from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import {
  postControlApi,
  readControlApiConfig
} from "../../../../src/lib/server/control-api.ts";
import {
  isSameOriginMutation,
  readStrictUrlEncodedFormBody
} from "../../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../../src/lib/server/mutation-rejection.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const redirect = (result: string) => redirectTo("/mcps?external=" + result);
  if (!isSameOriginMutation(request)) return redirect("failed");
  const form = await readStrictUrlEncodedFormBody(request, 32_768);
  if (
    !form ||
    form.getAll("action").length !== 1 ||
    form.getAll("expectedRevision").length !== 1 ||
    form.getAll("conversationKey").length !== 1 ||
    form.getAll("role").length !== 1
  ) {
    return redirect("failed");
  }
  const action = form.get("action");
  const expectedRevision = form.get("expectedRevision") ?? "";
  const conversationKey = (form.get("conversationKey") ?? "").trim().toLowerCase();
  const role = (form.get("role") ?? "").trim().toLowerCase();
  if (
    !/^[a-f0-9]{64}$/u.test(expectedRevision) ||
    !/^[0-9a-f]{24}$/u.test(conversationKey) ||
    !/^[a-z0-9-]+$/u.test(role)
  ) {
    return redirect("failed");
  }

  let mutation: ExternalWorkspaceAdmissionMutation;
  if (action === "revoke") {
    if (form.size !== 4) return redirect("failed");
    mutation = { action: "revoke", expectedRevision, conversationKey, role };
  } else if (action === "admit") {
    const workspace = (form.get("workspace") ?? "").trim();
    const rebindValues = form.getAll("rebind");
    const allowedSize = rebindValues.length === 0 ? 5 : 6;
    if (
      !workspace ||
      form.getAll("workspace").length !== 1 ||
      rebindValues.length > 1 ||
      form.size !== allowedSize
    ) {
      return redirect("failed");
    }
    const rebind = rebindValues[0] === "1" || rebindValues[0] === "on";
    mutation = {
      action: "admit",
      expectedRevision,
      conversationKey,
      role,
      workspace,
      ...(rebind && { rebind: true })
    };
  } else {
    return redirect("failed");
  }

  const config = readControlApiConfig();
  if (!config) return redirect("failed");
  const result = await postControlApi(
    EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH,
    mutation,
    config,
    { timeoutMs: 30_000 }
  );
  return redirect(result.kind === "ok" ? "ok" : "failed");
}
