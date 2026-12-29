/**
MCP-side client for the single Runtime Control API run owner.
*/
import {
    asRecord,
    CONTROL_API_OPERATIONS_PATH,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    controlApiPlaytestingCapabilitiesResponseSchema,
    PLAYTESTS_ANALYST_ROLE,
    type PlaytestSessionReference,
    playtestVisualEpisodeRecordId,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointOrigin
} from "@simulatorlife/autodev-core";

import { PLAYTEST_PROCESS_SESSION_HEADER } from "../control-api/playtesting-session-context.ts";
import { readBoundedJsonResponse } from "../shared/bounded-response.ts";
import { readRuntimeSecret } from "../shared/runtime-secrets.ts";
import {
    playtestActiveRunsOutputSchema,
    playtestRunCancellationOutputSchema,
    playtestRunRequestLookupOutputSchema,
    playtestRunStartedOutputSchema,
    playtestRunStatusOutputSchema
} from "./operation-output-schemas.ts";
import {
    isPlaytestLaunchRefusal,
    PlaytestAnalysisSelectionError,
    type PlaytestAnalystPacketReference,
    type PlaytestAnalystReviewDispatch,
    PlaytestLaunchRefusedError,
    PlaytestMcpAuthorizationError,
    PlaytestMcpConflictError,
    type PlaytestMcpSession,
    PlaytestMcpUnavailableError,
    PlaytestMcpValidationError,
    type PlaytestRunCapabilities,
    type PlaytestRunControl,
    type PlaytestRunStatus
} from "./run-control.ts";
import { PLAYTEST_CONTROL_API_CLIENT_ROLES, type PlaytestControlApiClientRole } from "./session-roles.ts";

const PLAYTESTING_OPERATIONS_PATH = CONTROL_API_OPERATIONS_PATH + "/playtesting";
const ACTOR_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;
const PLAYTEST_CONTROL_API_CLIENT_ROLE_SET: ReadonlySet<string> = new Set(PLAYTEST_CONTROL_API_CLIENT_ROLES);
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_ACTIVE_RUNS = 64;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface PlaytestControlApiRunClientOptions {
    readonly baseUrl: string;
    readonly serviceToken: string;
    readonly actor: string;
    readonly sessionRole: PlaytestControlApiClientRole;
    readonly fetcher?: typeof fetch;
}

/**
The episode IDs a launch named are the Runtime's own rule: both execution
modes derive them deterministically from the batch they belong to, so a
receipt may only link the episodes its own batch names. The shape of the
manifest and its session references is Core's contract.
*/
function areSessionReferencesMatchingLaunch(sessions: readonly PlaytestSessionReference[], batchId: string): boolean {
    return sessions.every(({ assignmentId, episodeId }) => episodeId === playtestVisualEpisodeRecordId(batchId, assignmentId));
}

function loopbackBaseUrl(value: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new TypeError("Playtesting Control API URL is invalid.");
    }
    const host = url.hostname.toLowerCase();
    if (
        !["http:", "https:"].includes(url.protocol) ||
        !["127.0.0.1", "localhost", "[::1]", "::1"].includes(host) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== "/" && url.pathname !== "")
    ) {
        throw new TypeError("Playtesting Control API must use a loopback URL.");
    }
    return url.origin;
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
    if (!response.body) throw new TypeError("Control API returned an empty response.");
    const result = await readBoundedJsonResponse(response, {
        maxBytes: MAX_RESPONSE_BYTES,
        signal,
        label: "Playtesting Control API response"
    });
    if (result.kind !== "ok") {
        throw new TypeError(result.message);
    }
    return result.data;
}

function errorForResponse(status: number, value: unknown): Error {
    const details = asRecord(asRecord(value)?.error);
    const code = typeof details?.code === "string" ? details.code : "";
    const message = typeof details?.message === "string" ? details.message : "The Runtime Control API request failed.";
    if (isPlaytestLaunchRefusal(code)) return new PlaytestLaunchRefusedError(code, message);
    if (code === "playtest_analysis_selection_invalid") return new PlaytestAnalysisSelectionError();
    if (status === 403 || code.includes("forbidden") || code.includes("operator_required")) {
        return new PlaytestMcpAuthorizationError(message);
    }
    if (status === 400 || status === 404 || code.includes("invalid_request")) {
        return new PlaytestMcpValidationError(message);
    }
    if (status === 409) {
        return new PlaytestMcpConflictError(message);
    }
    return new PlaytestMcpUnavailableError(message);
}

