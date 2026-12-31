import { randomBytes } from "node:crypto";
import { type ClientRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { hasControlCharacters } from "@simulatorlife/autodev-core";

import { isExactBearerRequest } from "../shared/bearer-credential.ts";
import { type GitHubOperation, type GitHubRepositoryIdentity, type GitHubTransport, isSafeGitBranchName } from "./commands-github-policy.ts";

const MAX_ACTIVE_REQUESTS = 4;
const MAX_PACK_BYTES = 512 * 1024 * 1024;
const MAX_CONVERSATION_BYTES = 8 * 1024 * 1024;
const MAX_COMMAND_SECTION_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 240_000;
const CONTENT_LENGTH_PATTERN = /^[0-9]{1,12}$/u;
const PACKET_LENGTH_PATTERN = /^[0-9a-fA-F]{4}$/u;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const TRAILING_NEWLINE_PATTERN = /\n$/u;
const AGENT_CAPABILITY_PATTERN = /^agent=git\/[A-Za-z0-9._+-]{1,64}$/u;
const OBJECT_FORMAT_CAPABILITY_PATTERN = /^object-format=(?:sha1|sha256)$/u;
const GIT_PROTOCOL = "version=2";
const RESPONSE_HEADER_NEWLINE_PATTERN = /[\r\n]/u;

/**
Git's own service behind each operation, and which side of it carries the pack.
`git-upload-pack` can only read, whatever a client sends it.
*/
const GIT_SERVICES: Readonly<
    Record<GitHubOperation, { readonly name: string; readonly maximumRequestBytes: number; readonly maximumResponseBytes: number }>
> = {
    push: { name: "git-receive-pack", maximumRequestBytes: MAX_PACK_BYTES, maximumResponseBytes: MAX_CONVERSATION_BYTES },
    fetch: { name: "git-upload-pack", maximumRequestBytes: MAX_CONVERSATION_BYTES, maximumResponseBytes: MAX_PACK_BYTES }
};

/**
What one proxy lets its client do.
*/
export type GitHubAccess = { readonly operation: "push"; readonly branch: string } | { readonly operation: "fetch" };

export interface GitHubProxyOptions {
    readonly repository: GitHubRepositoryIdentity;
    readonly access: GitHubAccess;
    readonly token: string;
    readonly signal?: AbortSignal;
}

export interface GitHubProxy extends GitHubTransport {
    close(): Promise<void>;
}

interface UpstreamRequestOptions {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
}

type UpstreamRequestFactory = (options: UpstreamRequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

export interface GitHubProxyDependencies {
    /**
    Local Git fixture injection. Production leaves this unset and always uses
    the fixed github.com HTTPS origin below.
    */
    readonly requestUpstream?: UpstreamRequestFactory;
}

class PayloadTooLargeError extends Error {}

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

function isValidCredential(token: string): boolean {
    return token.length > 0 && token.length <= 8192 && token.trim() === token && !hasControlCharacters(token);
}

function responseError(response: ServerResponse, statusCode: number): void {
    if (response.headersSent) {
        response.destroy();
        return;
    }
    const body = "The GitHub transport refused the request.\n";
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

function requestKind(request: IncomingMessage, repository: GitHubRepositoryIdentity, service: string): "advertisement" | "exchange" | null {
    const url = requestPath(request);
    if (!url) return null;
    const base = repositoryPath(repository);
    if (request.method === "GET" && url.pathname === base + "/info/refs") {
        const entries = Array.from(url.searchParams.entries());
        return entries.length === 1 && entries[0]?.[0] === "service" && entries[0]?.[1] === service ? "advertisement" : null;
    }
    if (request.method === "POST" && url.pathname === base + "/" + service && url.search === "") return "exchange";
    return null;
}

function contentLength(request: IncomingMessage): number | null {
    const value = request.headers["content-length"];
    if (value === undefined) return null;
    if (typeof value !== "string" || !CONTENT_LENGTH_PATTERN.test(value)) return -1;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : -1;
}

interface ReceivePackPrefix {
    readonly prefix: Buffer;
    readonly bodyInFirstChunk: Buffer;
    readonly iterator: AsyncIterator<Buffer | string>;
}

function iterableFromAsyncIterator<T>(iterator: AsyncIterator<T>): AsyncIterable<T> {
    return {
        [Symbol.asyncIterator]: () => ({
            next: () => iterator.next(),
            return: () => Promise.resolve({ done: true, value: undefined as T })
        })
    };
}

async function readReceivePackPrefix(request: IncomingMessage, expectedBranch: string): Promise<ReceivePackPrefix> {
    const iterator = request[Symbol.asyncIterator]();
    let buffered = Buffer.alloc(0);

    const ensure = async (end: number): Promise<void> => {
        if (buffered.length >= end) return;
        for await (const next of iterableFromAsyncIterator(iterator)) {
            const chunk = Buffer.isBuffer(next) ? next : Buffer.from(next);
            buffered = Buffer.concat([buffered, chunk]);
            if (buffered.length > MAX_COMMAND_SECTION_BYTES + 64 * 1024) throw new Error("Receive-pack command is too large.");
            if (buffered.length >= end) return;
        }
        throw new Error("Incomplete receive-pack command.");
    };

    await ensure(4);
    const sizeText = buffered.subarray(0, 4).toString("ascii");
    if (!PACKET_LENGTH_PATTERN.test(sizeText)) throw new Error("Invalid receive-pack packet.");
    const packetLength = Number.parseInt(sizeText, 16);
    if (packetLength < 5 || packetLength > MAX_COMMAND_SECTION_BYTES) throw new Error("Invalid receive-pack packet length.");
    await ensure(packetLength);
    const packet = buffered.subarray(4, packetLength);
    let cursor = packetLength;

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
    if (!OBJECT_ID_PATTERN.test(oldObject) || !OBJECT_ID_PATTERN.test(newObject)) {
        throw new Error("Invalid receive-pack object id.");
    }
    if (oldObject === newObject || oldObject.length !== newObject.length || newObject === "0".repeat(newObject.length)) {
        throw new Error("GitHub push may not delete or repeat a ref.");
    }

    const capabilities = packet
        .subarray(nul + 1)
        .toString("ascii")
        .replace(TRAILING_NEWLINE_PATTERN, "")
        .split(" ")
        .filter(Boolean);
    const accepted = new Set(["report-status", "report-status-v2", "side-band-64k", "quiet", "ofs-delta", "no-thin"]);
    let hasStatus = false;
    for (const capability of capabilities) {
        if (accepted.has(capability)) {
            if (capability.startsWith("report-status")) hasStatus = true;
            continue;
        }
        if (AGENT_CAPABILITY_PATTERN.test(capability) || OBJECT_FORMAT_CAPABILITY_PATTERN.test(capability)) continue;
        throw new Error("GitHub push requested an unsupported receive-pack capability.");
    }
    if (!hasStatus) throw new Error("GitHub push requires a receive status.");
}

async function* boundedBody(body: AsyncIterable<Buffer | string>, maximum: number): AsyncGenerator<Buffer> {
    let total = 0;
    for await (const next of body) {
        const chunk = Buffer.isBuffer(next) ? next : Buffer.from(next);
        total += chunk.length;
        if (total > maximum) throw new PayloadTooLargeError();
        yield chunk;
    }
}

/**
A push whose one ref update was checked, put back together in full.
*/
async function* checkedPushBody({ prefix, bodyInFirstChunk, iterator }: ReceivePackPrefix): AsyncGenerator<Buffer | string> {
    yield prefix;
    if (bodyInFirstChunk.length > 0) yield bodyInFirstChunk;
    yield* iterableFromAsyncIterator(iterator);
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
        if (typeof value === "string" && !RESPONSE_HEADER_NEWLINE_PATTERN.test(value)) headers[name] = value;
    }
    return headers;
}

interface GitHubRelayContext {
    readonly repository: GitHubRepositoryIdentity;
    readonly access: GitHubAccess;
    readonly clientToken: string;
    readonly originAuthorization: string;
    readonly controllers: Set<AbortController>;
    readonly upstreamRequests: Set<ClientRequest>;
    readonly upstreamRequest: UpstreamRequestFactory;
}

interface GitHubProxyRequestState {
    closing: Promise<void> | undefined;
    activeRequests: number;
    isPushUsed: boolean;
}

interface GitHubProxyRequestContext extends GitHubRelayContext {
    readonly signal?: AbortSignal;
    readonly state: GitHubProxyRequestState;
}

/**
The headers every upstream request carries. A fetch may also ask for Git's
second protocol version, which lists only the branch it names.
*/
function upstreamHeaders(request: IncomingMessage, { access, originAuthorization }: GitHubRelayContext, accept: string): Record<string, string> {
    return {
        authorization: originAuthorization,
        accept,
        "user-agent": "AutoDev-Commands/1.0",
        ...(access.operation === "fetch" && request.headers["git-protocol"] === GIT_PROTOCOL && { "git-protocol": GIT_PROTOCOL })
    };
}

async function relayAdvertisement(request: IncomingMessage, response: ServerResponse, context: GitHubRelayContext): Promise<void> {
    if ((contentLength(request) ?? 0) !== 0 || request.headers["transfer-encoding"] !== undefined) {
        rejectRequest(request, response, 400);
        return;
    }
    const { repository, access } = context;
    const { name } = GIT_SERVICES[access.operation];
    await relayUpstream(request, response, context, {
        method: "GET",
        path: repositoryPath(repository) + "/info/refs?service=" + name,
        headers: upstreamHeaders(request, context, `application/x-${name}-advertisement, */*`)
    });
}

function mediaType(contentType = ""): string {
    const parameters = contentType.indexOf(";");
    return (parameters === -1 ? contentType : contentType.slice(0, parameters)).trim().toLowerCase();
}

function exchangeRejectionStatus(request: IncomingMessage, length: number | null, operation: GitHubOperation): number | null {
    const { name, maximumRequestBytes } = GIT_SERVICES[operation];
    const transferEncoding = request.headers["transfer-encoding"];
    const contentEncoding = request.headers["content-encoding"];
    const isInvalid =
        mediaType(request.headers["content-type"]) !== `application/x-${name}-request` ||
        length === -1 ||
        (length === null) === (transferEncoding === undefined) ||
        (transferEncoding !== undefined && transferEncoding !== "chunked") ||
        // The one ref update of a push is checked here, so it must be readable.
        (contentEncoding !== undefined && (operation === "push" || contentEncoding !== "gzip"));
    if (length !== null && length > maximumRequestBytes) return 413;
    return isInvalid ? 400 : null;
}

async function relayExchange(request: IncomingMessage, response: ServerResponse, context: GitHubRelayContext): Promise<void> {
    const { repository, access } = context;
    const length = contentLength(request);
    const rejectionStatus = exchangeRejectionStatus(request, length, access.operation);
    if (rejectionStatus !== null) {
        rejectRequest(request, response, rejectionStatus);
        return;
    }
    let body: AsyncIterable<Buffer | string> = request;
    if (access.operation === "push") {
        try {
            body = checkedPushBody(await readReceivePackPrefix(request, access.branch));
        } catch {
            rejectRequest(request, response, 400);
            return;
        }
    }
    const { name, maximumRequestBytes } = GIT_SERVICES[access.operation];
    const headers = upstreamHeaders(request, context, `application/x-${name}-result`);
    headers["content-type"] = `application/x-${name}-request`;
    if (length !== null) headers["content-length"] = String(length);
    if (request.headers["content-encoding"]) headers["content-encoding"] = request.headers["content-encoding"];
    try {
        await relayUpstream(request, response, context, {
            method: "POST",
            path: repositoryPath(repository) + "/" + name,
            headers,
            body: boundedBody(body, maximumRequestBytes)
        });
    } catch (error) {
        responseError(response, error instanceof PayloadTooLargeError ? 413 : 502);
    }
}

async function handleProxyRequest(request: IncomingMessage, response: ServerResponse, context: GitHubProxyRequestContext): Promise<void> {
    const { repository, access, signal, state } = context;
    if (state.closing || signal?.aborted) {
        responseError(response, 503);
        request.resume();
        return;
    }
    if (!isExactBearerRequest(request, context.clientToken, { headerPolicy: "raw-headers-only" })) {
        responseError(response, 401);
        request.resume();
        return;
    }
    const kind = requestKind(request, repository, GIT_SERVICES[access.operation].name);
    if (!kind) {
        responseError(response, 404);
        request.resume();
        return;
    }
    if (state.activeRequests >= MAX_ACTIVE_REQUESTS) {
        responseError(response, 503);
        request.resume();
        return;
    }
    state.activeRequests += 1;
    try {
        if (kind === "advertisement") {
            await relayAdvertisement(request, response, context);
            return;
        }
        // A push is one exchange; a fetch negotiates over several.
        if (access.operation === "push") {
            if (state.isPushUsed) {
                responseError(response, 409);
                request.resume();
                return;
            }
            state.isPushUsed = true;
        }
        await relayExchange(request, response, context);
    } finally {
        state.activeRequests -= 1;
    }
}

export async function startGitHubProxy(options: GitHubProxyOptions, dependencies: GitHubProxyDependencies = {}): Promise<GitHubProxy> {
    const { repository, access, signal } = options;
    const token = options.token;
    if (!repository || (access.operation === "push" && !isSafeGitBranchName(access.branch)) || !isValidCredential(token)) {
        throw new Error("GitHub authorization is unavailable.");
    }
    if (signal?.aborted) throw new Error("The GitHub command was cancelled before its transport started.");

    const clientToken = randomBytes(32).toString("base64url");
    const clientAuthorization = "Bearer " + clientToken;
    const upstreamRequest = dependencies.requestUpstream ?? requestGitHub;
    const controllers = new Set<AbortController>();
    const upstreamRequests = new Set<ClientRequest>();
    const originAuthorization = "Basic " + Buffer.from("x-access-token:" + token, "utf8").toString("base64");
    const state: GitHubProxyRequestState = {
        closing: undefined,
        activeRequests: 0,
        isPushUsed: false
    };
    const requestContext: GitHubProxyRequestContext = {
        repository,
        access,
        ...(signal && { signal }),
        clientToken,
        originAuthorization,
        controllers,
        upstreamRequests,
        upstreamRequest,
        state
    };

    const server: Server = createServer((request, response) => {
        void handleProxyRequest(request, response, requestContext).catch(() => responseError(response, 502));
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
        await new Promise<void>((resolve) => {
            server.close(() => {
                resolve();
            });
        });
        throw new Error("The GitHub transport could not start.");
    }

    const endpoint = "http://127.0.0.1:" + address.port;
    const remoteUrl = endpoint + repositoryPath(repository);
    const close = (): Promise<void> => {
        state.closing ??= (async () => {
            signal?.removeEventListener("abort", abortAll);
            for (const controller of controllers) controller.abort();
            for (const request of upstreamRequests) request.destroy();
            server.closeAllConnections();
            if (server.listening) {
                await new Promise<void>((resolve) => {
                    server.close(() => {
                        resolve();
                    });
                });
            }
        })();
        return state.closing;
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
    { access, controllers, upstreamRequests, upstreamRequest }: GitHubRelayContext,
    options: Omit<UpstreamRequestOptions, "signal"> & { readonly body?: AsyncIterable<Buffer> }
): Promise<void> {
    const controller = new AbortController();
    controllers.add(controller);
    const abortClient = (): void => controller.abort();
    const abortResponse = (): void => {
        if (!clientResponse.writableEnded) controller.abort();
    };
    clientRequest.once("aborted", abortClient);
    clientResponse.once("close", abortResponse);

    let upstream: ClientRequest | undefined;
    const responseResolvers = Promise.withResolvers<IncomingMessage>();
    const upstreamResponse = responseResolvers.promise;
    const resolveResponse = responseResolvers.resolve;
    const rejectResponse = responseResolvers.reject;
    void upstreamResponse.catch(() => {});

    try {
        upstream = upstreamRequest(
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
        await pipeline(response, responseLimit(GIT_SERVICES[access.operation].maximumResponseBytes), clientResponse);
    } finally {
        controller.abort();
        controllers.delete(controller);
        if (upstream) upstreamRequests.delete(upstream);
        clientRequest.off("aborted", abortClient);
        clientResponse.off("close", abortResponse);
    }
}
