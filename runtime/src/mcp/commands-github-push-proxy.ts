import { randomBytes, timingSafeEqual } from "node:crypto";
import { type ClientRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { hasControlCharacters } from "@simulatorlife/autodev-core";

import { type GitHubPushTransport, type GitHubRepositoryIdentity, isSafeGitBranchName } from "./commands-github-push-policy.ts";

const MAX_ACTIVE_REQUESTS = 4;
const MAX_RECEIVE_PACK_BYTES = 512 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_COMMAND_SECTION_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 240_000;
const RECEIVE_PACK_REQUEST_TYPE = "application/x-git-receive-pack-request";
const RECEIVE_PACK_RESULT_TYPE = "application/x-git-receive-pack-result";
const RECEIVE_PACK_ADVERTISEMENT_TYPE = "application/x-git-receive-pack-advertisement";
const CONTENT_LENGTH_PATTERN = /^[0-9]{1,12}$/u;
const PACKET_LENGTH_PATTERN = /^[0-9a-fA-F]{4}$/u;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const TRAILING_NEWLINE_PATTERN = /\n$/u;
const AGENT_CAPABILITY_PATTERN = /^agent=git\/[A-Za-z0-9._+-]{1,64}$/u;
const OBJECT_FORMAT_CAPABILITY_PATTERN = /^object-format=(?:sha1|sha256)$/u;
const RESPONSE_HEADER_NEWLINE_PATTERN = /[\r\n]/u;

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

function isValidCredential(token: string): boolean {
    return token.length > 0 && token.length <= 8192 && token.trim() === token && !hasControlCharacters(token);
}

function isSafeAuthorization(request: IncomingMessage, expected: string): boolean {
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

async function* boundedBody(prefix: ReceivePackPrefix): AsyncGenerator<Buffer> {
    let total = prefix.prefix.length + prefix.bodyInFirstChunk.length;
    if (total > MAX_RECEIVE_PACK_BYTES) throw new PushPayloadTooLargeError();
    yield prefix.prefix;
    if (prefix.bodyInFirstChunk.length > 0) yield prefix.bodyInFirstChunk;
    for await (const next of iterableFromAsyncIterator(prefix.iterator)) {
        const chunk = Buffer.isBuffer(next) ? next : Buffer.from(next);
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
        if (typeof value === "string" && !RESPONSE_HEADER_NEWLINE_PATTERN.test(value)) headers[name] = value;
    }
    return headers;
}

interface GitHubPushRelayContext {
    readonly repository: GitHubRepositoryIdentity;
    readonly clientAuthorization: string;
    readonly originAuthorization: string;
    readonly controllers: Set<AbortController>;
    readonly upstreamRequests: Set<ClientRequest>;
    readonly upstreamRequest: UpstreamRequestFactory;
}

interface GitHubPushProxyRequestState {
    closing: Promise<void> | undefined;
    activeRequests: number;
    isReceivePackUsed: boolean;
}

interface GitHubPushProxyRequestContext extends GitHubPushRelayContext {
    readonly branch: string;
    readonly signal?: AbortSignal;
    readonly state: GitHubPushProxyRequestState;
}

async function relayAdvertisement(request: IncomingMessage, response: ServerResponse, context: GitHubPushRelayContext): Promise<void> {
    if ((contentLength(request) ?? 0) !== 0 || request.headers["transfer-encoding"] !== undefined) {
        rejectRequest(request, response, 400);
        return;
    }
    const { repository, originAuthorization, controllers, upstreamRequests, upstreamRequest } = context;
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
}

function receivePackRejectionStatus(request: IncomingMessage, length: number | null): number | null {
    const transferEncoding = request.headers["transfer-encoding"];
    const contentType = request.headers["content-type"];
    const mediaTypeSeparator = contentType?.indexOf(";") ?? -1;
    const requestType =
        contentType === undefined
            ? undefined
            : (mediaTypeSeparator === -1 ? contentType : contentType.slice(0, mediaTypeSeparator)).trim().toLowerCase();
    const isInvalid =
        requestType !== RECEIVE_PACK_REQUEST_TYPE ||
        length === -1 ||
        (length !== null && length > MAX_RECEIVE_PACK_BYTES) ||
        (length === null && transferEncoding === undefined) ||
        (length !== null && transferEncoding !== undefined) ||
        (transferEncoding !== undefined && transferEncoding !== "chunked");
    if (!isInvalid) return null;
    return length !== null && length > MAX_RECEIVE_PACK_BYTES ? 413 : 400;
}

async function relayReceivePack(
    request: IncomingMessage,
    response: ServerResponse,
    branch: string,
    length: number | null,
    context: GitHubPushRelayContext
): Promise<void> {
    let prefix: ReceivePackPrefix;
    try {
        prefix = await readReceivePackPrefix(request, branch);
    } catch {
        rejectRequest(request, response, 400);
        return;
    }
    const { repository, originAuthorization, controllers, upstreamRequests, upstreamRequest } = context;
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
        responseError(response, error instanceof PushPayloadTooLargeError ? 413 : 502);
    }
}

async function handleProxyRequest(request: IncomingMessage, response: ServerResponse, context: GitHubPushProxyRequestContext): Promise<void> {
    const { repository, branch, signal, state } = context;
    if (state.closing || signal?.aborted) {
        responseError(response, 503);
        request.resume();
        return;
    }
    if (!isSafeAuthorization(request, context.clientAuthorization)) {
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
        if (state.isReceivePackUsed) {
            responseError(response, 409);
            request.resume();
            return;
        }
        state.isReceivePackUsed = true;
        const length = contentLength(request);
        const rejectionStatus = receivePackRejectionStatus(request, length);
        if (rejectionStatus !== null) {
            rejectRequest(request, response, rejectionStatus);
            return;
        }
        await relayReceivePack(request, response, branch, length, context);
    } finally {
        state.activeRequests -= 1;
    }
}

export async function startGitHubPushProxy(
    options: GitHubPushProxyOptions,
    dependencies: GitHubPushProxyDependencies = {}
): Promise<GitHubPushProxy> {
    const { repository, branch, signal } = options;
    const token = options.token;
    if (!repository || !isSafeGitBranchName(branch) || !isValidCredential(token)) {
        throw new Error("GitHub push authorization is unavailable.");
    }
    if (signal?.aborted) throw new Error("GitHub push was cancelled before transport startup.");

    const clientAuthorization = "Bearer " + randomBytes(32).toString("base64url");
    const upstreamRequest = dependencies.requestUpstream ?? requestGitHub;
    const controllers = new Set<AbortController>();
    const upstreamRequests = new Set<ClientRequest>();
    const originAuthorization = "Basic " + Buffer.from("x-access-token:" + token, "utf8").toString("base64");
    const state: GitHubPushProxyRequestState = {
        closing: undefined,
        activeRequests: 0,
        isReceivePackUsed: false
    };
    const requestContext: GitHubPushProxyRequestContext = {
        repository,
        branch,
        ...(signal && { signal }),
        clientAuthorization,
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
        throw new Error("GitHub push transport could not start.");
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
    const responseResolvers = Promise.withResolvers<IncomingMessage>();
    const upstreamResponse = responseResolvers.promise;
    const resolveResponse = responseResolvers.resolve;
    const rejectResponse = responseResolvers.reject;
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