function sessionHeader(session: PlaytestMcpSession): string {
    const processSession = {
        workspaceId: session.workspaceId,
        role: session.role,
        actor: session.actor,
        ...(session.taskId !== undefined && { taskId: session.taskId }),
        ...(session.runId !== undefined && { runId: session.runId })
    };
    return Buffer.from(JSON.stringify(processSession), "utf8").toString("base64url");
}

/**
All run state lives in Runtime's authenticated Control API process. The MCP
server forwards only typed operations and its trusted host-bound session;
it does not create a second runner, scheduler, budget map, or cancellation
registry.
*/
export function createPlaytestControlApiRunClient(
    options: PlaytestControlApiRunClientOptions
): PlaytestRunControl & PlaytestAnalystReviewDispatch<PlaytestAnalystPacketReference> {
    const baseUrl = loopbackBaseUrl(options.baseUrl);
    const token = options.serviceToken.trim();
    const actor = options.actor.trim();
    const sessionRole = options.sessionRole;
    if (!token || token.length > 4096 || !ACTOR_PATTERN.test(actor) || !PLAYTEST_CONTROL_API_CLIENT_ROLE_SET.has(sessionRole)) {
        throw new TypeError("Playtesting Control API credentials are invalid.");
    }
    const fetcher = options.fetcher ?? fetch;

    async function request(method: "GET" | "POST", path: string, session: PlaytestMcpSession, body?: unknown, waitMs = 0): Promise<unknown> {
        if (session.role !== sessionRole) {
            throw new PlaytestMcpAuthorizationError("The MCP role does not match the scoped Playtesting Control API credential.");
        }
        const requestSignal = AbortSignal.timeout(Math.max(DEFAULT_REQUEST_TIMEOUT_MS, waitMs + 5000));
        let response: Response;
        try {
            response = await fetcher(new URL(path, baseUrl), {
                method,
                headers: {
                    authorization: "Bearer " + token,
                    "x-autodev-actor": actor,
                    [PLAYTEST_PROCESS_SESSION_HEADER]: sessionHeader(session),
                    ...(body !== undefined && { "content-type": "application/json" })
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
                signal: requestSignal,
                cache: "no-store"
            });
        } catch {
            throw new PlaytestMcpUnavailableError("The Runtime Playtesting Control API is unavailable.");
        }
        let payload: unknown;
        try {
            payload = await boundedJson(response, requestSignal);
        } catch {
            throw new PlaytestMcpUnavailableError("The Runtime Control API response is malformed or oversized.");
        }
        if (!response.ok) throw errorForResponse(response.status, payload);
        return payload;
    }

    return {
        async listAnalystReviewRuns(session, workspaceId) {
            const query = new URLSearchParams({ workspaceId });
            const envelope = asRecord(await request("GET", PLAYTESTING_OPERATIONS_PATH + "/listAnalystReviewRuns?" + query, session));
            const parsed = controlApiPlaytestingAnalysesResponseSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.workspaceId !== workspaceId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned invalid analyst review status.");
            }
            return { runs: parsed.data.runs };
        },
        async dispatchAnalystReview(session, workspaceId, episodeIds) {
            const envelope = asRecord(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/dispatchAnalystReview", session, {
                    workspaceId,
                    episodeIds
                })
            );
            const parsed = controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.workspaceId !== workspaceId || parsed.data.requested !== episodeIds.length) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid analyst dispatch response.");
            }
            return {
                run: parsed.data.analysis,
                packets: parsed.data.packets,
                receipts: parsed.data.receipts,
                budget: parsed.data.budget
            };
        },
        async getCapabilities(session, workspaceId): Promise<PlaytestRunCapabilities> {
            const envelope = asRecord(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/capabilities", session, { workspaceId }));
            const parsed = controlApiPlaytestingCapabilitiesResponseSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.workspaceId !== workspaceId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an incompatible playtest response.");
            }
            return parsed.data;
        },
        async startRun(session, requestBody) {
            const envelope = asRecord(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/run", session, { launchRequest: requestBody }));
            const parsed = playtestRunStartedOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid batch acknowledgement.");
            }
            const response = parsed.data;
            if (!areSessionReferencesMatchingLaunch(response.sessions, response.batchId)) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid batch acknowledgement.");
            }
            return response;
        },
        async lookupRunByRequest(session, workspaceId, requestId) {
            const envelope = asRecord(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/lookupRequest", session, { workspaceId, requestId }));
            const parsed = playtestRunRequestLookupOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.requestId !== requestId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid request-recovery receipt.");
            }
            return parsed.data;
        },
        async listActiveRuns(session, workspaceId) {
            const envelope = asRecord(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/activeRuns", session, { workspaceId }));
            const parsed = playtestActiveRunsOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an incompatible playtest response.");
            }
            const response = parsed.data;
            // Every entry drives live progress rendering, so one malformed status
            // record fails the whole read rather than a partial view. The shape of
            // an entry is Core's contract; how many runs one read may carry is
            // the Runtime's own bound.
            if (response.runs.length > MAX_ACTIVE_RUNS) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned invalid active-run data.");
            }
            return response.runs;
        },
        async cancelRun(session, workspaceId, batchId) {
            const envelope = asRecord(await request("POST", PLAYTESTING_OPERATIONS_PATH + "/cancel", session, { workspaceId, batchId }));
            const parsed = playtestRunCancellationOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.batchId !== batchId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned an invalid cancellation acknowledgement.");
            }
            return parsed.data;
        },
        async waitForRun(session, workspaceId, batchId, waitMs): Promise<PlaytestRunStatus> {
            const envelope = asRecord(
                await request("POST", PLAYTESTING_OPERATIONS_PATH + "/wait", session, { workspaceId, batchId, waitMs }, waitMs)
            );
            const parsed = playtestRunStatusOutputSchema.safeParse(envelope?.data);
            if (envelope?.ok !== true || !parsed.success || parsed.data.batchId !== batchId) {
                throw new PlaytestMcpUnavailableError("The Runtime Control API returned a mismatched run identifier.");
            }
            return parsed.data;
        }
    };
}

