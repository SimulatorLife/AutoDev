/**
A Control API stand-in that can be put into the states a real service can be
in, so the Console's own failure states can be measured in a browser.

The Console's pages read the Control API on the server and promise the
operator an explicit state when a read cannot be answered: unavailable,
unauthorized, or an error. A unit test can prove the mapping from a failed
read to a rendered state; it cannot prove that the page an operator opens
shows that state rather than an empty table, a zero count, or the last
data it managed to load. This proxy is what makes the difference
measurable: it sits between the Console and the Control API fixture and
answers the way a service answers when it is down, when it refuses, or
when it fails.

It is deliberately not the fixture. The fixture answers a healthy service
with deterministic data, and the fixture's own contract is that its
responses are synthetic and complete. This one only ever *degrades* the
answer it forwards, and it always answers the control route honestly, so a
spec that flips the state and puts it back is leaving no trace.
*/
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_TOOLS_OPERATION_NAME,
    isRecord
} from "@simulatorlife/autodev-core";

const PORT = Number(process.env.AUTODEV_STATE_PROXY_PORT ?? 4370);
const UPSTREAM = process.env.AUTODEV_STATE_PROXY_UPSTREAM ?? "http://127.0.0.1:4368";

/**
The states a service can be in when the Console asks it a question.
*/
const STATES = ["normal", "slow", "timeout", "unavailable", "unauthorized", "error", "catalogue-invalid"] as const;

type ProxyState = (typeof STATES)[number];

const DELAY_MS = Number(process.env.AUTODEV_STATE_PROXY_DELAY_MS ?? 3000);
/**
A delayed answer past the Console's five-second read deadline.
*/
const TIMEOUT_DELAY_MS = 6000;

/**
How long the proxy waits for the service it stands in front of.

A service that accepts a request and then never answers is a state the
Console has to answer for, but the proxy used to wait on it forever: the
Console's read then waited on the proxy, and the page an operator opens
waited with it. The proxy's own deadline is longer than the Console's
five-second one on purpose -- the Console's deadline is the one that
should normally fire, and this is the backstop for a read that outlives it.
*/
const UPSTREAM_TIMEOUT_MS = Number(process.env.AUTODEV_STATE_PROXY_UPSTREAM_TIMEOUT_MS ?? 10_000);

const proxyState: { current: ProxyState } = { current: "normal" };

function readProxyState(): ProxyState {
    return proxyState.current;
}

function isProxyState(value: unknown): value is ProxyState {
    return typeof value === "string" && (STATES as readonly string[]).includes(value);
}

async function hasClientGoneDuringDelay(
    state: ProxyState,
    request: { readonly destroyed: boolean },
    response: { readonly destroyed: boolean }
): Promise<boolean> {
    if (state !== "slow" && state !== "timeout") return false;
    const delayMs = state === "timeout" ? TIMEOUT_DELAY_MS : DELAY_MS;
    await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
    });
    return request.destroyed || response.destroyed;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
    const encoded = Buffer.from(JSON.stringify(body));
    response.writeHead(status, {
        "content-type": "application/json",
        "content-length": encoded.length
    });
    response.end(encoded);
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
}

/**
One header value.

A header that arrived more than once arrives as an array, and an array is
not a header value: the first one is the one the caller meant.
*/
function headerValue(value: string | string[] | undefined): string {
    if (Array.isArray(value)) return value[0] ?? "";
    return value ?? "";
}

/**
The answer a degraded service gives, in the Control API's own error
envelope, so the Console reads the code the envelope carries.
*/
function degradedAnswer(degraded: ProxyState): {
    readonly status: number;
    readonly body: unknown;
} {
    if (degraded === "unauthorized")
        return {
            status: 401,
            body: {
                error: {
                    message: "The Control API refused this reader's credential.",
                    type: "autodev_control_api_error",
                    code: "autodev_control_api_unauthorized"
                }
            }
        };
    return {
        status: 503,
        body: {
            error: {
                message: "The Control API is not available right now.",
                type: "autodev_control_api_error",
                code: "autodev_control_api_unavailable"
            }
        }
    };
}

/**
The catalogue reads whose answer this proxy can break.

These are the reads that publish a *catalogue* -- a set of declared things
-- together with whether that catalogue could be applied. A service that
answers them with a broken catalogue is up, and its transport is healthy,
and it has told the truth: the declaration is invalid, or nobody read it.
That is a state the transport-level degradations above cannot express,
because they replace the answer instead of describing it.
*/
const operationPath = (operation: string): string => `/control/operations/${operation}`;

const CATALOGUE_ROUTES: Readonly<Record<string, string>> = {
    [operationPath(CONTROL_API_AGENTS_OPERATION_NAME)]: ".rulesync/agents.jsonc",
    [operationPath(CONTROL_API_HOOKS_OPERATION_NAME)]: ".rulesync/hooks.jsonc",
    [operationPath(CONTROL_API_MCP_CATALOG_OPERATION_NAME)]: ".rulesync/mcp.jsonc",
    [operationPath(CONTROL_API_PERMISSIONS_OPERATION_NAME)]: "config/config.autodev.toml",
    [operationPath(CONTROL_API_PROMPTS_OPERATION_NAME)]: ".rulesync/prompts",
    [operationPath(CONTROL_API_SKILLS_OPERATION_NAME)]: ".rulesync/skills",
    [operationPath(CONTROL_API_TOOLS_OPERATION_NAME)]: "tool catalog"
};

