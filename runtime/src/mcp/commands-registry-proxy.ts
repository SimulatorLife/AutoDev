/**
A loopback package-registry proxy.

Dependency installation is a required capability, and a sandbox that denies
the network outright cannot provide it. macOS Seatbelt can restrict an
outbound connection to a *port*, but it cannot restrict it to a *host*, so
granting a sandboxed package manager general outbound access would hand the
whole internet to every script the registry's packages run.

This proxy closes that gap without weakening the sandbox: the confined
child may reach one loopback port and nothing else, and this trusted
process is the only thing that speaks to the registry. It forwards package
metadata and tarballs for the configured registry, refuses every other path,
forwards no credentials, and rewrites the tarball URLs in the metadata so
the child keeps resolving them through the proxy.

The child is pointed at a registry identity that never changes,
`http://registry.autodev.invalid/` (the `.invalid` domain never resolves),
and reaches it through this proxy as its HTTP proxy, so every request
arrives here in absolute form. The proxy's own port changes on every start;
were it the registry URL, pnpm -- which keys its metadata cache by registry
URL -- would cache a full copy of every packument per port (observed
2026-12-19: 55 such copies, about 13 GB, in one workspace's command cache)
and never reuse one.
*/
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { asRecord } from "@simulatorlife/autodev-core";

/**
The npm path shapes the proxy admits.
*/
const PACKAGE_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,213}$/u;
const ARTIFACT_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,255}$/u;
const ENCODED_SCOPE_SEPARATOR_PATTERN = /^@([^%/]+)%2[fF]([^%/]+)$/u;

/**
A single npm name segment, with no path separators or URL escapes.
*/
function isPackageSegment(value: string): boolean {
    return PACKAGE_SEGMENT_PATTERN.test(value);
}

/**
npm version/tag and tarball segments may contain semver's + character.
*/
function isArtifactSegment(value: string): boolean {
    return ARTIFACT_SEGMENT_PATTERN.test(value);
}

const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
/**
How many requests the proxy relays at once; more are refused as busy. A
confined package manager is told the same number, so it never asks for more
than the proxy serves.
*/
export const REGISTRY_PROXY_MAX_ACTIVE_REQUESTS = 8;
export const REGISTRY_PROXY_UPSTREAM_DEADLINE_MS = 120_000;
export const REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS = REGISTRY_PROXY_UPSTREAM_DEADLINE_MS + 5000;

/**
The failure a caller sees when the registry's response is larger than the
kind's byte limit allows.
*/
const RESPONSE_EXCEEDS_LIMIT = "registry response exceeds limit";

/**
The registry origin the confined child is configured with. Only the proxy
serves it.
*/
export const REGISTRY_IDENTITY_ORIGIN = "http://registry.autodev.invalid";

export interface RegistryProxyOptions {
    /**
  The registry the proxy is allowed to reach.
  */
    readonly registry: string;
    /**
  The loopback host the proxy listens on.
  */
    readonly host?: string;
    readonly startupSignal?: AbortSignal;
}

export interface RegistryProxy {
    /**
  The proxy's loopback URL: the confined child's HTTP proxy.
  */
    readonly endpoint: string;
    /**
  The loopback port the proxy listens on.
  */
    readonly port: number;
    close(): Promise<void>;
}

class RegistryProxyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RegistryProxyError";
    }
}

function registryOrigin(registry: string): { origin: URL; secure: boolean } {
    let url: URL;
    try {
        url = new URL(registry);
    } catch {
        throw new RegistryProxyError("Invalid package registry URL.");
    }
    // An HTTP loopback registry is useful for isolated fixtures. Remote
    // registries must use HTTPS, and only a root origin is supported.
    if (
        (url.protocol !== "https:" && (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname))) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
    ) {
        throw new RegistryProxyError("Package registry must be a root HTTPS origin (or an HTTP loopback fixture).");
    }
    return { origin: url, secure: url.protocol === "https:" };
}

