import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ClientRequest, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { isSafeGitBranchName, type GitHubPushTransport, type GitHubRepositoryIdentity } from "./commands-github-push-policy.ts";

const MAX_ACTIVE_REQUESTS = 4;
const MAX_RECEIVE_PACK_BYTES = 512 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_COMMAND_SECTION_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 240_000;
const RECEIVE_PACK_REQUEST_TYPE = "application/x-git-receive-pack-request";
const RECEIVE_PACK_RESULT_TYPE = "application/x-git-receive-pack-result";
const RECEIVE_PACK_ADVERTISEMENT_TYPE = "application/x-git-receive-pack-advertisement";

export interface GitHubPushProxyOptions {
    readonly repository: GitHubRepositoryIdentity;
    readonly branch: string;
    readonly token: string;
    readonly signal?: AbortSignal;
}

export interface GitHubPushProxy extends GitHubPushTransport {
    close(): Promise<void>;
}

interface UpstreamRequestOptions {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
}

type UpstreamRequestFactory = (options: UpstreamRequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

export interface GitHubPushProxyDependencies {
    /**
    Local Git fixture injection. Production leaves this unset and always uses
    the fixed github.com HTTPS origin below.
    */
    readonly requestUpstream?: UpstreamRequestFactory;
}

class PushPayloadTooLargeError extends Error {}

function requestGitHub(options: UpstreamRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    return httpsRequest(
        {
            hostname: "github.com",
            port: 443,
            servername: "github.com",
            method: options.method,
            path: options.path,
            headers: options.headers,
            rejectUnauthorized: true,
            agent: false,
            signal: options.signal
        },
        callback
    );
}

function validCredential(token: string): boolean {
    return token.length > 0 && token.length <= 8192 && token.trim() === token && !/[\u0000-\u001f\u007f]/u.test(token);
}

function safeAuthorization(request: IncomingMessage, expected: string): boolean {
    const values: string[] = [];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
        if (request.rawHeaders[index]?.toLowerCase() === "authorization") {
            values.push(request.rawHeaders[index + 1] ?? "");
        }
    }
    if (values.length !== 1) return false;
    const actual = Buffer.from(values[0]!, "utf8");
    const authorized = Buffer.from(expected, "utf8");
    return actual.length === authorized.length && timingSafeEqual(actual, authorized);
}

function responseError(response: ServerResponse, statusCode: number): void {
    if (response.headersSent) {
        response.destroy();
        return;
    }
    const body = "GitHub push transport refused the request.\n";
    response.writeHead(statusCode, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "content-length": String(Buffer.byteLength(body))
    });
    response.end(body);
}

function rejectRequest(request: IncomingMessage, response: ServerResponse, statusCode: number): void {
    response.once("finish", () => request.destroy());
    request.resume();
    responseError(response, statusCode);
}

function requestPath(request: IncomingMessage): URL | null {
    const target = request.url;
    if (!target || !target.startsWith("/") || target.startsWith("//")) return null;
    try {
        const url = new URL(target, "http://127.0.0.1");
        return url.origin === "http://127.0.0.1" ? url : null;
    } catch {
        return null;
    }
}

function repositoryPath(repository: GitHubRepositoryIdentity): string {
    return "/" + repository.owner + "/" + repository.repository + ".git";
}

function requestKind(request: IncomingMessage, repository: GitHubRepositoryIdentity): "advertisement" | "receive-pack" | null {
    const url = requestPath(request);
    if (!url) return null;
    const base = repositoryPath(repository);
    if (request.method === "GET" && url.pathname === base + "/info/refs") {
        const entries = Array.from(url.searchParams.entries());
        return entries.length === 1 && entries[0]?.[0] === "service" && entries[0]?.[1] === "git-receive-pack" ? "advertisement" : null;
    }
    if (request.method === "POST" && url.pathname === base + "/git-receive-pack" && url.search === "") return "receive-pack";
    return null;
}

function contentLength(request: IncomingMessage): number | null {
    const value = request.headers["content-length"];
    if (value === undefined) return null;
    if (typeof value !== "string" || !/^[0-9]{1,12}$/u.test(value)) return -1;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : -1;
}