/**
Build the process client only when the secured local Control API is configured.
*/
export function playtestControlApiRunClientFromEnvironment(
    environment: NodeJS.ProcessEnv = process.env,
    fetcher?: typeof fetch
): (PlaytestRunControl & PlaytestAnalystReviewDispatch<PlaytestAnalystPacketReference>) | null {
    const sessionRole = environment.AUTODEV_PLAYTEST_CONTROL_API_ROLE?.trim() ?? "";
    const configuredMcpRole = environment.AUTODEV_PLAYTEST_ROLE?.trim() ?? "";
    if (configuredMcpRole === PLAYTESTS_ANALYST_ROLE) {
        if (sessionRole && sessionRole !== configuredMcpRole) {
            throw new PlaytestMcpUnavailableError("The configured Playtesting MCP role does not match its Control API session role.");
        }
        return null;
    }
    const configuredUrl = environment.AUTODEV_CONTROL_API_BASE_URL?.trim();
    const rawHost = environment.AUTODEV_CONTROL_API_LISTEN_HOST?.trim();
    let baseUrl = configuredUrl ?? "";
    if (!baseUrl && rawHost) {
        const host = resolveServiceHost(rawHost, "127.0.0.1", "AUTODEV_CONTROL_API_LISTEN_HOST");
        const port = resolveServicePort(environment.AUTODEV_CONTROL_API_LISTEN_PORT?.trim(), {
            kind: "client-address",
            name: "AUTODEV_CONTROL_API_LISTEN_PORT",
            fallback: 4101
        });
        baseUrl = serviceEndpointOrigin(host, port);
    }
    if (!baseUrl) {
        throw new PlaytestMcpUnavailableError("Configure the private Runtime Control API URL before enabling Playtesting MCP.");
    }
    const serviceToken =
        environment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN?.trim() || readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", environment) || "";
    const actor = environment.AUTODEV_PLAYTEST_CONTROL_API_ACTOR?.trim() ?? "";
    if (configuredMcpRole !== sessionRole || !serviceToken || !actor || !PLAYTEST_CONTROL_API_CLIENT_ROLE_SET.has(sessionRole)) {
        throw new PlaytestMcpUnavailableError("Configure the trusted Playtesting Control API credentials and actor.");
    }
    return createPlaytestControlApiRunClient({
        baseUrl,
        serviceToken,
        actor,
        sessionRole: sessionRole as PlaytestControlApiRunClientOptions["sessionRole"],
        ...(fetcher !== undefined && { fetcher })
    });
}