/**
The path the proxy serves.

Only package metadata and package tarballs are served. npm's own service
endpoints (`/-/ping`, the audit endpoint, the abbreviated metadata
negotiation endpoints) are refused: the audit endpoint would report the
dependency tree to a third party, and pnpm is told not to call it.
*/
export function classifyRegistryPath(pathname: string): "metadata" | "tarball" | null {
    if (!pathname.startsWith("/") || pathname.startsWith("//") || pathname.length > 1024) return null;
    const segments = pathname.slice(1).split("/");
    // npm uses both /@scope/name and /@scope%2fname. Only this encoded
    // separator is legal; never decode a complete request path.
    if (segments[0]?.startsWith("@")) {
        const first = segments.shift()!;
        const encoded = ENCODED_SCOPE_SEPARATOR_PATTERN.exec(first);
        const scope = encoded ? encoded[1]! : first.slice(1);
        const name = encoded ? encoded[2]! : segments.shift();
        if (!name || !isPackageSegment(scope) || !isPackageSegment(name)) return null;
    } else {
        const name = segments.shift();
        if (!name || !isPackageSegment(name)) return null;
    }
    if (segments.length === 0) return "metadata";
    if (segments.length === 1 && isArtifactSegment(segments[0]!)) return "metadata";
    if (segments.length === 2 && segments[0] === "-" && isArtifactSegment(segments[1]!) && segments[1]!.endsWith(".tgz")) return "tarball";
    return null;
}

/**
Rewrite the registry's own tarball URLs to the registry identity.

The metadata npm serves names the tarball with an absolute URL on the
registry. A confined child may not reach that host, so the URLs are
rewritten to the identity the child reaches through the proxy, the same on
every start, before the body leaves.
*/
export function rewriteRegistryUrls(body: string, registry: string): string {
    const origin = new URL(registry).origin;
    const metadata: unknown = JSON.parse(body);
    const rewrite = (value: unknown): void => {
        const distribution = asRecord(asRecord(value)?.dist);
        if (!distribution || typeof distribution.tarball !== "string") return;
        let target: URL;
        try {
            target = new URL(distribution.tarball);
        } catch {
            return;
        }
        if (
            target.origin === origin &&
            !target.username &&
            !target.password &&
            !target.search &&
            !target.hash &&
            classifyRegistryPath(target.pathname) === "tarball"
        ) {
            distribution.tarball = REGISTRY_IDENTITY_ORIGIN + target.pathname;
        }
    };
    rewrite(metadata);
    const versions = asRecord(asRecord(metadata)?.versions);
    if (versions) {
        for (const version of Object.values(versions)) rewrite(version);
    }
    return JSON.stringify(metadata);
}

function fail(response: ServerResponse, status: number, message: string): void {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) {
        response.destroy();
        return;
    }
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: message }));
}

function relay(
    client: IncomingMessage,
    response: ServerResponse,
    options: {
        readonly origin: URL;
        readonly secure: boolean;

        readonly registry: string;
        readonly pathname: string;
        readonly kind: "metadata" | "tarball";
    }
): void {
    // Only the previously validated path is forwarded. No request body,
    // credentials, query string, absolute-form URL or redirects are relayed.
    const target = new URL(options.pathname, options.origin);
    const deadline = AbortSignal.timeout(REGISTRY_PROXY_UPSTREAM_DEADLINE_MS);
    const upstream = (options.secure ? httpsRequest : httpRequest)(
        target,
        {
            method: client.method === "HEAD" ? "HEAD" : "GET",
            signal: deadline,
            headers: {
                // Caller-controlled header values could carry arbitrary data to
                // the registry. Use the fixed media types the proxy actually serves.
                accept: options.kind === "metadata" ? "application/vnd.npm.install-v1+json, application/json" : "application/octet-stream",
                "accept-encoding": "identity",
                "user-agent": "autodev-commands-registry-proxy"
            }
        },
        (upstreamResponse) => {
            const status = upstreamResponse.statusCode ?? 502;
            if (status >= 300 && status < 400) {
                upstreamResponse.destroy();
                fail(response, 502, "registry redirects are not served");
                return;
            }
            const contentType = upstreamResponse.headers["content-type"] ?? "";
            const limit = options.kind === "metadata" ? MAX_METADATA_BYTES : MAX_TARBALL_BYTES;
            const declaredLength = Number(upstreamResponse.headers["content-length"]);
            if (Number.isFinite(declaredLength) && declaredLength > limit) {
                upstreamResponse.destroy();
                fail(response, 502, RESPONSE_EXCEEDS_LIMIT);
                return;
            }
            if (client.method === "HEAD") {
                upstreamResponse.resume();
                response.writeHead(status, { "content-type": contentType });
                response.end();
                return;
            }
            if (options.kind === "tarball") {
                let bytes = 0;
                const bound = new Transform({
                    transform(chunk: Buffer, _encoding, callback) {
                        bytes += chunk.length;
                        if (bytes > limit) callback(new Error(RESPONSE_EXCEEDS_LIMIT));
                        else callback(null, chunk);
                    }
                });
                response.writeHead(status, { "content-type": contentType });
                void pipeline(upstreamResponse, bound, response, {
                    signal: deadline
                }).catch(() => response.destroy());
                return;
            }
            // Metadata alone needs buffering for URL rewriting. Its per-request
            // limit and the listener's concurrency cap bound aggregate memory.
            const chunks: Buffer[] = [];
            let bytes = 0;
            upstreamResponse.on("data", (chunk: Buffer) => {
                bytes += chunk.length;
                if (bytes > limit) {
                    upstreamResponse.destroy();
                    fail(response, 502, RESPONSE_EXCEEDS_LIMIT);
                    return;
                }
                chunks.push(chunk);
            });
            upstreamResponse.on("end", () => {
                if (response.destroyed || response.writableEnded) return;
                try {
                    const raw = Buffer.concat(chunks);
                    const body = contentType.includes("json") ? Buffer.from(rewriteRegistryUrls(raw.toString("utf8"), options.registry)) : raw;
                    if (body.length > limit) {
                        fail(response, 502, RESPONSE_EXCEEDS_LIMIT);
                        return;
                    }
                    response.writeHead(status, {
                        "content-type": contentType,
                        "content-length": body.length
                    });
                    response.end(body);
                } catch {
                    fail(response, 502, "registry metadata is invalid");
                }
            });
            upstreamResponse.on("error", () => fail(response, 502, "registry upstream failed"));
        }
    );
    upstream.on("error", () => fail(response, 502, "registry upstream failed"));
    response.once("close", () => {
        if (!response.writableFinished) upstream.destroy();
    });
    upstream.end();
}