interface ReceivePackPrefix {
    readonly prefix: Buffer;
    readonly bodyInFirstChunk: Buffer;
    readonly iterator: AsyncIterator<Buffer | string>;
}

async function readReceivePackPrefix(request: IncomingMessage, expectedBranch: string): Promise<ReceivePackPrefix> {
    const iterator = request[Symbol.asyncIterator]();
    let buffered = Buffer.alloc(0);
    let cursor = 0;

    const ensure = async (end: number): Promise<void> => {
        while (buffered.length < end) {
            const next = await iterator.next();
            if (next.done) throw new Error("Incomplete receive-pack command.");
            const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
            buffered = Buffer.concat([buffered, chunk]);
            if (buffered.length > MAX_COMMAND_SECTION_BYTES + 64 * 1024) throw new Error("Receive-pack command is too large.");
        }
    };

    await ensure(4);
    const sizeText = buffered.subarray(0, 4).toString("ascii");
    if (!/^[0-9a-fA-F]{4}$/u.test(sizeText)) throw new Error("Invalid receive-pack packet.");
    const packetLength = Number.parseInt(sizeText, 16);
    if (packetLength < 5 || packetLength > MAX_COMMAND_SECTION_BYTES) throw new Error("Invalid receive-pack packet length.");
    await ensure(packetLength);
    const packet = buffered.subarray(4, packetLength);
    cursor = packetLength;

    await ensure(cursor + 4);
    if (buffered.subarray(cursor, cursor + 4).toString("ascii") !== "0000") {
        throw new Error("GitHub push must update exactly one ref.");
    }
    cursor += 4;
    validateUpdatePacket(packet, expectedBranch);

    return {
        prefix: buffered.subarray(0, cursor),
        bodyInFirstChunk: buffered.subarray(cursor),
        iterator
    };
}

function validateUpdatePacket(packet: Buffer, expectedBranch: string): void {
    const nul = packet.indexOf(0);
    if (nul <= 0) throw new Error("Invalid receive-pack update.");
    const fields = packet.subarray(0, nul).toString("ascii").split(" ");
    if (fields.length !== 3) throw new Error("Invalid receive-pack update.");
    const [oldObject, newObject, reference] = fields;
    if (!oldObject || !newObject || reference !== "refs/heads/" + expectedBranch) {
        throw new Error("GitHub push target does not match its authorized branch.");
    }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(oldObject) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(newObject)) {
        throw new Error("Invalid receive-pack object id.");
    }
    if (oldObject.length !== newObject.length || newObject === "0".repeat(newObject.length) || oldObject === newObject) {
        throw new Error("GitHub push may not delete or repeat a ref.");
    }

    const capabilities = packet
        .subarray(nul + 1)
        .toString("ascii")
        .replace(/\n$/u, "")
        .split(" ")
        .filter(Boolean);
    const accepted = new Set(["report-status", "report-status-v2", "side-band-64k", "quiet", "ofs-delta", "no-thin"]);
    let hasStatus = false;
    for (const capability of capabilities) {
        if (accepted.has(capability)) {
            if (capability.startsWith("report-status")) hasStatus = true;
            continue;
        }
        if (/^agent=git\/[A-Za-z0-9._+-]{1,64}$/u.test(capability)) continue;
        if (/^object-format=(?:sha1|sha256)$/u.test(capability)) continue;
        throw new Error("GitHub push requested an unsupported receive-pack capability.");
    }
    if (!hasStatus) throw new Error("GitHub push requires a receive status.");
}

async function* boundedBody(prefix: ReceivePackPrefix): AsyncGenerator<Buffer> {
    let total = prefix.prefix.length + prefix.bodyInFirstChunk.length;
    if (total > MAX_RECEIVE_PACK_BYTES) throw new PushPayloadTooLargeError();
    yield prefix.prefix;
    if (prefix.bodyInFirstChunk.length > 0) yield prefix.bodyInFirstChunk;
    for (;;) {
        const next = await prefix.iterator.next();
        if (next.done) return;
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        total += chunk.length;
        if (total > MAX_RECEIVE_PACK_BYTES) throw new PushPayloadTooLargeError();
        yield chunk;
    }
}

