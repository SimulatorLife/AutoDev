/**
One bounded request to GitHub's API for pull request delivery.

A failure is typed and never carries the token or a response body. The one
exception is GitHub's own short validation message on a refused change, which
is what the caller has to act on.
*/
import { z } from "zod";

import { readBoundedJsonResponse } from "../shared/bounded-response.ts";

const GITHUB_API_URL = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REFUSAL_LENGTH = 500;
/**
A conflict, an unprocessable change, or a merge GitHub does not allow.
*/
const REFUSED_STATUSES = new Set([405, 409, 422]);

export type PullRequestFailure = "not_found" | "unauthorized" | "refused" | "unavailable";

export class PullRequestError extends Error {
    readonly reason: PullRequestFailure;

    constructor(reason: PullRequestFailure, message: string) {
        super(message);
        this.name = "PullRequestError";
        this.reason = reason;
    }
}

export interface GithubRequestOptions {
    readonly token: string;
    readonly fetchFn?: typeof fetch;
}

interface GithubRequest {
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly path: string;
    readonly body?: Readonly<Record<string, unknown>>;
}

const refusalDetailSchema = z.object({ message: z.string().optional() });
const refusalErrorSchema = z.string().or(refusalDetailSchema);
const refusalSchema = z.object({ message: z.string(), errors: z.array(refusalErrorSchema).optional() });

function refusalMessage(body: unknown): string {
    const parsed = refusalSchema.safeParse(body);
    if (!parsed.success) return "GitHub refused the change.";
    const details = (parsed.data.errors ?? []).map((error) => (typeof error === "string" ? error : error.message)).filter(Boolean);
    return `GitHub refused the change: ${[parsed.data.message, ...details].join("; ")}`.slice(0, MAX_REFUSAL_LENGTH);
}

async function readJson(response: Response): Promise<unknown> {
    const body = await readBoundedJsonResponse(response, { maxBytes: MAX_RESPONSE_BYTES, timeoutMs: REQUEST_TIMEOUT_MS, label: "GitHub response" });
    if (body.kind !== "ok") throw new PullRequestError("unavailable", body.message);
    return body.data;
}

export async function requestGithub(
    { method, path, body }: GithubRequest,
    { token, fetchFn: fetchFunction = fetch }: GithubRequestOptions
): Promise<unknown> {
    let response: Response;
    try {
        response = await fetchFunction(GITHUB_API_URL + path, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: {
                authorization: `Bearer ${token}`,
                accept: "application/vnd.github+json",
                "content-type": "application/json",
                "user-agent": "AutoDev"
            },
            ...(body && { body: JSON.stringify(body) })
        });
    } catch {
        const outcome = method === "GET" || path === "/graphql" ? "" : " The change may have been made; read the pull request before trying again.";
        throw new PullRequestError("unavailable", `GitHub could not be reached.${outcome}`);
    }
    if (response.status === 401 || response.status === 403) {
        throw new PullRequestError("unauthorized", `GitHub refused the configured token (HTTP ${response.status}).`);
    }
    if (response.status === 404) throw new PullRequestError("not_found", "GitHub has no such repository, branch or pull request for this token.");
    if (REFUSED_STATUSES.has(response.status)) throw new PullRequestError("refused", refusalMessage(await readJson(response)));
    if (!response.ok) throw new PullRequestError("unavailable", `GitHub answered HTTP ${response.status}.`);
    return response.status === 204 ? null : readJson(response);
}

const responseErrorSchema = z.object({ type: z.string().optional() });
const queryResponseSchema = z.object({ data: z.unknown().optional(), errors: z.array(responseErrorSchema).optional() });

/**
Run one GraphQL document. Null when GitHub says that what it names is not there.
*/
export async function queryGithub(query: string, variables: Readonly<Record<string, unknown>>, options: GithubRequestOptions): Promise<unknown> {
    const parsed = queryResponseSchema.safeParse(await requestGithub({ method: "POST", path: "/graphql", body: { query, variables } }, options));
    if (!parsed.success) throw new PullRequestError("unavailable", "GitHub answered in an unexpected shape.");
    const { data, errors = [] } = parsed.data;
    if (errors.some((error) => error.type === "FORBIDDEN")) {
        throw new PullRequestError("unauthorized", "The configured GitHub token may not do this.");
    }
    if (errors.some((error) => error.type !== "NOT_FOUND")) throw new PullRequestError("unavailable", "GitHub could not answer the query.");
    return errors.length > 0 ? null : (data ?? null);
}