/**
Start the proxy.

The listener is bound to loopback and to an ephemeral port, so nothing
outside this machine can reach it and the confined child's profile can name
the exact port it is allowed to open.
*/
export async function startRegistryProxy(options: RegistryProxyOptions): Promise<RegistryProxy> {
    options.startupSignal?.throwIfAborted();
    const { origin, secure } = registryOrigin(options.registry);
    const host = options.host ?? "127.0.0.1";
    if (host !== "127.0.0.1") throw new RegistryProxyError("Registry proxy must bind to IPv4 loopback.");
    const registry = origin.origin;
    let active = 0;
    const server = createServer((client, response) => {
        if (client.method !== "GET" && client.method !== "HEAD") {
            response.writeHead(405, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "method not allowed" }));
            return;
        }
        // Only absolute-form requests for the registry identity are served;
        // the path is taken verbatim, never re-parsed or decoded.
        const target = client.url ?? "";
        const pathname = target.startsWith(`${REGISTRY_IDENTITY_ORIGIN}/`) ? target.slice(REGISTRY_IDENTITY_ORIGIN.length) : "";
        const kind = classifyRegistryPath(pathname);
        if (!kind || client.headers["transfer-encoding"] || Number(client.headers["content-length"] ?? 0) !== 0) {
            response.writeHead(404, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "path is not served by the registry proxy" }));
            return;
        }
        if (active >= REGISTRY_PROXY_MAX_ACTIVE_REQUESTS) {
            fail(response, 503, "registry proxy is busy");
            return;
        }
        active += 1;
        response.once("close", () => {
            active -= 1;
        });
        // Metadata is buffered until URL rewriting finishes, so the client sees no
        // body while the upstream response is being read. Keep this idle timeout
        // beyond the upstream deadline so a slow metadata response is not cut off
        // while the proxy is still receiving it.
        response.setTimeout(REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS, () => response.destroy());
        relay(client, response, {
            origin,
            secure,
            registry,
            pathname,
            kind
        });
    });
    server.maxConnections = REGISTRY_PROXY_MAX_ACTIVE_REQUESTS * 4;
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5000;
    await new Promise<void>((resolve, reject) => {
        const signal = options.startupSignal;
        const cleanup = (): void => {
            server.off("error", onError);
            server.off("listening", onListening);
            signal?.removeEventListener("abort", onAbort);
        };
        const onError = (error: Error): void => {
            cleanup();
            reject(error);
        };
        const onListening = (): void => {
            cleanup();
            resolve();
        };
        const onAbort = (): void => {
            cleanup();
            reject(new RegistryProxyError("Registry proxy startup was cancelled."));
        };
        server.once("error", onError);
        server.once("listening", onListening);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
            onAbort();
            return;
        }
        // Node owns the exact listener and closes it if this startup is
        // abandoned. No alternate proxy or unbounded listening waiter.
        try {
            server.listen({ port: 0, host, ...(signal && { signal }) });
        } catch (error) {
            cleanup();
            reject(error);
        }
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return {
        endpoint: `http://127.0.0.1:${port}`,
        port,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            })
    };
}