function responseLimit(maximum: number): Transform {
    let total = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            total += chunk.length;
            if (total > maximum) {
                callback(new Error("GitHub response exceeds the transport limit."));
                return;
            }
            callback(null, chunk);
        }
    });
}

function allowedResponseHeaders(response: IncomingMessage): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const name of ["content-type", "content-length", "cache-control", "pragma", "expires"]) {
        const value = response.headers[name];
        if (typeof value === "string" && !/[\r\n]/u.test(value)) headers[name] = value;
    }
    return headers;
}

export async function startGitHubPushProxy(
    options: GitHubPushProxyOptions,
    dependencies: GitHubPushProxyDependencies = {}
): Promise<GitHubPushProxy> {
    const { repository, branch, signal } = options;
    const token = options.token;
    if (!repository || !isSafeGitBranchName(branch) || !validCredential(token)) {
        throw new Error("GitHub push authorization is unavailable.");
    }
    if (signal?.aborted) throw new Error("GitHub push was cancelled before transport startup.");

    const clientAuthorization = "Bearer " + randomBytes(32).toString("base64url");
    const upstreamRequest = dependencies.requestUpstream ?? requestGitHub;
    const controllers = new Set<AbortController>();
    const upstreamRequests = new Set<ClientRequest>();
    const originAuthorization = "Basic " + Buffer.from("x-access-token:" + token, "utf8").toString("base64");
    let activeRequests = 0;
    let receivePackUsed = false;
    let closing: Promise<void> | undefined;

    const server: Server = createServer((request, response) => {
        void (async () => {
            if (closing || signal?.aborted) {
                responseError(response, 503);
                request.resume();
                return;
            }
            if (!safeAuthorization(request, clientAuthorization)) {
                responseError(response, 401);
                request.resume();
                return;
            }
            const kind = requestKind(request, repository);
            if (!kind) {
                responseError(response, 404);
                request.resume();
                return;
            }
            if (activeRequests >= MAX_ACTIVE_REQUESTS) {
                responseError(response, 503);
                request.resume();
                return;
            }
            activeRequests += 1;
            try {
                if (kind === "advertisement") {
                    if ((contentLength(request) ?? 0) !== 0 || request.headers["transfer-encoding"] !== undefined) {
                        rejectRequest(request, response, 400);
                        return;
                    }
                    await relayUpstream(request, response, {
                        method: "GET",
                        path: repositoryPath(repository) + "/info/refs?service=git-receive-pack",
                        headers: {
                            authorization: originAuthorization,
                            accept: RECEIVE_PACK_ADVERTISEMENT_TYPE + ", */*",
                            "user-agent": "AutoDev-Commands/1.0"
                        },
                        controller: new AbortController(),
                        controllers,
                        upstreamRequests,
                        upstreamRequest
                    });
                    return;
                }

                if (receivePackUsed) {
                    responseError(response, 409);
                    request.resume();
                    return;
                }
                receivePackUsed = true;
                const length = contentLength(request);
                const transferEncoding = request.headers["transfer-encoding"];
                const requestType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
                if (
                    length === -1 ||
                    (length !== null && length > MAX_RECEIVE_PACK_BYTES) ||
                    (length === null && transferEncoding === undefined) ||
                    (length !== null && transferEncoding !== undefined) ||
                    (transferEncoding !== undefined && transferEncoding !== "chunked") ||
                    requestType !== RECEIVE_PACK_REQUEST_TYPE
                ) {
                    rejectRequest(request, response, length !== null && length > MAX_RECEIVE_PACK_BYTES ? 413 : 400);
                    return;
                }

                let prefix: ReceivePackPrefix;
                try {
                    prefix = await readReceivePackPrefix(request, branch);
                } catch {
                    rejectRequest(request, response, 400);
                    return;
                }
                const headers: Record<string, string> = {
                    authorization: originAuthorization,
                    accept: RECEIVE_PACK_RESULT_TYPE,
                    "content-type": RECEIVE_PACK_REQUEST_TYPE,
                    "user-agent": "AutoDev-Commands/1.0"
                };
                if (length !== null) headers["content-length"] = String(length);
                try {
                    await relayUpstream(request, response, {
                        method: "POST",
                        path: repositoryPath(repository) + "/git-receive-pack",
                        headers,
                        body: boundedBody(prefix),
                        controller: new AbortController(),
                        controllers,
                        upstreamRequests,
                        upstreamRequest
                    });
                } catch (error) {
                    if (error instanceof PushPayloadTooLargeError) {
                        responseError(response, 413);
                    } else {
                        responseError(response, 502);
                    }
                }
            } finally {
                activeRequests -= 1;
            }
        })().catch(() => responseError(response, 502));
    });

    server.maxConnections = MAX_ACTIVE_REQUESTS;
    server.maxHeadersCount = 32;
    server.headersTimeout = 10_000;
    server.requestTimeout = UPSTREAM_TIMEOUT_MS;
    server.keepAliveTimeout = 1000;

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();
    if (!address || typeof address === "string" || address.port <= 0 || signal?.aborted) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw new Error("GitHub push transport could not start.");
    }

    const endpoint = "http://127.0.0.1:" + address.port;
    const remoteUrl = endpoint + repositoryPath(repository);
    const close = (): Promise<void> => {
        closing ??= (async () => {
            signal?.removeEventListener("abort", abortAll);
            for (const controller of controllers) controller.abort();
            for (const request of upstreamRequests) request.destroy();
            server.closeAllConnections();
            if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        })();
        return closing;
    };
    const abortAll = (): void => {
        void close();
    };
    signal?.addEventListener("abort", abortAll, { once: true });
    if (signal?.aborted) await close();

    return {
        repository,
        endpoint,
        remoteUrl,
        clientAuthorization,
        close
    };
}

