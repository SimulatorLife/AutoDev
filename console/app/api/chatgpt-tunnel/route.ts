import { chatgptTunnelMutationSchema } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { readControlApiConfig, updateChatgptTunnel } from "../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../src/lib/server/mutation-rejection.ts";

function redirectTunnel(result: string): NextResponse {
    return redirectTo("/mcps?tunnel=" + result);
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) return redirectTunnel("failed");
    const form = await readStrictUrlEncodedFormBody(request, 32_768);
    if (!form) return redirectTunnel("failed");
    const entries = form.entries().toArray();
    if (new Set(entries.map(([key]) => key)).size !== entries.length) return redirectTunnel("failed");
    const mutation = chatgptTunnelMutationSchema.safeParse(Object.fromEntries(entries));
    if (!mutation.success) return redirectTunnel("failed");
    const config = readControlApiConfig();
    if (!config) return redirectTunnel("failed");
    const result = await updateChatgptTunnel(mutation.data, config, { timeoutMs: 250_000 });
    return redirectTunnel(result.kind === "ok" ? "ok" : "failed");
}
