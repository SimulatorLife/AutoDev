import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { ensureModelRouter, ingressControlSocketPath, readIngressControlSecret } from "@simulatorlife/autodev-runtime/platform";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import {
    type IngressActivationResponse,
    queryIngressStatus,
    rollbackIngressGeneration,
    uniqueGenerationId
} from "@simulatorlife/autodev-runtime/shared/router-ingress-client";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

/**
The Router effects used by the canonical Incur command definitions.
*/
export interface RouterCommandBackend {
    run(): number | Promise<number>;
    ensure(): number | Promise<number>;
    rollback(): Promise<IngressActivationResponse>;
}

/**
Reactivate the ingress's retained prior release through its authenticated
control socket. The new generation is named after the release it restores,
so a later install of that same release is recognised as already active.
*/
export async function rollbackRouterGeneration(environment: NodeJS.ProcessEnv = process.env): Promise<IngressActivationResponse> {
    const codexHome = environment.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
    const controlSocket = ingressControlSocketPath(codexHome);
    const token = readIngressControlSecret(codexHome);
    if (!token) throw new ConfigError("the Router ingress control secret is not installed; rollback needs the zero-downtime ingress");
    const status = await queryIngressStatus(controlSocket, token);
    if (!status) throw new ConfigError(`the Router ingress is not answering on ${controlSocket}`);
    if (!status.rollbackGenerationId) throw new ConfigError("the Router ingress retains no prior generation to roll back to");
    return rollbackIngressGeneration(controlSocket, token, uniqueGenerationId(status.rollbackGenerationId, status));
}

function runRouterServerProcess(environment: NodeJS.ProcessEnv): number {
    const entryPath = fileURLToPath(new URL("../router/server.ts", import.meta.url));
    return runCommandSync(process.execPath, [entryPath], { env: environment, stdio: "inherit" }).status ?? 1;
}

/**
Construct the real Router effects. Tests inject a RouterCommandBackend into
the canonical Incur CLI instead of starting services or opening host sockets.
*/
export function createRouterCommandBackend(
    environment: NodeJS.ProcessEnv = process.env,
    runServer: () => number | Promise<number> = () => runRouterServerProcess(environment)
): RouterCommandBackend {
    return {
        run: runServer,
        ensure: async () => {
            const result = await ensureModelRouter(environment, process.pid);
            if (result.exitCode !== 0) {
                writeErrorLine(result.message ?? `model router ensure: ${result.status}`);
                const logTail = result.logTail ?? [];
                for (const line of logTail) writeErrorLine(line);
            }
            return result.exitCode;
        },
        rollback: () => rollbackRouterGeneration(environment)
    };
}
