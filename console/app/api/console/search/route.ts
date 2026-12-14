import type { ControlApiSearchSource } from "@simulatorlife/autodev-core";
import { NextResponse } from "next/server.js";

import { fetchSearch } from "../../../../src/lib/server/control-api.ts";
import { readNodeContext } from "../../../_console.ts";

export const dynamic = "force-dynamic";

function unavailable(query: string, source: ControlApiSearchSource): NextResponse {
    return NextResponse.json({ query, results: [], unavailableSources: [source] }, { status: 503 });
}

/**
Resolve free-form search input (`?q=`) through the canonical `search`
operation, which infers whether it is a goal, task, session, workspace,
provider, model, role or another AutoDev resource.
*/
export async function GET(request: Request): Promise<NextResponse> {
    const query = (new URL(request.url).searchParams.get("q") ?? "").trim();
    try {
        const { config } = readNodeContext("/providers");
        if (config === null) return unavailable(query, "configuration");
        const result = await fetchSearch(query, config);
        if (result.kind !== "ok") return unavailable(query, "endpoint");
        return NextResponse.json({ query, results: result.data.results, unavailableSources: result.data.unavailableSources });
    } catch {
        return unavailable(query, "endpoint");
    }
}
