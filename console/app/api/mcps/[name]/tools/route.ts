import { type NextRequest, NextResponse } from "next/server.js";

import { fetchMcpToolInventory, readControlApiConfig } from "../../../../../src/lib/server/control-api.ts";

const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_request: NextRequest, context: { readonly params: Promise<{ readonly name: string }> }): Promise<NextResponse> {
    const { name } = await context.params;
    if (!MCP_SERVER_NAME_PATTERN.test(name)) {
        return NextResponse.json({ error: "invalid_mcp_server" }, { status: 400 });
    }

    const config = readControlApiConfig();
    if (!config) {
        return NextResponse.json({ error: "mcp_inventory_unavailable" }, { status: 503 });
    }

    const result = await fetchMcpToolInventory(name, config);
    if (result.kind === "ok") {
        return NextResponse.json(result.data, { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json({ error: "mcp_inventory_unavailable" }, { status: result.kind === "http-error" && result.status === 404 ? 404 : 503 });
}
