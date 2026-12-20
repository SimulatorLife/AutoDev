import { request } from "node:http";

import { REGISTRY_IDENTITY_ORIGIN } from "../../src/mcp/commands-registry-proxy.ts";

export interface RegistryProxyResponse {
    readonly status: number;
    readonly body: Buffer;
    json<T>(): T;
}

/**
Request `target` -- a registry-identity path such as `/pkg`, or an absolute
URL -- through the registry proxy at `endpoint`, the way a package manager
configured with the proxy as its HTTP proxy sends it: in absolute form.
*/
export function requestThroughRegistryProxy(endpoint: string, target: string, headers: Record<string, string> = {}): Promise<RegistryProxyResponse> {
    const proxy = new URL(endpoint);
    const path = target.startsWith("/") ? `${REGISTRY_IDENTITY_ORIGIN}${target}` : target;
    return new Promise((resolve, reject) => {
        const outgoing = request({ host: proxy.hostname, port: proxy.port, method: "GET", path, headers }, (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
            });
            response.on("end", () => {
                const body = Buffer.concat(chunks);
                resolve({ status: response.statusCode ?? 0, body, json: <T>() => JSON.parse(body.toString("utf8")) as T });
            });
            response.on("error", reject);
        });
        outgoing.on("error", reject);
        outgoing.end();
    });
}
