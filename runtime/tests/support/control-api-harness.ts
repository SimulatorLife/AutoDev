import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";

/**
The slice of `ServerResponse` a route actually touches, captured so a test can
assert on status, headers and body without binding a socket.
*/
export interface RecordedResponse extends ServerResponse {
    readonly statusCode: number;
    readonly headers: Record<string, string | number>;
    readonly body: string;
}

/**
A writable stand-in for `ServerResponse` that records response bytes and
headers while retaining Node stream behavior for gateway streaming tests.
*/
class ResponseRecorder extends Writable {
    private readonly chunks: Buffer[] = [];

    statusCode = 0;
    headers: Record<string, string | number> = {};
    body = "";
    headersSent = false;

    setHeader(name: string, value: string | number): this {
        this.headers[name.toLowerCase()] = value;
        return this;
    }

    writeHead(status: number, headers?: Record<string, string | number>): this {
        this.statusCode = status;
        if (headers) Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
    }

    override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.chunks.push(Buffer.from(chunk));
        this.body = Buffer.concat(this.chunks).toString("utf8");
        callback();
    }
}

export function responseRecorder(): RecordedResponse {
    return new ResponseRecorder() as unknown as RecordedResponse;
}

/**
The parsed JSON body, or `null` for an empty body or a non-JSON one.
*/
export function responseBody(response: RecordedResponse): Record<string, unknown> | null {
    if (!response.body) return null;
    try {
        return JSON.parse(response.body) as Record<string, unknown>;
    } catch {
        return null;
    }
}

function isRecordedResponse(value: RecordedResponse | Record<string, unknown> | null): value is RecordedResponse {
    return value instanceof ResponseRecorder;
}

/**
Extract the machine-readable `error.code` field from either a recorded
response or an already-parsed JSON response body.
*/
export function errorCode(responseOrBody: RecordedResponse | Record<string, unknown> | null): unknown {
    const body = isRecordedResponse(responseOrBody) ? responseBody(responseOrBody) : responseOrBody;
    const envelope = body?.error;
    return typeof envelope === "object" && envelope !== null ? (envelope as Record<string, unknown>).code : undefined;
}

/**
A request the route can read without a socket; a `body` is sent as JSON.
*/
export function makeRequest(method: string, url: string, body?: Record<string, unknown>): IncomingMessage {
    const stream = Readable.from(body ? [JSON.stringify(body)] : []);
    return Object.assign(stream, {
        method,
        url,
        headers: body ? { "content-type": "application/json" } : {}
    }) as IncomingMessage;
}

/**
The credential and actor allowlists the Control API reads from the
environment.
*/
export interface ControlApiCredential {
    readonly token: string;
    readonly viewers?: string;
    readonly operators?: string;
    readonly hostAdmins?: string;
}

/**
The parts of an authenticated Control API request a test chooses.
*/
export interface AuthorizedRequestOptions {
    readonly body?: unknown;
    readonly actor?: string | null;
    readonly token?: string | null;
}

/**
Install the Control API credential and return the function that restores the
environment it replaced.

The credential is the Runtime's contract for who may act: the service token
proves the caller is the Console, and the allowlists decide which actor the
request may act as. One installer owns both, so a test cannot grant an actor
by remembering one variable and forgetting the other.
*/
export function installControlApiCredential(credential: ControlApiCredential): () => void {
    const installed: { readonly name: string; readonly previous: string | undefined }[] = [];
    const assign = (name: string, value: string | undefined): void => {
        if (value === undefined) return;
        installed.push({ name, previous: process.env[name] });
        process.env[name] = value;
    };
    assign("AUTODEV_CONTROL_API_TOKEN", credential.token);
    assign("AUTODEV_CONTROL_VIEWERS", credential.viewers);
    assign("AUTODEV_CONTROL_OPERATORS", credential.operators);
    assign("AUTODEV_CONTROL_HOST_ADMINS", credential.hostAdmins);
    return () => {
        for (const { name, previous } of installed.reverse()) {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        }
        installed.length = 0;
    };
}

/**
Run `run` with the Control API credential installed, and remove it again
afterwards, so a grant one test makes cannot reach the next one.
*/
export async function withControlApiCredential<T>(credential: ControlApiCredential, run: () => Promise<T> | T): Promise<T> {
    const restore = installControlApiCredential(credential);
    try {
        return await run();
    } finally {
        restore();
    }
}

/**
An authenticated Control API request: the service credential and the actor
claim the Control API authorizes, without a socket.

A mutation route requires the JSON media type, so the request carries it
whether or not it has a body.
*/
export function makeAuthorizedRequest(method: string, url: string, options: AuthorizedRequestOptions = {}): IncomingMessage {
    const payload = options.body === undefined ? "" : JSON.stringify(options.body);
    const headers: Record<string, string> = {
        host: "127.0.0.1",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload))
    };
    if (options.token !== null && options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (options.actor !== null && options.actor !== undefined) headers["x-autodev-actor"] = options.actor;
    return Object.assign(Readable.from([payload]), {
        method,
        url,
        headers
    }) as unknown as IncomingMessage;
}
