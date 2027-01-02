import { mkdirSync } from "node:fs";
import path from "node:path";

import { materializeRuntimeSourceGeneration } from "../../src/platform/runtime-source-generation.ts";
import { RUNTIME_QUOTA_AUTHORITY } from "../../src/shared/runtime-source-release.ts";

export function routerWorkerTree(home: string, source: string, quotaAuthority: string | null = RUNTIME_QUOTA_AUTHORITY) {
    const nodeModules = path.join(home, ".deps-0000000000000000", "node_modules");
    mkdirSync(nodeModules, { recursive: true });
    const files = new Map([
        ["router/server.ts", source],
        ["router/ingress-main.ts", ""],
        [
            "package.json",
            JSON.stringify({
                name: "@simulatorlife/autodev-runtime",
                type: "module",
                ...(quotaAuthority !== null && { autodevQuotaAuthority: quotaAuthority })
            }) + "\n"
        ]
    ]);
    return { files, nodeModules };
}

export function publishRouterWorker(home: string, source: string, quotaAuthority?: string | null): string {
    const { generation } = materializeRuntimeSourceGeneration(home, routerWorkerTree(home, source, quotaAuthority));
    return path.join(home, generation, "router", "server.ts");
}
