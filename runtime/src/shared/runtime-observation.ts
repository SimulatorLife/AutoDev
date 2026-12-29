/**
Post an observation to the local Runtime.

The post carries the Runtime's local enrollment credential, which authorizes
observations only. It is best effort: without a credential, or with an
unusable Router port, nothing is sent, and the caller decides what a failed
post means for the host (always nothing -- observation never blocks work).

The poster is shared vocabulary: the hooks that observe a session and the
platform that reports one must post the same way, so it lives beside the
observation contracts rather than inside either producer.
*/
import { homedir } from "node:os";
import path from "node:path";

import { resolveServiceHost, resolveServicePort, serviceEndpointUrl } from "@simulatorlife/autodev-core";

import { readLocalAdmission } from "./local-admission.ts";

export async function postRuntimeObservation(pathname: string, observation: unknown, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
    const home = environment.HOME?.trim() || homedir();
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const admission = readLocalAdmission(codexHome);
    if (!admission) return;
    let endpoint: string;
    try {
        const host = resolveServiceHost(environment.CODEX_MODEL_ROUTER_HOST, "127.0.0.1", "CODEX_MODEL_ROUTER_HOST");
        const port = resolveServicePort(environment.CODEX_MODEL_ROUTER_PORT, {
            kind: "client-address",
            name: "CODEX_MODEL_ROUTER_PORT",
            fallback: 4100
        });
        endpoint = serviceEndpointUrl(host, port, pathname);
    } catch {
        return;
    }
    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            authorization: `Bearer ${admission.key}`,
            "content-type": "application/json"
        },
        body: JSON.stringify(observation),
        redirect: "error",
        signal: AbortSignal.timeout(1000)
    });
    await response.body?.cancel();
}