async function relayUpstream(
    clientRequest: IncomingMessage,
    clientResponse: ServerResponse,
    options: {
        readonly method: "GET" | "POST";
        readonly path: string;
        readonly headers: Readonly<Record<string, string>>;
        readonly body?: AsyncIterable<Buffer>;
        readonly controller: AbortController;
        readonly controllers: Set<AbortController>;
        readonly upstreamRequests: Set<ClientRequest>;
        readonly upstreamRequest: UpstreamRequestFactory;
    }
): Promise<void> {
    const { controller, controllers, upstreamRequests } = options;
    controllers.add(controller);
    const abortClient = (): void => controller.abort();
    const abortResponse = (): void => {
        if (!clientResponse.writableEnded) controller.abort();
    };
    clientRequest.once("aborted", abortClient);
    clientResponse.once("close", abortResponse);

    let upstream: ClientRequest | undefined;
    let resolveResponse!: (response: IncomingMessage) => void;
    let rejectResponse!: (error: Error) => void;
    const upstreamResponse = new Promise<IncomingMessage>((resolve, reject) => {
        resolveResponse = resolve;
        rejectResponse = reject;
    });
    void upstreamResponse.catch(() => {});

    try {
        upstream = options.upstreamRequest(
            {
                method: options.method,
                path: options.path,
                headers: options.headers,
                signal: controller.signal
            },
            resolveResponse
        );
        upstreamRequests.add(upstream);
        upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream?.destroy(new Error("Upstream request timed out.")));
        upstream.once("error", rejectResponse);

        if (options.body) {
            await pipeline(Readable.from(options.body), upstream);
        } else {
            upstream.end();
        }
        const response = await upstreamResponse;
        const statusCode = response.statusCode ?? 502;
        if (statusCode >= 300 && statusCode < 400) {
            response.resume();
            responseError(clientResponse, 502);
            return;
        }
        clientResponse.writeHead(statusCode, allowedResponseHeaders(response));
        await pipeline(response, responseLimit(MAX_RESPONSE_BYTES), clientResponse);
    } finally {
        controller.abort();
        controllers.delete(controller);
        if (upstream) upstreamRequests.delete(upstream);
        clientRequest.off("aborted", abortClient);
        clientResponse.off("close", abortResponse);
    }
}