/**
The catalogue answer a broken declaration produces.

The operation envelope stays intact while its data describes the declaration
that could not be applied.
*/
function brokenCatalogue(pathname: string, body: unknown): unknown {
    if (!isRecord(body) || !isRecord(body.data)) return body;

    const data = body.data;
    let brokenData: Record<string, unknown>;

    if (pathname === operationPath(CONTROL_API_HOOKS_OPERATION_NAME)) {
        brokenData = {
            ...data,
            valid: false,
            issues: [
                {
                    location: CATALOGUE_ROUTES[pathname] ?? pathname,
                    message: "The hook declaration could not be applied."
                }
            ],
            events: []
        };
    } else if (pathname === operationPath(CONTROL_API_MCP_CATALOG_OPERATION_NAME)) {
        brokenData = {
            ...data,
            valid: false,
            issues: [
                {
                    location: CATALOGUE_ROUTES[pathname] ?? pathname,
                    message: "The MCP declaration could not be applied."
                }
            ],
            servers: []
        };
    } else if (pathname === operationPath(CONTROL_API_TOOLS_OPERATION_NAME)) {
        brokenData = {
            ...data,
            validity: "invalid",
            totalTools: null,
            tools: []
        };
    } else if (pathname === operationPath(CONTROL_API_SKILLS_OPERATION_NAME)) {
        brokenData = {
            ...data,
            valid: false,
            issues: [
                {
                    location: CATALOGUE_ROUTES[pathname] ?? pathname,
                    message: "The skill catalogue could not be applied."
                }
            ],
            skills: [],
            unresolvedAssignments: []
        };
    } else if (pathname === operationPath(CONTROL_API_PROMPTS_OPERATION_NAME)) {
        brokenData = {
            ...data,
            valid: false,
            issues: [
                {
                    location: CATALOGUE_ROUTES[pathname] ?? pathname,
                    message: "The prompt catalogue could not be applied."
                }
            ],
            totalCommands: null,
            commands: []
        };
    } else if (pathname === operationPath(CONTROL_API_AGENTS_OPERATION_NAME)) {
        // The agent catalogue is the execution contract's roles, so an unread
        // contract is an unread catalogue -- and the response says which of the
        // two it is.
        brokenData = {
            ...data,
            executionContractObserved: false,
            totalAgents: null,
            agents: []
        };
    } else if (pathname === operationPath(CONTROL_API_PERMISSIONS_OPERATION_NAME)) {
        // The role matrices are the execution contract's roles, for the same
        // reason: an unread contract leaves no matrix and is not an empty one.
        brokenData = {
            ...data,
            executionContractObserved: false,
            rolePermissions: {}
        };
    } else {
        return body;
    }

    return { ...body, data: brokenData };
}

const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/__state") {
        if (request.method === "GET") {
            sendJson(response, 200, { state: proxyState.current });
            return;
        }
        if (request.method === "POST") {
            const raw = await readBody(request);
            let requested: unknown;
            try {
                requested = (JSON.parse(raw) as { readonly state?: unknown }).state;
            } catch {
                sendJson(response, 400, { error: "the state must be sent as JSON" });
                return;
            }
            if (!isProxyState(requested)) {
                sendJson(response, 400, { error: `unknown state`, states: STATES });
                return;
            }
            proxyState.current = requested;
            sendJson(response, 200, { state: proxyState.current });
            return;
        }
        response.writeHead(405).end();
        return;
    }
    if (proxyState.current === "unavailable") {
        // A service that is down does not answer at all: the connection is
        // closed without a response, which is what the Console sees when the
        // Control API is not listening.
        request.socket.destroy();
        return;
    }
    // A service that is up but slow returns a healthy answer late. The timeout
    // state waits past the Console's deadline and lets the client abort first.
    if (await hasClientGoneDuringDelay(proxyState.current, request, response)) return;
    // The fixture may have changed state during the simulated delay.
    const state = readProxyState();
    if (["unavailable", "unauthorized", "error"].includes(state)) {
        const answer = degradedAnswer(state);
        sendJson(response, answer.status, answer.body);
        return;
    }
    let upstream: Response | null;
    try {
        upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
            method: request.method ?? "GET",
            headers: {
                authorization: headerValue(request.headers.authorization),
                "x-autodev-actor": headerValue(request.headers["x-autodev-actor"]),
                "content-type": headerValue(request.headers["content-type"]) || "application/json",
                // One connection per forwarded request. A pooled connection can be one
                // the service has already closed, and a request written into a closed
                // connection is never answered -- the caller waits for an answer that
                // cannot arrive. The traffic here is a test fixture's, so the
                // connection cost is not worth a hang.
                connection: "close"
            },
            body: request.method === "GET" || request.method === "HEAD" ? null : await readBody(request),
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
        });
    } catch {
        upstream = null;
    }
    if (upstream === null) {
        // The service this proxy stands in front of is not there, or it did not
        // answer in time. That is a state the Console has to answer for, not a
        // reason for the proxy to fall over: a harness that dies with its
        // upstream cannot measure the degraded states it exists to measure.
        const answer = degradedAnswer("unavailable");
        sendJson(response, answer.status, answer.body);
        return;
    }
    const payload = Buffer.from(await upstream.arrayBuffer());
    if (proxyState.current === "catalogue-invalid") {
        // The service answered, and the answer says the catalogue could not be
        // applied. The transport is healthy, so the answer is forwarded with the
        // catalogue broken in it -- the state a page has to answer for.
        const contentType = upstream.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
            const broken = brokenCatalogue(url.pathname, JSON.parse(payload.toString("utf8")) as unknown);
            sendJson(response, upstream.status, broken);
            return;
        }
    }
    response.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "content-length": payload.length
    });
    response.end(payload);
});

server.listen(PORT, "127.0.0.1", () => {
    process.stdout.write(`control api state proxy on ${String(PORT)}\n`);
});
