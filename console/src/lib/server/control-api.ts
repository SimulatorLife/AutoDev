/**
Server-only typed fetcher for the AutoDev Control API.

This module is the single owner of the service credential and the canonical
local actor identity used by the Console. It MUST only be imported by
Server Components, Server Actions, or other server-only code paths.

- The service token is read from `process.env.AUTODEV_CONTROL_API_TOKEN`.
  It is never serialized to a client payload, log line, or error message.
  The actor header is the canonical `LOCAL_CONTROL_API_ACTOR` exported by
  `@simulatorlife/autodev-core`. It is never read from any browser-supplied
  header or query parameter.
  f the upstream Control API is unavailable, this module returns a
discriminated `ControlApiResult` so the UI can render a clear unavailable
state instead of fabricating values.
*/
import nodePath from "node:path";

import {
    CHATGPT_GOALS_SCHEMA_ID,
    CHATGPT_TUNNEL_SCHEMA_ID,
    type ChatgptConversationLookup,
    type ChatgptGoalsStatus,
    chatgptGoalsStatusSchema,
    type ChatgptTunnelMutation,
    type ChatgptTunnelStatus,
    chatgptTunnelStatusSchema,
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    CONTROL_API_CONCURRENCY_SCHEMA_ID,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_SCHEMA_ID,
    CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
    CONTROL_API_GITHUB_SCHEMA_ID,
    CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
    CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_MCP_APPLIED_OPERATION_NAME,
    CONTROL_API_MCP_APPLIED_SCHEMA_ID,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID,
    CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    CONTROL_API_MCPS_SCHEMA_ID,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_MODEL_PATCH_SCHEMA_ID,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
    CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_QUALIFICATION_SCHEMA_ID,
    CONTROL_API_SEARCH_OPERATION_NAME,
    CONTROL_API_SEARCH_SCHEMA_ID,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_TOOLS_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID,
    CONTROL_API_WORKSPACES_SCHEMA_ID,
    type ControlApiAgentDetailResponse,
    controlApiAgentDetailResponseSchema,
    type ControlApiAgentEnablementPatchResponse,
    controlApiAgentEnablementPatchResponseSchema,
    type ControlApiAgentsResponse,
    controlApiAgentsResponseSchema,
    type ControlApiConcurrencyUpdateOptions,
    type ControlApiConcurrencyUpdateResponse,
    controlApiConcurrencyUpdateResponseSchema,
    type ControlApiError,
    type ControlApiEvaluationsResponse,
    controlApiEvaluationsResponseSchema,
    type ControlApiGithubManagedJobPatchRequest,
    type ControlApiGithubManagedJobPatchResponse,
    controlApiGithubManagedJobPatchResponseSchema,
    type ControlApiGithubResponse,
    controlApiGithubResponseSchema,
    type ControlApiGithubWorkflowEnablementPatchRequest,
    type ControlApiGithubWorkflowEnablementPatchResponse,
    controlApiGithubWorkflowEnablementPatchResponseSchema,
    type ControlApiHooksAppliedResponse,
    controlApiHooksAppliedResponseSchema,
    type ControlApiHooksResponse,
    controlApiHooksResponseSchema,
    type ControlApiMcpAppliedResponse,
    controlApiMcpAppliedResponseSchema,
    type ControlApiMcpRuntimeResponse,
    controlApiMcpRuntimeResponseSchema,
    type ControlApiMcpServerPatchRequest,
    type ControlApiMcpServerPatchResponse,
    controlApiMcpServerPatchResponseSchema,
    type ControlApiMcpsResponse,
    controlApiMcpsResponseSchema,
    type ControlApiMcpToolInventoryResponse,
    controlApiMcpToolInventoryResponseSchema,
    type ControlApiModelPatchResponse,
    controlApiModelPatchResponseSchema,
    type ControlApiModelsResponse,
    controlApiModelsResponseSchema,
    type ControlApiPermissionsResponse,
    controlApiPermissionsResponseSchema,
    controlApiPlaytestingActiveRunsOperationOutputSchema,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    type ControlApiPlaytestingCapabilitiesOperationOutput,
    controlApiPlaytestingCapabilitiesOperationOutputSchema,
    type ControlApiPlaytestingEpisodeDetailResponse,
    controlApiPlaytestingEpisodeDetailResponseSchema,
    type ControlApiPlaytestingEpisodeFindingCountsResponse,
    controlApiPlaytestingEpisodeFindingCountsResponseSchema,
    type ControlApiPlaytestingPageResponse,
    controlApiPlaytestingPageResponseSchema,
    type ControlApiPlaytestingResource,
    type ControlApiPlaytestingReviewsResponse,
    controlApiPlaytestingReviewsResponseSchema,
    type ControlApiPromptDetailResponse,
    controlApiPromptDetailResponseSchema,
    type ControlApiPromptsResponse,
    controlApiPromptsResponseSchema,
    type ControlApiPromptVersionResponse,
    controlApiPromptVersionResponseSchema,
    type ControlApiPromptVersionsResponse,
    controlApiPromptVersionsResponseSchema,
    controlApiProviderAgentModelPatchResponseSchema,
    type ControlApiProviderCheckResponse,
    controlApiProviderCheckResponseSchema,
    controlApiProviderEnabledPatchResponseSchema,
    type ControlApiProviderHostPatchResponse,
    controlApiProviderHostPatchResponseSchema,
    type ControlApiProviderLimitsPatchResponse,
    controlApiProviderLimitsPatchResponseSchema,
    type ControlApiProviderModelsResponse,
    controlApiProviderModelsResponseSchema,
    controlApiProviderRolePatchResponseSchema,
    type ControlApiProviderRoutingUpdateResponse,
    type ControlApiProvidersResetResponse,
    controlApiProvidersResetResponseSchema,
    type ControlApiProvidersResponse,
    controlApiProvidersResponseSchema,
    type ControlApiProviderVersionsResponse,
    controlApiProviderVersionsResponseSchema,
    type ControlApiQualificationResponse,
    controlApiQualificationResponseSchema,
    type ControlApiRuntimeResponse,
    controlApiRuntimeResponseSchema,
    type ControlApiSearchResponse,
    controlApiSearchResponseSchema,
    type ControlApiSkillContentResponse,
    controlApiSkillContentResponseSchema,
    type ControlApiSkillsResponse,
    controlApiSkillsResponseSchema,
    type ControlApiToolsResponse,
    controlApiToolsResponseSchema,
    type ControlApiWorkspaceCodeGraphStatusResponse,
    controlApiWorkspaceCodeGraphStatusResponseSchema,
    type ControlApiWorkspacePlaytestingGrantResponse,
    controlApiWorkspacePlaytestingGrantResponseSchema,
    type ControlApiWorkspacesResponse,
    controlApiWorkspacesResponseSchema,
    type DelegatedTaskLookup,
    delegatedTaskLookupSchema,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    type ExternalWorkspaceAdmissionMutation,
    type ExternalWorkspaceAdmissionsStatus,
    externalWorkspaceAdmissionsStatusSchema,
    isChatgptConversationLookup,
    isSessionChangeAttributionReport,
    isSessionDiagnosticsReport,
    isSessionFleetScanResponse,
    isSessionHookDenialsResponse,
    LOCAL_CONTROL_API_ACTOR,
    PLAYTEST_WORKSPACE_ID_PATTERN,
    type PlaytestingReadWindowOutput,
    type RecoveryDiagnosticsReportContract,
    recoveryDiagnosticsReportSchema,
    type SessionChangeAttributionReport,
    type SessionDiagnosticsReport,
    type SessionFleetScanResponse,
    type SessionHookDenialsResponse,
    type UsageOperationQuery,
    type UsageOperationResponse
} from "@simulatorlife/autodev-core";
import { REQUEST_TIMEOUT_MS } from "@simulatorlife/autodev-data/usage";
import { DelegateBackoff, handleWhen, retry, TaskCancelledError, timeout, TimeoutStrategy, wrap } from "cockatiel";
import createClient from "openapi-fetch";

import { readBoundedJsonResponse, readBoundedResponseBytes, readBoundedResponseText } from "../bounded-response.ts";
import type { operations as AutoDevelopmentOperations, paths as AutoDevelopmentOperationPaths } from "./operations-openapi.ts";
import { readSecretFromFile } from "./secret-file.ts";

export type ControlApiResult<T> =
    | { readonly kind: "ok"; readonly data: T }
    | {
          readonly kind: "unauthorized";
          readonly status: number;
          readonly code: string;
          readonly message: string;
      }
    | {
          readonly kind: "http-error";
          readonly status: number;
          readonly code: string;
          readonly message: string;
      }
    | {
          readonly kind: "unreachable";
          readonly message: string;
          /**
      The read was abandoned at the Console's own deadline rather than refused
      by the service.
      
      Additive and optional, so every consumer that branches on
      `kind === "unreachable"` is unaffected -- but it is the difference
      between two materially different facts. Measured in Chromium against a
      Control API fixture that accepts the request and never answers: the page
      settled on `autodev_unreachable` carrying the browser's own `AbortError`
      text, "This operation was aborted", followed by the advice to configure
      the server-side integration. None of which is true. The service was
      reachable -- it is holding the connection open -- and the operator's
      next move is to look at why the query is slow, not to reconfigure a
      credential that is working.
      */
          readonly timedOut?: boolean;
      }
    | {
          readonly kind: typeof INVALID_RESPONSE_KIND;
          readonly code: string;
          readonly message: string;
      };

const DEFAULT_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
const CONTROL_API_TIMEOUT_MS = 5000;
const CONTROL_API_USAGE_TIMEOUT_MS = REQUEST_TIMEOUT_MS + 20_000;
const GITHUB_CONTROL_API_TIMEOUT_MS = 20_000;
/**
Playtesting reads and writes are answered by the Control API's
ClickHouse-backed store. Measured against the live Control API, one
playtesting read takes 1-3 seconds on its own, and the playtesting page
fans five of them out in parallel, so the generic 5-second Control API
deadline expires against a service that is answering normally. The
GitHub projection already carries its own budget for the same reason.
*/
export const PLAYTESTING_CONTROL_API_TIMEOUT_MS = 20_000;
const INVALID_RESPONSE_KIND = "invalid-response" as const;
const PROMPT_VERSION_TIMEOUT_MS = 12_000;
const TRAILING_SLASHES = /\/+$/u;

export interface ControlApiConfig {
    readonly baseUrl: string;
    readonly serviceToken: string;
}

export function readControlApiConfig(environment: NodeJS.ProcessEnv = process.env): ControlApiConfig | null {
    let serviceToken = environment.AUTODEV_CONTROL_API_TOKEN?.trim() ?? "";
    if (!serviceToken) {
        const home = environment.HOME?.trim();
        const codexHome = environment.CODEX_HOME?.trim() || (home ? nodePath.join(home, ".codex") : null);
        if (codexHome) {
            const secretFile = environment.AUTODEV_OPENLIT_SECRET_FILE?.trim() || nodePath.join(codexHome, "openlit-secrets.env");
            serviceToken = readSecretFromFile(secretFile, "AUTODEV_CONTROL_API_TOKEN") ?? "";
        }
    }
    if (!serviceToken) return null;
    const baseUrl = environment.AUTODEV_CONTROL_API_BASE_URL?.trim() || DEFAULT_CONTROL_API_BASE_URL;
    return { baseUrl: baseUrl.replace(TRAILING_SLASHES, ""), serviceToken };
}

export interface FetchControlApiOptions {
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    readonly maxResponseBytes?: number;
}

/**
Issues an authenticated GET against the AutoDev Control API.

Never accepts a `headers` argument; the only headers sent are the canonical
service credential and the canonical local actor identity. No browser header
is ever forwarded.
*/
/**
Transport failures as a sentence an operator can act on, keyed by the standard
cause code the platform reports.

`fetch` itself is no use as a diagnostic: every one of these arrives as
`TypeError: fetch failed`, which says that something failed and nothing about
what. What separates them is `error.cause.code` -- `ECONNREFUSED` against a
Control API that is not running, `ENOTFOUND` against a host that does not
resolve, `ECONNRESET` against one that accepted the connection and dropped it
-- and each points at a different thing to check.

`cause.message` is deliberately not forwarded. It reads
"connect ECONNREFUSED 127.0.0.1:4101", which puts the configured Control API
address into a browser-rendered panel. The errno name is a stable standard
identifier and carries the same diagnostic value without the address.

An unrecognised code is still named rather than dropped: a cause the Console
has not seen before is more informative than a sentence that claims to be the
whole story.
*/
const TRANSPORT_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
    ECONNREFUSED: "Nothing is listening at the configured AutoDev Control API address.",
    ENOTFOUND: "The configured AutoDev Control API host could not be resolved.",
    EAI_AGAIN: "The configured AutoDev Control API host could not be resolved right now.",
    ECONNRESET: "The AutoDev Control API closed the connection before answering.",
    EHOSTUNREACH: "The configured AutoDev Control API address could not be reached.",
    ETIMEDOUT: "The connection to the AutoDev Control API did not open in time."
};

function describeTransportFailure(error: unknown): string {
    const cause = (error as { readonly cause?: unknown } | null | undefined)?.cause;
    const code = (cause as { readonly code?: unknown } | null | undefined)?.code;
    if (typeof code !== "string") {
        return "The Console could not open a connection to the AutoDev Control API.";
    }
    return TRANSPORT_FAILURE_MESSAGES[code] ?? `The Console could not reach the AutoDev Control API (${code}).`;
}

/**
The one place a request that never completed is turned into a result.

Reads and writes share this classifier, so a timeout or transport error is
reported the same way whichever request failed.
*/
function transportFailure(
    error: unknown,
    isAbortedByDeadline: boolean,
    timeoutMs: number
): {
    readonly kind: "unreachable";
    readonly message: string;
    readonly timedOut?: boolean;
} {
    if (isAbortedByDeadline) {
        return {
            kind: "unreachable",
            timedOut: true,
            message: `The AutoDev Control API did not answer within ${Math.round(timeoutMs / 1000)}s.`
        };
    }
    return { kind: "unreachable", message: describeTransportFailure(error) };
}

const RETRYABLE_NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"]);

function isRetryableNetworkError(error: unknown): boolean {
    const cause = (error as { readonly cause?: unknown } | null | undefined)?.cause;
    const code = (cause as { readonly code?: unknown } | null | undefined)?.code;
    return typeof code === "string" && RETRYABLE_NETWORK_CODES.has(code);
}

/**
The one deadline-and-retry policy for Control API requests.

The Console's own deadline wraps the whole request, retries included, and
its signal -- which also follows a caller-supplied abort -- is the one every
attempt hands to `fetch`. A caller's signal therefore only ever ends a
request sooner: it can never replace the deadline, so a page waiting on the
read always gets an explicit result.

`maxRetries` counts retries after the first attempt. Only transport codes in
`RETRYABLE_NETWORK_CODES` are retried (never an abort, never a service
answer), waiting `retryDelayMs` times the retry number between attempts.
Mutations pass no retries and so run under the deadline alone.
*/
async function executeControlApiRequest<T>(
    attempt: (signal: AbortSignal) => Promise<ControlApiResult<T>>,
    options: FetchControlApiOptions,
    maxRetries: number
): Promise<ControlApiResult<T>> {
    const timeoutMs = options.timeoutMs ?? CONTROL_API_TIMEOUT_MS;
    const deadline = timeout(timeoutMs, TimeoutStrategy.Aggressive);
    const policy =
        maxRetries > 0
            ? wrap(
                  deadline,
                  retry(handleWhen(isRetryableNetworkError), {
                      maxAttempts: maxRetries,
                      backoff: new DelegateBackoff(({ attempt: retryNumber }) => (options.retryDelayMs ?? 100) * retryNumber)
                  })
              )
            : deadline;
    try {
        return await policy.execute(({ signal }) => attempt(signal), options.signal);
    } catch (error) {
        // The deadline is read off the policy's own error rather than off the
        // transport error: an abort surfaces as a `DOMException` whose message is a
        // browser implementation detail ("This operation was aborted"), and
        // forwarding that says nothing about the operator's system. A caller that
        // gave up is not the Console's deadline.
        const isAbortedByDeadline = error instanceof TaskCancelledError && !options.signal?.aborted;
        return transportFailure(error, isAbortedByDeadline, timeoutMs);
    }
}

export interface ControlApiBinaryData {
    readonly bytes: Uint8Array;
    readonly mediaType: (typeof DISPLAYABLE_EPISODE_MEDIA_TYPES)[number];
}

const BINARY_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
/**
Default JSON response cap for Control API operations. 4 MiB comfortably covers
large paginated usage, session, tool-catalog, and playtesting list responses
while preventing runaway allocations.
*/
export const CONTROL_API_JSON_MAX_BYTES = 4 * 1024 * 1024;
const CONTROL_API_ERROR_MAX_BYTES = 64 * 1024;
const CONTROL_API_ERROR_BODY_TIMEOUT_MS = 2000;
const CONTENT_LENGTH_PATTERN = /^\d+$/u;
const PLAYTEST_FRAME_ROUTE_PATTERN = /^\/control\/playtesting\/episodes\/([^/]+)\/media\/([^/]+)$/u;
const FRAME_ID_PATTERN = /^[A-Za-z0-9._:%-]{1,512}$/u;
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
/**
Inert raster frames, and the plain-text launch logs an episode links.
*/
const DISPLAYABLE_EPISODE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "text/plain"] as const;

function isValidPlaytestFramePath(path: string): boolean {
    const url = new URL(path, "http://127.0.0.1");
    const match = url.pathname.match(PLAYTEST_FRAME_ROUTE_PATTERN);
    const workspaceValues = url.searchParams.getAll("workspaceId");
    return (
        url.origin === "http://127.0.0.1" &&
        match !== null &&
        FRAME_ID_PATTERN.test(match[1]!) &&
        FRAME_ID_PATTERN.test(match[2]!) &&
        workspaceValues.length === 1 &&
        WORKSPACE_ID_PATTERN.test(workspaceValues[0]!) &&
        url.searchParams.keys().every((key) => key === "workspaceId")
    );
}

async function readBoundedBinary(response: Response, maximumBytes: number, isEmptyAllowed: boolean, signal: AbortSignal): Promise<Uint8Array> {
    const result = await readBoundedResponseBytes(response, {
        maxBytes: maximumBytes,
        signal,
        label: "Control API Playtesting frame"
    });
    if (result.kind === "oversized") {
        throw new RangeError("The Control API image exceeded the display bound.");
    }
    if (result.kind !== "ok") {
        throw new TypeError("The Control API returned an unreadable image body.");
    }
    if (!isEmptyAllowed && result.bytes.byteLength === 0) {
        throw new TypeError("The Control API returned an empty image body.");
    }
    return result.bytes;
}

/**
Authenticated, bounded read of episode-linked Playtesting media: a frame or
a launch log. Only the fixed local Control API route, inert raster image
types and plain text are accepted; the service credential never reaches the
browser.
*/
export function fetchControlApiBinary(
    path: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiBinaryData>> {
    if (!isValidPlaytestFramePath(path)) {
        return Promise.resolve({
            kind: INVALID_RESPONSE_KIND,
            code: "autodev_control_api_invalid_playtesting_frame_path",
            message: "The Console refused an invalid Playtesting frame path."
        });
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    return executeControlApiRequest((signal) => readControlApiBinaryFrame(fetchImpl, path, config, signal), options, options.maxRetries ?? 2);
}

/**
The media type of a Playtesting frame, or `null` when the Control API
returned a type the Console will not display.
*/
function displayableFrameMediaType(contentType: string): string | null {
    const separator = contentType.indexOf(";");
    const mediaType = (separator === -1 ? contentType : contentType.slice(0, separator)).trim().toLowerCase();
    if (!(DISPLAYABLE_EPISODE_MEDIA_TYPES as readonly string[]).includes(mediaType)) {
        return null;
    }
    return mediaType;
}

/**
True when the declared content length already exceeds the display bound.
*/
function isBinaryResponseLimitExceeded(contentLength: string | null): boolean {
    return contentLength !== null && CONTENT_LENGTH_PATTERN.test(contentLength) && Number(contentLength) > BINARY_RESPONSE_MAX_BYTES;
}

/**
The result for a frame body that could not be read within the bound.
*/
function binaryReadFailure(error: unknown): ControlApiResult<ControlApiBinaryData> {
    if (error instanceof RangeError) {
        return {
            kind: "http-error",
            status: 413,
            code: "autodev_control_api_playtesting_frame_too_large",
            message: "The selected frame exceeds the Console display bound."
        };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_playtesting_frame_body",
        message: "The Control API returned an unreadable Playtesting frame."
    };
}

/**
One attempt at reading a Playtesting frame: the request, the type and size
guards, and the bounded body read.
*/
async function readControlApiBinaryFrame(
    fetchImpl: typeof fetch,
    path: string,
    config: ControlApiConfig,
    signal: AbortSignal
): Promise<ControlApiResult<ControlApiBinaryData>> {
    const response = await fetchImpl(`${config.baseUrl}${path}`, {
        method: "GET",
        redirect: "error",
        headers: {
            Authorization: `Bearer ${config.serviceToken}`,
            "X-AutoDev-Actor": LOCAL_CONTROL_API_ACTOR,
            Accept: DISPLAYABLE_EPISODE_MEDIA_TYPES.join(", ")
        },
        signal
    });
    if (!response.ok) return readControlApiFailure(response, signal);

    const mediaType = displayableFrameMediaType(response.headers.get("content-type") ?? "");
    if (mediaType === null) {
        return {
            kind: INVALID_RESPONSE_KIND,
            code: "autodev_control_api_invalid_playtesting_frame_type",
            message: "The Control API returned a non-displayable Playtesting frame type."
        };
    }
    if (isBinaryResponseLimitExceeded(response.headers.get("content-length"))) {
        return {
            kind: "http-error",
            status: 413,
            code: "autodev_control_api_playtesting_frame_too_large",
            message: "The selected frame exceeds the Console display bound."
        };
    }
    try {
        // A launch step that printed nothing has an empty log; a frame never does.
        const bytes = await readBoundedBinary(response, BINARY_RESPONSE_MAX_BYTES, mediaType === "text/plain", signal);
        return {
            kind: "ok",
            data: {
                bytes,
                mediaType: mediaType as ControlApiBinaryData["mediaType"]
            }
        };
    } catch (error) {
        return binaryReadFailure(error);
    }
}

function controlApiFailureFromBody<T>(status: number, raw: unknown): ControlApiResult<T> {
    let body: Partial<ControlApiError> = {};
    if (raw !== null && typeof raw === "object") {
        const nested = (raw as { readonly error?: unknown }).error;
        body = nested !== null && typeof nested === "object" ? (nested as Partial<ControlApiError>) : (raw as Partial<ControlApiError>);
    }
    return {
        kind: status === 401 || status === 403 ? "unauthorized" : "http-error",
        status,
        code: body.code ?? `autodev_control_api_${status}`,
        message: body.message ?? `AutoDev Control API rejected the request with status ${status}.`
    };
}

async function readControlApiFailure<T>(response: Response, signal?: AbortSignal): Promise<ControlApiResult<T>> {
    const parsed = await readBoundedJsonResponse(response, {
        maxBytes: CONTROL_API_ERROR_MAX_BYTES,
        timeoutMs: CONTROL_API_ERROR_BODY_TIMEOUT_MS,
        signal,
        label: "AutoDev Control API error response"
    });
    // HTTP status is authoritative even when the bounded error body cannot be parsed.
    return controlApiFailureFromBody(response.status, parsed.kind === "ok" ? parsed.data : undefined);
}

class ControlApiBoundedReadError extends Error {
    readonly reason: "oversized" | "malformed" | "timed-out" | "aborted" | "unavailable";

    constructor(reason: "oversized" | "malformed" | "timed-out" | "aborted" | "unavailable", message: string) {
        super(message);
        this.name = "ControlApiBoundedReadError";
        this.reason = reason;
    }
}

export const CONTROL_API_PATHS = {
    playtesting: "/control/playtesting",
    operations: "/control/operations"
} as const;

function createAutoDevelopmentOperationsClient(config: ControlApiConfig, options: FetchControlApiOptions) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const maxResponseBytes = options.maxResponseBytes ?? CONTROL_API_JSON_MAX_BYTES;
    return createClient<AutoDevelopmentOperationPaths>({
        baseUrl: `${config.baseUrl}${CONTROL_API_PATHS.operations}`,
        headers: {
            Authorization: `Bearer ${config.serviceToken}`,
            "X-AutoDev-Actor": LOCAL_CONTROL_API_ACTOR,
            Accept: "application/json"
        },
        fetch: async (request) => {
            const rawResponse = await fetchImpl(request, { cache: "no-store", signal: request.signal });
            if (!rawResponse.ok) {
                // Bound error bodies independently; if unreadable or oversized, preserve HTTP status authoritatively.
                const errorRead = await readBoundedJsonResponse(rawResponse, {
                    maxBytes: CONTROL_API_ERROR_MAX_BYTES,
                    timeoutMs: CONTROL_API_ERROR_BODY_TIMEOUT_MS,
                    signal: request.signal,
                    label: "AutoDev Control API error response"
                });
                const safeBody = errorRead.kind === "ok" ? JSON.stringify(errorRead.data) : "{}";
                return new Response(safeBody, {
                    status: rawResponse.status,
                    statusText: rawResponse.statusText,
                    headers: { "content-type": "application/json" }
                });
            }
            const bounded = await readBoundedResponseText(rawResponse, {
                maxBytes: maxResponseBytes,
                signal: request.signal,
                label: "AutoDev Control API response"
            });
            if (bounded.kind === "invalid-utf8") {
                throw new ControlApiBoundedReadError("malformed", bounded.message);
            }
            if (bounded.kind !== "ok") {
                throw new ControlApiBoundedReadError(bounded.kind, bounded.message);
            }
            const headers = new Headers(rawResponse.headers);
            headers.delete("content-length");
            headers.delete("content-encoding");
            return new Response(bounded.text, {
                status: rawResponse.status,
                statusText: rawResponse.statusText,
                headers
            });
        }
    });
}

type AutoDevelopmentOperationsClient = ReturnType<typeof createAutoDevelopmentOperationsClient>;
type PlaytestingListEpisodesOperation = AutoDevelopmentOperations["getPlaytestingListEpisodes"];
type PlaytestingListHumanStudiesOperation = AutoDevelopmentOperations["getPlaytestingListHumanStudies"];
type PlaytestingListComparisonRecordsOperation = AutoDevelopmentOperations["getPlaytestingListComparisons"];
type PlaytestingListReviewsOperation = AutoDevelopmentOperations["getPlaytestingListReviews"];
type PlaytestingListBatchesOperation = AutoDevelopmentOperations["getPlaytestingListBatches"];
type PlaytestingFindingsOperation = AutoDevelopmentOperations["postPlaytestingFindings"];
type PlaytestingReadEpisodeOperation = AutoDevelopmentOperations["getPlaytestingReadEpisode"];
type PlaytestingActiveRunsOperation = AutoDevelopmentOperations["postPlaytestingActiveRuns"];
type PlaytestingListAnalystReviewRunsOperation = AutoDevelopmentOperations["getPlaytestingListAnalystReviewRuns"];
type PlaytestingDispatchAnalystReviewOperation = AutoDevelopmentOperations["postPlaytestingDispatchAnalystReview"];
export type PlaytestingCapabilitiesOutput = ControlApiPlaytestingCapabilitiesOperationOutput;
type PlaytestingActiveRunsOpenApiOutput = PlaytestingActiveRunsOperation["responses"][200]["content"]["application/json"]["data"];
export type PlaytestingActiveRunsOutput = PlaytestingActiveRunsOpenApiOutput;
export type PlaytestingAnalystRunsOutput = PlaytestingListAnalystReviewRunsOperation["responses"][200]["content"]["application/json"]["data"];
export type PlaytestingAnalysisDispatchInput = PlaytestingDispatchAnalystReviewOperation["requestBody"]["content"]["application/json"];
export type PlaytestingAnalysisDispatchOutput = PlaytestingDispatchAnalystReviewOperation["responses"][200]["content"]["application/json"]["data"];
type PlaytestingCountFindingsByEpisodeOperation = AutoDevelopmentOperations["postPlaytestingCountFindingsByEpisode"];
export type PlaytestingEpisodeFindingCountsInput = PlaytestingCountFindingsByEpisodeOperation["requestBody"]["content"]["application/json"];
type PlaytestingCreateFindingOperation = AutoDevelopmentOperations["postPlaytestingCreateFinding"];
export type PlaytestingCreateFindingInput = PlaytestingCreateFindingOperation["requestBody"]["content"]["application/json"];
export type PlaytestingCreateFindingOutput = PlaytestingCreateFindingOperation["responses"][200]["content"]["application/json"]["data"];
type PlaytestingReadComparisonOperation = AutoDevelopmentOperations["getPlaytestingReadComparison"];
export type PlaytestingReadComparisonQuery = PlaytestingReadComparisonOperation["parameters"]["query"];
export type PlaytestingReadComparisonOutput = PlaytestingReadComparisonOperation["responses"][200]["content"]["application/json"]["data"];
type PlaytestingDraftIssueOperation = AutoDevelopmentOperations["postPlaytestingDraftIssue"];
export type PlaytestingDraftIssueInput = PlaytestingDraftIssueOperation["requestBody"]["content"]["application/json"];
export type PlaytestingDraftIssueOutput = PlaytestingDraftIssueOperation["responses"][200]["content"]["application/json"]["data"];
export type PlaytestingEpisodesQuery = NonNullable<PlaytestingListEpisodesOperation["parameters"]["query"]> & {
    readonly workspaceId: string;
};
export type PlaytestingHumanStudiesQuery = NonNullable<PlaytestingListHumanStudiesOperation["parameters"]["query"]> & {
    readonly workspaceId: string;
};
/**
The page query every benchmark, experiment and comparison list shares.
*/
export type PlaytestingComparisonRecordsQuery = NonNullable<PlaytestingListComparisonRecordsOperation["parameters"]["query"]> & {
    readonly workspaceId: string;
};
export type PlaytestingReviewsQuery = NonNullable<PlaytestingListReviewsOperation["parameters"]["query"]> & {
    readonly workspaceId: string;
};
export type PlaytestingBatchesQuery = NonNullable<PlaytestingListBatchesOperation["parameters"]["query"]> & {
    readonly workspaceId: string;
};
export type PlaytestingFindingsQuery = NonNullable<PlaytestingFindingsOperation["requestBody"]>["content"]["application/json"] & {
    readonly workspaceId: string;
};
export type PlaytestingEpisodeReadQuery = PlaytestingReadEpisodeOperation["parameters"]["query"] & {
    readonly workspaceId: string;
};
type PlaytestingReadWindowOperation = AutoDevelopmentOperations["getPlaytestingReadWindow"];
export type PlaytestingReadWindowQuery = NonNullable<PlaytestingReadWindowOperation["parameters"]["query"]> & {
    readonly workspaceId: string;
};
type PlaytestingRunOperation = AutoDevelopmentOperations["postPlaytestingRun"];
type PlaytestingLookupRequestOperation = AutoDevelopmentOperations["postPlaytestingLookupRequest"];
type PlaytestingWaitOperation = AutoDevelopmentOperations["postPlaytestingWait"];
type PlaytestingCancelOperation = AutoDevelopmentOperations["postPlaytestingCancel"];
export type PlaytestingRunInput = PlaytestingRunOperation["requestBody"]["content"]["application/json"];
export type PlaytestingRunOutput = PlaytestingRunOperation["responses"][200]["content"]["application/json"]["data"];
export type PlaytestingLookupRequestInput = PlaytestingLookupRequestOperation["requestBody"]["content"]["application/json"];
export type PlaytestingLookupRequestOutput = PlaytestingLookupRequestOperation["responses"][200]["content"]["application/json"]["data"];
export type PlaytestingWaitInput = PlaytestingWaitOperation["requestBody"]["content"]["application/json"];
export type PlaytestingWaitOutput = PlaytestingWaitOperation["responses"][200]["content"]["application/json"]["data"];
export type PlaytestingCancelInput = PlaytestingCancelOperation["requestBody"]["content"]["application/json"];
export type PlaytestingCancelOutput = PlaytestingCancelOperation["responses"][200]["content"]["application/json"]["data"];
type BeginChatgptConversationVerificationOperation = AutoDevelopmentOperations["postBeginChatgptConversationVerification"];
type AgentEnablementUpdateOperation = AutoDevelopmentOperations["patchUpdateAgentEnablement"];
export type AgentEnablementUpdateInput = AgentEnablementUpdateOperation["requestBody"]["content"]["application/json"];
type ModelEnablementUpdateOperation = AutoDevelopmentOperations["patchUpdateModelEnablement"];
export type ModelEnablementUpdateInput = ModelEnablementUpdateOperation["requestBody"]["content"]["application/json"];
type ProviderRoutingUpdateOperation = AutoDevelopmentOperations["patchUpdateProviderRouting"];
export type ProviderRoutingUpdateInput = ProviderRoutingUpdateOperation["requestBody"]["content"]["application/json"];
type ProviderRefreshOperation = AutoDevelopmentOperations["postRefreshProvider"];
export type ProviderRefreshInput = ProviderRefreshOperation["requestBody"]["content"]["application/json"];
type ProviderLimitsUpdateOperation = AutoDevelopmentOperations["patchUpdateProviderLimits"];
export type ProviderLimitsUpdateInput = ProviderLimitsUpdateOperation["requestBody"]["content"]["application/json"];
type ProviderHostUpdateOperation = AutoDevelopmentOperations["patchUpdateProviderHost"];
export type ProviderHostUpdateInput = ProviderHostUpdateOperation["requestBody"]["content"]["application/json"];
type WorkspacePlaytestingGrantApproveInput =
    AutoDevelopmentOperations["postApproveWorkspacePlaytestingGrant"]["requestBody"]["content"]["application/json"];
export type WorkspacePlaytestingGrantApproveSubmission = Omit<WorkspacePlaytestingGrantApproveInput, "workspaceId">;
type WorkspacePlaytestingGrantRevokeInput =
    AutoDevelopmentOperations["postRevokeWorkspacePlaytestingGrant"]["requestBody"]["content"]["application/json"];
export type WorkspacePlaytestingGrantRevokeSubmission = Omit<WorkspacePlaytestingGrantRevokeInput, "workspaceId">;

type AutoDevelopmentOperationRequestBody<Operation extends keyof AutoDevelopmentOperations> = AutoDevelopmentOperations[Operation] extends {
    readonly requestBody: { readonly content: { readonly "application/json": infer Body } };
}
    ? Body
    : never;

type ChatgptGoalRecordMutationBody<Operation extends keyof AutoDevelopmentOperations> = AutoDevelopmentOperationRequestBody<Operation>;
export type ChatgptGoalOperationMutation =
    | { readonly action: "pause"; readonly body: ChatgptGoalRecordMutationBody<"postPauseChatgptGoal"> }
    | { readonly action: "resume"; readonly body: ChatgptGoalRecordMutationBody<"postResumeChatgptGoal"> }
    | { readonly action: "cancel"; readonly body: ChatgptGoalRecordMutationBody<"postCancelChatgptGoal"> }
    | { readonly action: "clear"; readonly body: ChatgptGoalRecordMutationBody<"postArchiveChatgptGoal"> }
    | { readonly action: "reconcile_ambiguous"; readonly body: ChatgptGoalRecordMutationBody<"postReconcileChatgptGoal"> };
export type BeginChatgptConversationVerificationResult =
    BeginChatgptConversationVerificationOperation["responses"][200]["content"]["application/json"]["data"];

type IncurOperationResponse<T = unknown> = {
    readonly response: Response;
    readonly data?: { readonly ok: true; readonly data: T } | undefined;
    readonly error?: unknown;
};
type IncurOperationRequest<T = unknown> = (client: AutoDevelopmentOperationsClient, signal: AbortSignal) => Promise<IncurOperationResponse<T>>;

function fetchIncurOperation<T = unknown>(
    request: IncurOperationRequest<T>,
    config: ControlApiConfig,
    options: FetchControlApiOptions
): Promise<ControlApiResult<T>> {
    const client = createAutoDevelopmentOperationsClient(config, options);
    return executeControlApiRequest<T>(
        async (signal) => {
            try {
                const result = await request(client, signal);
                if (!result.response.ok) return controlApiFailureFromBody(result.response.status, result.error);
                const envelope = result.data;
                if (envelope === undefined || envelope.ok !== true || !("data" in envelope)) {
                    return {
                        kind: INVALID_RESPONSE_KIND,
                        code: "autodev_control_api_invalid_operation_envelope",
                        message: "AutoDev Control API returned an incompatible Incur operation response."
                    };
                }
                return { kind: "ok", data: envelope.data };
            } catch (error) {
                if (error instanceof ControlApiBoundedReadError) {
                    if (error.reason === "oversized") {
                        return {
                            kind: INVALID_RESPONSE_KIND,
                            code: "autodev_control_api_response_too_large",
                            message: error.message
                        };
                    }
                    if (error.reason === "malformed") {
                        return { kind: "unreachable", message: "AutoDev Control API returned a non-JSON body." };
                    }
                    if (error.reason === "aborted") {
                        const isDeadlineAbort = !options.signal?.aborted;
                        return transportFailure(error, isDeadlineAbort, options.timeoutMs ?? CONTROL_API_TIMEOUT_MS);
                    }
                    if (error.reason === "timed-out") {
                        return transportFailure(error, true, options.timeoutMs ?? CONTROL_API_TIMEOUT_MS);
                    }
                    return { kind: "unreachable", message: error.message };
                }
                if (error instanceof SyntaxError) {
                    return { kind: "unreachable", message: "AutoDev Control API returned a non-JSON body." };
                }
                throw error;
            }
        },
        options,
        options.maxRetries ?? 2
    );
}

export async function fetchPlaytestingEpisodes(
    request: PlaytestingEpisodesQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<"episodes">>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(request.workspaceId)) {
        return invalidResponse("Playtesting episodes", CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID);
    }

    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/playtesting/listEpisodes", { params: { query: request }, signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;

    const parsed = controlApiPlaytestingPageResponseSchema("episodes").safeParse(result.data);
    if (parsed.success && parsed.data.workspaceId === request.workspaceId) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse("Playtesting episodes", CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
}

async function fetchPlaytestingPageOperation<R extends ControlApiPlaytestingResource>(
    resource: R,
    workspaceId: string,
    operation: IncurOperationRequest<unknown>,
    config: ControlApiConfig,
    options: FetchControlApiOptions
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<R>>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return invalidResponse("Playtesting " + resource, CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID);
    }

    const result = await fetchIncurOperation<unknown>(operation, config, options);
    if (result.kind !== "ok") return result;

    const parsed = controlApiPlaytestingPageResponseSchema(resource).safeParse(result.data);
    if (parsed.success && parsed.data.workspaceId === workspaceId) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse("Playtesting " + resource, CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
}

export function fetchPlaytestingBatches(
    request: PlaytestingBatchesQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<"batches">>> {
    return fetchPlaytestingPageOperation(
        "batches",
        request.workspaceId,
        (client, signal) => client.GET("/playtesting/listBatches", { params: { query: request }, signal }),
        config,
        options
    );
}

/**
One page of a workspace's benchmarks, experiments or comparisons.
*/
export function fetchPlaytestingComparisonRecords<R extends "benchmarks" | "experiments" | "comparisons">(
    resource: R,
    request: PlaytestingComparisonRecordsQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<R>>> {
    return fetchPlaytestingPageOperation(
        resource,
        request.workspaceId,
        (client, signal) => {
            const parameters = { params: { query: request }, signal };
            if (resource === "benchmarks") return client.GET("/playtesting/listBenchmarks", parameters);
            if (resource === "experiments") return client.GET("/playtesting/listExperiments", parameters);
            return client.GET("/playtesting/listComparisons", parameters);
        },
        config,
        options
    );
}

/**
One build comparison at its latest revision, read by id.
*/
export async function fetchPlaytestingComparison(
    request: PlaytestingReadComparisonQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingReadComparisonOutput>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(request.workspaceId)) {
        return invalidResponse("Playtesting comparison", "playtest.readComparison");
    }
    const result = await fetchIncurOperation<PlaytestingReadComparisonOutput>(
        (client, signal) => client.GET("/playtesting/readComparison", { params: { query: request }, signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    if (result.data.workspaceId !== request.workspaceId || result.data.comparisonId !== request.comparisonId) {
        return invalidResponse("Playtesting comparison", "playtest.readComparison", "autodev_control_playtesting_invalid_response");
    }
    return result;
}

export function fetchPlaytestingHumanStudies(
    request: PlaytestingHumanStudiesQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<"human-studies">>> {
    return fetchPlaytestingPageOperation(
        "human-studies",
        request.workspaceId,
        (client, signal) => client.GET("/playtesting/listHumanStudies", { params: { query: request }, signal }),
        config,
        options
    );
}

export async function fetchPlaytestingReviews(
    request: PlaytestingReviewsQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingReviewsResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(request.workspaceId)) {
        return invalidResponse("Playtesting reviews", CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID);
    }

    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET("/playtesting/listReviews", { params: { query: request }, signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;

    const parsed = controlApiPlaytestingReviewsResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.workspaceId === request.workspaceId) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse("Playtesting reviews", CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
}

export function fetchPlaytestingFindings(
    request: PlaytestingFindingsQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<"findings">>> {
    return fetchPlaytestingPageOperation(
        "findings",
        request.workspaceId,
        (client, signal) => client.POST("/playtesting/findings", { body: request, signal }),
        config,
        options
    );
}

/**
How many verified findings cite each of the named sessions.

The answer must name exactly the sessions asked about, in the order they were
asked: a count for some other session, or one missing, would put a number on a
row it does not describe.
*/
export async function fetchPlaytestingEpisodeFindingCounts(
    request: PlaytestingEpisodeFindingCountsInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingEpisodeFindingCountsResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(request.workspaceId)) {
        return invalidResponse("Playtesting finding counts", CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID);
    }
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.POST("/playtesting/countFindingsByEpisode", { body: request, signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPlaytestingEpisodeFindingCountsResponseSchema.safeParse(result.data);
    if (
        parsed.success &&
        parsed.data.workspaceId === request.workspaceId &&
        parsed.data.counts.length === request.episodeIds.length &&
        parsed.data.counts.every((entry, index) => entry.episodeId === request.episodeIds[index])
    ) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse(
        "Playtesting finding counts",
        CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
        "autodev_control_playtesting_invalid_response"
    );
}

export function fetchPlaytestingWindow(
    request: PlaytestingReadWindowQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingReadWindowOutput>> {
    return fetchIncurOperation<PlaytestingReadWindowOutput>(
        (client, signal) => client.GET("/playtesting/readWindow", { params: { query: request }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
}

export async function fetchPlaytestingEpisodeDetail(
    request: PlaytestingEpisodeReadQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingEpisodeDetailResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(request.workspaceId)) {
        return invalidResponse("Playtesting episode", CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID);
    }

    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET("/playtesting/readEpisode", { params: { query: request }, signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;

    const parsed = controlApiPlaytestingEpisodeDetailResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.workspaceId === request.workspaceId && parsed.data.record.episodeId === request.episodeId) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse("Playtesting episode", CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
}

export function fetchPlaytestingDataReadinessOperation(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions & { readonly retry?: boolean } = {}
): Promise<ControlApiResult<unknown>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return Promise.resolve(invalidResponse("Playtesting readiness", CONTROL_API_PLAYTESTING_READINESS_SCHEMA));
    }

    return fetchIncurOperation<unknown>(
        (client, signal) =>
            options.retry
                ? client.POST("/playtesting/initializeData", { body: { workspaceId }, signal })
                : client.GET("/playtesting/readDataReadiness", { params: { query: { workspaceId } }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
}

export function fetchPlaytestingHumanValidationSummaryOperation(
    request: AutoDevelopmentOperations["postPlaytestingHumanValidationSummary"]["requestBody"]["content"]["application/json"],
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<unknown>> {
    return fetchIncurOperation<unknown>((client, signal) => client.POST("/playtesting/humanValidationSummary", { body: request, signal }), config, {
        ...options,
        timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS
    });
}

export async function fetchPlaytestingCapabilities(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingCapabilitiesOutput>> {
    type PlaytestingCapabilitiesOperation = AutoDevelopmentOperations["postPlaytestingCapabilities"];
    type PlaytestingCapabilitiesOpenApiOutput = PlaytestingCapabilitiesOperation["responses"][200]["content"]["application/json"]["data"];
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return invalidResponse("Playtesting capabilities", CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID);
    }

    const result = await fetchIncurOperation<PlaytestingCapabilitiesOpenApiOutput>(
        (client, signal) => client.POST("/playtesting/capabilities", { body: { workspaceId }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;

    const parsed = controlApiPlaytestingCapabilitiesOperationOutputSchema.safeParse(result.data);
    if (parsed.success && parsed.data.workspaceId === workspaceId) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse(
        "Playtesting capabilities",
        CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
        "autodev_control_playtesting_invalid_response"
    );
}

export async function fetchPlaytestingActiveRuns(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingActiveRunsOutput>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return invalidResponse("Playtesting active runs", CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID);
    }

    const result = await fetchIncurOperation<PlaytestingActiveRunsOpenApiOutput>(
        (client, signal) => client.POST("/playtesting/activeRuns", { body: { workspaceId }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;

    const parsed = controlApiPlaytestingActiveRunsOperationOutputSchema.safeParse(result.data);
    if (parsed.success) return { kind: "ok", data: result.data };
    return invalidResponse("Playtesting active runs", CONTROL_API_PLAYTESTING_RUNS_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
}

export async function fetchPlaytestingAnalystRuns(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingAnalystRunsOutput>> {
    type ResponseBody = PlaytestingListAnalystReviewRunsOperation["responses"][200]["content"]["application/json"]["data"];
    const result = await fetchIncurOperation<ResponseBody>(
        (client, signal) => client.GET("/playtesting/listAnalystReviewRuns", { params: { query: { workspaceId } }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPlaytestingAnalysesResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.workspaceId === workspaceId) return { kind: "ok", data: result.data };
    return invalidResponse("Playtesting analyst status", CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
}

export async function dispatchPlaytestingAnalysis(
    request: PlaytestingAnalysisDispatchInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingAnalysisDispatchOutput>> {
    type ResponseBody = PlaytestingDispatchAnalystReviewOperation["responses"][200]["content"]["application/json"]["data"];
    const result = await fetchIncurOperation<ResponseBody>(
        (client, signal) => client.POST("/playtesting/dispatchAnalystReview", { body: request, signal }),
        config,
        { ...options, maxRetries: 0, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPlaytestingAnalysisDispatchResponseSchema.safeParse(result.data);
    if (!parsed.success) {
        return invalidResponse("Playtesting analysis", CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
    }
    const selected = new Set(request.episodeIds);
    const accounted = [...parsed.data.packets, ...parsed.data.receipts];
    if (
        parsed.data.workspaceId !== request.workspaceId ||
        parsed.data.requested !== request.episodeIds.length ||
        accounted.some((entry) => !selected.has(entry.episodeId)) ||
        (parsed.data.analysis !== null && parsed.data.analysis.requestedEpisodeIds.some((episodeId) => !selected.has(episodeId)))
    ) {
        return invalidResponse("Playtesting analysis", CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID, "autodev_control_playtesting_invalid_response");
    }
    return { kind: "ok", data: result.data };
}

/**
Ask Runtime for the finding a reproduction episode supports. Runtime derives
the identity, title and severity from the episode's own record; the Console
names only the episode.
*/
export async function createPlaytestingFinding(
    request: PlaytestingCreateFindingInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingCreateFindingOutput>> {
    const result = await fetchIncurOperation<PlaytestingCreateFindingOutput>(
        (client, signal) => client.POST("/playtesting/createFinding", { body: request, signal }),
        config,
        { ...options, maxRetries: 0, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;
    if (
        result.data.identity.workspaceId !== request.workspaceId ||
        result.data.evidenceRefs.every((reference) => reference.id !== request.episodeId)
    ) {
        return invalidResponse("Playtesting finding", "playtest.createFinding", "autodev_control_playtesting_invalid_response");
    }
    return result;
}

/**
Ask Runtime for a finding's issue draft. Runtime refuses it unless the
workspace's Playtesting grant reports issues for review; the draft is text for
the operator to review and file, and nothing is filed or stored.
*/
export async function draftPlaytestingIssue(
    request: PlaytestingDraftIssueInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingDraftIssueOutput>> {
    const result = await fetchIncurOperation<PlaytestingDraftIssueOutput>(
        (client, signal) => client.POST("/playtesting/draftIssue", { body: request, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;
    if (result.data.workspaceId !== request.workspaceId || result.data.findingId !== request.findingId) {
        return invalidResponse("Playtesting issue draft", "playtest.draftIssue", "autodev_control_playtesting_invalid_response");
    }
    return result;
}

export function startPlaytestingRun(
    request: PlaytestingRunInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingRunOutput>> {
    return fetchIncurOperation<PlaytestingRunOutput>((client, signal) => client.POST("/playtesting/run", { body: request, signal }), config, {
        ...options,
        maxRetries: 0,
        timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS
    });
}

export function lookupPlaytestingRequest(
    request: PlaytestingLookupRequestInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingLookupRequestOutput>> {
    return fetchIncurOperation<PlaytestingLookupRequestOutput>(
        (client, signal) => client.POST("/playtesting/lookupRequest", { body: request, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
}

export function waitForPlaytestingRun(
    request: PlaytestingWaitInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingWaitOutput>> {
    return fetchIncurOperation<PlaytestingWaitOutput>((client, signal) => client.POST("/playtesting/wait", { body: request, signal }), config, {
        ...options,
        timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS
    });
}

export function cancelPlaytestingRun(
    request: PlaytestingCancelInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingCancelOutput>> {
    return fetchIncurOperation<PlaytestingCancelOutput>((client, signal) => client.POST("/playtesting/cancel", { body: request, signal }), config, {
        ...options,
        maxRetries: 0,
        timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS
    });
}

export function controlApiFailureCode(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): string {
    if (result.kind !== "unreachable") return result.code;
    // A read abandoned at the Console's own deadline is not the service being
    // unreachable -- the service is holding the connection open and not
    // answering. Reporting it under `autodev_unreachable` tells an operator their
    // Control API is down when it is merely slow, and every dashboard that reads
    // this code would file the two together.
    return result.timedOut === true ? "autodev_control_api_timeout" : "autodev_unreachable";
}

export async function fetchAgents(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiAgentsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_AGENTS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    // An unreadable agents payload would render an empty Configure surface, which
    // reads as "no agents are configured" rather than "we could not read the list".
    const parsed = controlApiAgentsResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_agents_response",
        message: "AutoDev Control API returned an incompatible Agents response; the Console requires the v2 agents contract."
    };
}

export async function fetchAgentDetail(
    role: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiAgentDetailResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_AGENT_DETAIL_OPERATION_NAME}`, {
                params: { query: { role } },
                signal
            }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiAgentDetailResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.role === role.toLowerCase()) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_agent_detail_response",
        message: "AutoDev Control API returned an incompatible Agent detail response; the Console requires the v3 agent detail contract."
    };
}

/**
Server-only typed mutation for Runtime-owned Agent role enablement.
*/
export async function updateAgentEnablement(
    request: AgentEnablementUpdateInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiAgentEnablementPatchResponse>> {
    type AgentEnablementUpdateResponse = AgentEnablementUpdateOperation["responses"][200]["content"]["application/json"]["data"];
    const canonicalRole = request.role.trim().toLowerCase();
    const body: AgentEnablementUpdateInput = { ...request, role: canonicalRole };
    const result = await fetchIncurOperation<AgentEnablementUpdateResponse>(
        (client, signal) => client.PATCH(`/${CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME}`, { body, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiAgentEnablementPatchResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.role === canonicalRole) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_agent_enablement_response",
        message: "AutoDev Control API returned an incompatible Agent enablement response; the Console requires the v1 Agent enablement contract."
    };
}

export async function fetchProviders(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProvidersResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.GET("/get-providers", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiProvidersResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_providers_response",
        message: "AutoDev Control API returned an incompatible Providers response; the Console requires the v5 provider contract."
    };
}

/**
Server-only typed reset of Runtime-owned provider overrides. The Console
sends no routing configuration or credential data; Runtime clears only its
operator overlay and reads the static routing source as the default.

Every provider mutation in this group answers with a Core-owned schema, so the
type a caller receives is that schema's own type: the generated operation
types describe the wire, and Core is what publishes it.
*/
export async function resetProviderSettings(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProvidersResetResponse>> {
    type ProviderSettingsResetOperation = AutoDevelopmentOperations["postResetProviderSettings"];
    const body: ProviderSettingsResetOperation["requestBody"]["content"]["application/json"] = { confirm: true };
    const result = await fetchIncurOperation<unknown>((client, signal) => client.POST("/reset-provider-settings", { body, signal }), config, {
        ...options,
        maxRetries: 0
    });
    if (result.kind !== "ok") return result;
    const parsed = controlApiProvidersResetResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("provider settings reset", "autodev-control-providers-reset-v1", "autodev_control_api_invalid_providers_reset_response");
}

/**
Send both limit axes with every update; `null` explicitly means Unlimited.
*/
export async function updateProviderLimits(
    request: ProviderLimitsUpdateInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProviderLimitsPatchResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.PATCH("/update-provider-limits", { body: request, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiProviderLimitsPatchResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("provider limits update", "autodev-control-provider-limits-v1", "autodev_control_api_invalid_provider_limits_response");
}

/**
Choose an agent CLI host, or return the provider to its protocol default.
*/
export async function updateProviderHost(
    request: ProviderHostUpdateInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProviderHostPatchResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.PATCH("/update-provider-host", { body: request, signal }), config, {
        ...options,
        maxRetries: 0
    });
    if (result.kind !== "ok") return result;
    const parsed = controlApiProviderHostPatchResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("provider host update", "autodev-control-provider-host-v1", "autodev_control_api_invalid_provider_host_response");
}

/**
Deadline for an operator-requested provider refresh, which runs both the
provider's live probe and its model listing (`agy models` can take up to 30s).
*/
const PROVIDER_REFRESH_CONTROL_API_TIMEOUT_MS = 35_000;

/**
Refresh one provider's live check and model listing through the canonical
operation. The request carries no provider settings.
*/
export async function refreshProvider(
    request: ProviderRefreshInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProviderCheckResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.POST("/refresh-provider", { body: request, signal }), config, {
        ...options,
        maxRetries: 0,
        timeoutMs: options.timeoutMs ?? PROVIDER_REFRESH_CONTROL_API_TIMEOUT_MS
    });
    if (result.kind !== "ok") return result;
    const parsed = controlApiProviderCheckResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("provider refresh", "autodev-control-provider-check-v1", "autodev_control_api_invalid_provider_check_response");
}

export async function fetchModels(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiModelsResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.GET("/get-model-catalog", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiModelsResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_models_response",
        message: "AutoDev Control API returned an incompatible Models response; the Console requires the v2 model contract."
    };
}

/**
Reads the versions of the CLIs the Runtime found on this machine.

The versions are their own response rather than a field on the provider
record, so a Runtime that does not publish them still answers the providers
contract, and the page reports the version as not observed instead of
failing over a missing release number.
*/
export async function fetchProviderVersions(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProviderVersionsResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.GET("/get-provider-versions", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiProviderVersionsResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_provider_versions_response",
        message: "AutoDev Control API returned an incompatible provider-versions response; the Console requires the v1 observed/unavailable contract."
    };
}

/**
Reads Runtime-owned provider availability without inventing a catalog.
*/
export async function fetchProviderModelDiscovery(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProviderModelsResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.GET("/get-provider-models", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiProviderModelsResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_provider_model_discovery_response",
        message:
            "AutoDev Control API returned an incompatible provider-model discovery response; the Console requires the v2 observed, declared, stale, or unavailable contract."
    };
}

/**
Server-only typed PATCH through the canonical model enablement operation,
invoked by the Console route handler with the server credential.
*/
export async function updateModelEnablement(
    request: ModelEnablementUpdateInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiModelPatchResponse>> {
    const provider = request.provider.toLowerCase();
    const body: ModelEnablementUpdateInput = { ...request, provider };
    type ModelEnablementUpdateResponse = ModelEnablementUpdateOperation["responses"][200]["content"]["application/json"]["data"];
    const result = await fetchIncurOperation<ModelEnablementUpdateResponse>(
        (client, signal) => client.PATCH(`/${CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME}`, { body, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiModelPatchResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.provider === provider && parsed.data.model === request.model && parsed.data.enabled === request.enabled) {
        return { kind: "ok", data: parsed.data };
    }
    return invalidResponse("model enablement", CONTROL_API_MODEL_PATCH_SCHEMA_ID, "autodev_control_api_invalid_model_enablement_response");
}

function invalidResponse(what: string, schema: string, code = "autodev_control_api_invalid_catalog_response"): ControlApiResult<never> {
    return {
        kind: INVALID_RESPONSE_KIND,
        code,
        message: `AutoDev Control API returned an incompatible ${what} response; the Console requires the ${schema} contract.`
    };
}

/**
Narrows the remaining catalog collections.

These all share one failure mode: an unreadable response reached the view as
an empty collection, and an empty collection is a claim — "no MCP servers are
configured", "no tools are exposed" — that a shape the Console cannot read
does not support. Each predicate checks the envelope the view actually
renders rather than restating every nested Core type.
*/
/**
Narrows one target override. Overrides are a list of records, not a string
list: each entry names a target and carries its own enablement. Checking them
with `isStringList` rejects every well-formed catalog, which is how this
route spent a while failing closed against correct data.
*/
export async function fetchMcps(config: ControlApiConfig, options: FetchControlApiOptions = {}): Promise<ControlApiResult<ControlApiMcpsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiMcpsResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("Mcps", CONTROL_API_MCPS_SCHEMA_ID);
}

/**
Reads tools/list metadata through Runtime's installed role-scoped MCP gateway.
The inventory is discovered on demand and remains separate from tool grants
and call telemetry.
*/
export async function fetchMcpToolInventory(
    server: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiMcpToolInventoryResponse>> {
    type McpToolInventoryOperation = AutoDevelopmentOperations["getGetMcpToolInventory"];
    type McpToolInventoryOperationResponse = McpToolInventoryOperation["responses"][200]["content"]["application/json"]["data"];
    const result = await fetchIncurOperation<McpToolInventoryOperationResponse>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME}`, {
                params: { query: { server } },
                signal
            }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiMcpToolInventoryResponseSchema.safeParse(result.data);
    return parsed.success && parsed.data.server === server
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("McpToolInventory", CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID);
}

/**
Reads the Runtime's observation of the MCP servers it has seen.

This is a second read, not a wider one: the catalog stays the configuration
read, and the observation arrives on its own path so that a page can compose
the two without the contract claiming that a declared server was reached.
*/
export async function fetchMcpRuntime(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiMcpRuntimeResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_MCP_RUNTIME_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiMcpRuntimeResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("McpRuntime", CONTROL_API_MCP_RUNTIME_SCHEMA_ID);
}

/**
Reads the MCP configuration the Runtime applied, against the canonical
declaration.

The third MCP read, and the third question: the catalog says what is
declared, the runtime read says what the Runtime has reached, and this one
says what the Runtime actually applied. The page composes them; the
contract keeps them apart.
*/
export async function fetchMcpApplied(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiMcpAppliedResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_MCP_APPLIED_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiMcpAppliedResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("McpApplied", CONTROL_API_MCP_APPLIED_SCHEMA_ID);
}

export async function fetchTools(config: ControlApiConfig, options: FetchControlApiOptions = {}): Promise<ControlApiResult<ControlApiToolsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_TOOLS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiToolsResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("Tools", CONTROL_API_TOOLS_SCHEMA_ID);
}

/**
Server-only typed mutation through the canonical Runtime concurrency operation.
*/
export async function updateRuntimeConcurrency(
    request: ControlApiConcurrencyUpdateOptions,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiConcurrencyUpdateResponse>> {
    type RuntimeConcurrencyUpdateOperation = AutoDevelopmentOperations["patchUpdateRuntimeConcurrency"];
    const body: NonNullable<RuntimeConcurrencyUpdateOperation["requestBody"]>["content"]["application/json"] = request;
    const result = await fetchIncurOperation<RuntimeConcurrencyUpdateOperation["responses"][200]["content"]["application/json"]["data"]>(
        (client, signal) => client.PATCH("/update-runtime-concurrency", { body, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiConcurrencyUpdateResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("Runtime concurrency update", CONTROL_API_CONCURRENCY_SCHEMA_ID, "autodev_control_api_invalid_concurrency_response");
}

export async function fetchSkills(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiSkillsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_SKILLS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiSkillsResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : {
              kind: INVALID_RESPONSE_KIND,
              code: "autodev_control_api_invalid_skills_response",
              message: "AutoDev Control API returned an incompatible Skills response; the Console requires the v2 canonical catalog contract."
          };
}

/**
Server-only read of one existing canonical RuleSync skill source.
*/
export async function fetchSkillContent(
    name: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiSkillContentResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_SKILL_CONTENT_OPERATION_NAME}`, {
                params: { query: { name } },
                signal
            }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiSkillContentResponseSchema.safeParse(result.data);
    if (parsed.success && parsed.data.name === name && parsed.data.path === `.rulesync/skills/${name}/SKILL.md`) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_skill_content_response",
        message:
            "AutoDev Control API returned an incompatible canonical skill source; the Console requires the v2 reconciliation contract and cannot safely display it."
    };
}

/**
Validates the desired set against the request and preserves missing actual
role evidence as `null`. A response is converged only when the Runtime's
observed set and generations confirm the requested assignment.
*/
export async function fetchHooks(config: ControlApiConfig, options: FetchControlApiOptions = {}): Promise<ControlApiResult<ControlApiHooksResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_HOOKS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiHooksResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("Hooks", "autodev-control-hooks-v2");
}

/**
The hook projection the Runtime published.

It is read on its own path rather than folded into the declaration, because
the two answer different questions: the declaration says what is configured
and the applied read says what the Runtime installed.
*/
export async function fetchHooksApplied(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiHooksAppliedResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_HOOKS_APPLIED_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiHooksAppliedResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("Hooks", "autodev-control-hooks-applied-v1");
}

export async function fetchPermissions(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPermissionsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_PERMISSIONS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPermissionsResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_permissions_response",
        message:
            "AutoDev Control API returned an incompatible Permissions response; the Console requires the read-only effective capability-matrix contract."
    };
}

export async function fetchPrompts(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPromptsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_PROMPTS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPromptsResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : {
              kind: INVALID_RESPONSE_KIND,
              code: "autodev_control_api_invalid_prompts_response",
              message: "AutoDev Control API returned an incompatible Prompts response; the Console requires the v2 source-validity contract."
          };
}

export async function fetchPromptDetail(
    name: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPromptDetailResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_PROMPT_DETAIL_OPERATION_NAME}`, {
                params: { query: { name } },
                signal
            }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPromptDetailResponseSchema.safeParse(result.data);
    return parsed.success && parsed.data.name === name
        ? { kind: "ok", data: parsed.data }
        : {
              kind: INVALID_RESPONSE_KIND,
              code: "autodev_control_api_invalid_prompt_detail_response",
              message: "AutoDev Control API returned an incompatible Prompt detail response; the Console requires the v4 reconciliation contract."
          };
}

/**
Reads one page of a prompt's committed history.

The canonical operation chooses the default page size; the Console sends only
the requested offset and reads the effective size back from the response.
*/
export async function fetchPromptVersions(
    name: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {},
    offset = 0
): Promise<ControlApiResult<ControlApiPromptVersionsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME}`, {
                params: { query: { name, offset } },
                signal
            }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPromptVersionsResponseSchema.safeParse(result.data);
    return parsed.success && parsed.data.name === name
        ? { kind: "ok", data: parsed.data }
        : {
              kind: INVALID_RESPONSE_KIND,
              code: "autodev_control_api_invalid_prompt_versions_response",
              message: "AutoDev Control API returned an incompatible Prompt version-history response."
          };
}

export async function fetchPromptVersion(
    name: string,
    versionHash: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPromptVersionResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_PROMPT_VERSION_OPERATION_NAME}`, {
                params: { query: { name, versionHash } },
                signal
            }),
        config,
        {
            ...options,
            timeoutMs: options.timeoutMs ?? PROMPT_VERSION_TIMEOUT_MS
        }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiPromptVersionResponseSchema.safeParse(result.data);
    return parsed.success && parsed.data.name === name && parsed.data.versionHash === versionHash
        ? { kind: "ok", data: parsed.data }
        : {
              kind: INVALID_RESPONSE_KIND,
              code: "autodev_control_api_invalid_prompt_version_response",
              message: "AutoDev Control API returned an incompatible Prompt version response."
          };
}

/**
Server-only typed PATCH writing one MCP server's launch configuration to
the canonical declaration.

The write is a compare-and-swap on the declaration's revision, so the
Console sends the revision it read and the Runtime refuses a write decided
on an older declaration.
*/
export async function patchMcpServer(
    name: string,
    payload: ControlApiMcpServerPatchRequest,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiMcpServerPatchResponse>> {
    const launch = payload.launch;
    const body = {
        name,
        expectedRevision: payload.expectedRevision,
        launch: {
            ...(launch.command !== undefined && { command: launch.command }),
            ...(launch.args !== undefined && { args: launch.args === null ? null : [...launch.args] }),
            ...(launch.cwd !== undefined && { cwd: launch.cwd }),
            ...(launch.url !== undefined && { url: launch.url }),
            ...(launch.bearerTokenEnvVar !== undefined && { bearerTokenEnvVar: launch.bearerTokenEnvVar }),
            ...(launch.httpHeaders !== undefined && { httpHeaders: launch.httpHeaders === null ? null : { ...launch.httpHeaders } })
        }
    };
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.PATCH(`/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, { body, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiMcpServerPatchResponseSchema.safeParse(result.data);
    return parsed.success && parsed.data.name === name
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("MCP server mutation", CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID);
}

/**
The workspace catalogue the Control API answers with.

It is the Core contract rather than the generated operation's own shape.
The Console validates every answer against the Core schema before it
hands it on, so the type a caller sees has to be the schema's own type:
the generated operation types describe the wire, and Core is what
publishes it. A caller that reached for the generated shape instead
would read the catalogue against a contract the Runtime had never
declared.
*/
export type WorkspaceCatalogResponse = ControlApiWorkspacesResponse;

type UpdateWorkspaceCatalogEntryOperation = AutoDevelopmentOperations["patchUpdateWorkspaceCatalogEntry"];
export type UpdateWorkspaceCatalogEntryInput = UpdateWorkspaceCatalogEntryOperation["requestBody"]["content"]["application/json"];
export type UpdateWorkspaceCatalogEntryResponse = UpdateWorkspaceCatalogEntryOperation["responses"][200]["content"]["application/json"]["data"];

function expectedProviderRoutingContract(request: ProviderRoutingUpdateInput) {
    if (request.agentRole !== undefined) {
        return {
            schema: controlApiProviderAgentModelPatchResponseSchema,
            what: "provider agent-model mutation",
            contract: "autodev-control-provider-agent-model-v1",
            code: "autodev_control_api_invalid_provider_agent_model_response"
        };
    }
    if (request.scope !== undefined) {
        return {
            schema: controlApiProviderRolePatchResponseSchema,
            what: "provider role mutation",
            contract: "autodev-control-provider-role-v3",
            code: "autodev_control_api_invalid_provider_role_response"
        };
    }
    return {
        schema: controlApiProviderEnabledPatchResponseSchema,
        what: "provider enablement mutation",
        contract: "autodev-control-provider-enabled-v1",
        code: "autodev_control_api_invalid_provider_enabled_response"
    };
}

/**
Update provider routing through the canonical Incur operation.
*/
export async function updateProviderRouting(
    request: ProviderRoutingUpdateInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiProviderRoutingUpdateResponse>> {
    type ProviderRoutingUpdateResponse = ProviderRoutingUpdateOperation["responses"][200]["content"]["application/json"]["data"];
    const result = await fetchIncurOperation<ProviderRoutingUpdateResponse>(
        (client, signal) => client.PATCH("/update-provider-routing", { body: request, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const expected = expectedProviderRoutingContract(request);
    const parsed = expected.schema.safeParse(result.data);
    if (parsed.success) return { kind: "ok", data: parsed.data };
    return invalidResponse(expected.what, expected.contract, expected.code);
}

/**
Read the Runtime's canonical workspace catalog.
*/
export async function fetchWorkspaces(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<WorkspaceCatalogResponse>> {
    const result = await fetchIncurOperation<unknown>((client, signal) => client.GET("/list-workspace-catalog", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiWorkspacesResponseSchema.safeParse(result.data);
    if (!parsed.success) return invalidResponse("Workspaces", CONTROL_API_WORKSPACES_SCHEMA_ID);
    return { kind: "ok", data: parsed.data };
}

/**
Update one workspace entry through the canonical Incur operation.
*/
export function updateWorkspaceCatalogEntry(
    request: UpdateWorkspaceCatalogEntryInput,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<UpdateWorkspaceCatalogEntryResponse>> {
    return fetchIncurOperation<UpdateWorkspaceCatalogEntryResponse>(
        (client, signal) => client.PATCH("/update-workspace-catalog-entry", { body: request, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
}

const WORKSPACE_CODE_GRAPH_STATUS_TIMEOUT_MS = 12_000;

/**
Every Playtesting grant operation answers with the workspace's own grant; a
response that is malformed or about another workspace is refused.
*/
async function requestWorkspacePlaytestingGrant(
    workspaceId: string,
    call: IncurOperationRequest<unknown>,
    config: ControlApiConfig,
    options: FetchControlApiOptions
): Promise<ControlApiResult<ControlApiWorkspacePlaytestingGrantResponse>> {
    const result = await fetchIncurOperation<unknown>(call, config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiWorkspacePlaytestingGrantResponseSchema.safeParse(result.data);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
        return invalidResponse("Workspace Playtesting grant", CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID);
    }
    return { kind: "ok", data: parsed.data };
}

/**
One workspace's Playtesting grant. The Workspaces page fans this read out
across workspaces, so it keeps the extended Playtesting read budget.
*/
export function fetchWorkspacePlaytestingGrant(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiWorkspacePlaytestingGrantResponse>> {
    return requestWorkspacePlaytestingGrant(
        workspaceId,
        (client, signal) => client.GET("/list-workspace-playtesting-grant", { params: { query: { workspaceId } }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS }
    );
}

/**
One workspace's authoritative `code-graph` status from the installed shared MCP
gateway via the canonical read-only Control API operation.
*/
export async function fetchWorkspaceCodeGraphStatus(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiWorkspaceCodeGraphStatusResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET("/get-workspace-code-graph-status", { params: { query: { workspaceId } }, signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? WORKSPACE_CODE_GRAPH_STATUS_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiWorkspaceCodeGraphStatusResponseSchema.safeParse(result.data);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
        return invalidResponse("Workspace code-graph status", CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID);
    }
    return { kind: "ok", data: parsed.data };
}

export function postWorkspacePlaytestingGrant(
    workspaceId: string,
    terms: WorkspacePlaytestingGrantApproveSubmission,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiWorkspacePlaytestingGrantResponse>> {
    const body: WorkspacePlaytestingGrantApproveInput = { ...terms, workspaceId };
    return requestWorkspacePlaytestingGrant(
        workspaceId,
        (client, signal) => client.POST("/approve-workspace-playtesting-grant", { body, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
}

export function postWorkspacePlaytestingGrantRevocation(
    workspaceId: string,
    revocation: WorkspacePlaytestingGrantRevokeSubmission,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiWorkspacePlaytestingGrantResponse>> {
    const body: WorkspacePlaytestingGrantRevokeInput = { ...revocation, workspaceId };
    return requestWorkspacePlaytestingGrant(
        workspaceId,
        (client, signal) => client.POST("/revoke-workspace-playtesting-grant", { body, signal }),
        config,
        { ...options, maxRetries: 0 }
    );
}

// GitHub workflows and managed-job configuration reads/mutations.

export async function fetchGithubWorkflows(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiGithubResponse>> {
    // Runtime's GitHub projection performs bounded external Actions API reads
    // (each with its own 10-second deadline). The generic 5-second Control API
    // deadline expired first on a cold snapshot, so the Console mislabeled an
    // in-progress read as a Control API timeout. Allow the server-side GitHub
    // budget to finish, while retaining a strict 20-second outer bound.
    const result = await fetchIncurOperation<ControlApiGithubResponse>((client, signal) => client.GET("/get-github-workflows", { signal }), config, {
        ...options,
        timeoutMs: options.timeoutMs ?? GITHUB_CONTROL_API_TIMEOUT_MS
    });
    if (result.kind !== "ok") return result;
    // GitHub's page is explicitly about unobserved state: a catalog that cannot be
    // read must report that rather than present an empty workflow list as "this
    // repository has no workflows".
    const parsed = controlApiGithubResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("GitHub", CONTROL_API_GITHUB_SCHEMA_ID);
}

async function patchGithubConfigMutation<RawResponse, Result>(
    call: IncurOperationRequest<RawResponse>,
    parse: (raw: unknown) => Result | null,
    invalidWhat: string,
    invalidSchema: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions
): Promise<ControlApiResult<Result>> {
    const result = await fetchIncurOperation<RawResponse>(call, config, {
        ...options,
        timeoutMs: options.timeoutMs ?? GITHUB_CONTROL_API_TIMEOUT_MS,
        // A write is never retried: it runs under the Console's deadline alone.
        maxRetries: 0
    });
    if (result.kind !== "ok") return result;
    const parsed = parse(result.data);
    return parsed === null ? invalidResponse(invalidWhat, invalidSchema) : { kind: "ok", data: parsed };
}

/**
Server-only typed mutation for GitHub workflow enablement.
*/
export function patchGithubWorkflowEnablement(
    workflowId: string,
    request: ControlApiGithubWorkflowEnablementPatchRequest,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiGithubWorkflowEnablementPatchResponse>> {
    type UpdateGithubWorkflowEnablementOperation = AutoDevelopmentOperations["patchUpdateGithubWorkflowEnablement"];
    type UpdateGithubWorkflowEnablementInput = UpdateGithubWorkflowEnablementOperation["requestBody"]["content"]["application/json"];
    const body: UpdateGithubWorkflowEnablementInput = {
        workflowId,
        enabled: request.enabled,
        expectedState: request.expectedState
    };
    return patchGithubConfigMutation(
        (client, signal) => client.PATCH("/update-github-workflow-enablement", { body, signal }),
        (data) => {
            const parsed = controlApiGithubWorkflowEnablementPatchResponseSchema.safeParse(data);
            return parsed.success && parsed.data.workflowId === workflowId ? parsed.data : null;
        },
        "GitHub workflow enablement",
        CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
        config,
        options
    );
}

/**
Server-only typed mutation for AutoDev-managed job enablement in weights.json.
*/
export function patchGithubManagedJobEnablement(
    jobId: string,
    request: ControlApiGithubManagedJobPatchRequest,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiGithubManagedJobPatchResponse>> {
    type UpdateGithubManagedJobEnablementOperation = AutoDevelopmentOperations["patchUpdateGithubManagedJobEnablement"];
    type UpdateGithubManagedJobEnablementInput = UpdateGithubManagedJobEnablementOperation["requestBody"]["content"]["application/json"];
    const body: UpdateGithubManagedJobEnablementInput = {
        jobId,
        enabled: request.enabled,
        expectedRevision: request.expectedRevision
    };
    return patchGithubConfigMutation(
        (client, signal) => client.PATCH("/update-github-managed-job-enablement", { body, signal }),
        (data) => {
            const parsed = controlApiGithubManagedJobPatchResponseSchema.safeParse(data);
            return parsed.success && parsed.data.jobId === jobId ? parsed.data : null;
        },
        "GitHub managed job enablement",
        CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
        config,
        options
    );
}

export async function fetchRuntime(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiRuntimeResponse>> {
    const result = await fetchIncurOperation((client, signal) => client.GET("/get-runtime-status", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiRuntimeResponseSchema.safeParse(result.data);
    if (parsed.success) {
        return { kind: "ok", data: parsed.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_runtime_response",
        message: "AutoDev Control API returned an incompatible Runtime response; the Console requires the v3 runtime contract."
    };
}

export function fetchUsageOperation(
    query: UsageOperationQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<UsageOperationResponse>> {
    return fetchIncurOperation<UsageOperationResponse>((client, signal) => client.GET("/get-usage", { params: { query }, signal }), config, {
        ...options,
        timeoutMs: options.timeoutMs ?? CONTROL_API_USAGE_TIMEOUT_MS
    });
}

export async function fetchEvaluations(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiEvaluationsResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`, { signal }),
        config,
        options
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiEvaluationsResponseSchema.safeParse(result.data);
    return parsed.success
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("Evaluations", CONTROL_API_EVALUATIONS_SCHEMA_ID, "autodev_control_api_invalid_evaluations_response");
}

/**
The diagnostics routes are read-only and read the whole machine's session
evidence: a session's rollouts, the router's rotated logs, the hook log and the
live runtime. They are slower than a configuration read
and they are read on every scoped page view, so they carry their own budget
rather than the generic five seconds.
*/
const DIAGNOSTICS_CONTROL_API_TIMEOUT_MS = 20_000;

/**
The bounded query a session's diagnostics read accepts.
*/
type SessionDiagnosticsOperationQuery = NonNullable<AutoDevelopmentOperations["getGetSessionDiagnostics"]["parameters"]["query"]>;

export type SessionDiagnosticsQuery = Partial<Omit<SessionDiagnosticsOperationQuery, "sessionId">>;

/**
Read one session's unified diagnostics.

The payload is validated against the Core schema before it is handed on: a
malformed report would render as though it were evidence.
*/
export async function fetchSessionDiagnostics(
    sessionId: string,
    query: SessionDiagnosticsQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<SessionDiagnosticsReport>> {
    const result = await fetchIncurOperation(
        (client, signal) =>
            client.GET("/get-session-diagnostics", {
                params: {
                    query: { sessionId, ...query }
                },
                signal
            }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    if (isSessionDiagnosticsReport(result.data)) {
        return { kind: "ok", data: result.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_diagnostics_response",
        message:
            "AutoDev Control API returned an incompatible session diagnostics response; the Console and the Runtime must publish the same diagnostics contract."
    };
}

type GeneratedChangeAttributionQuery = NonNullable<AutoDevelopmentOperations["getGetChangeAttribution"]["parameters"]["query"]>;

export type ChangeAttributionFetchQuery = Omit<GeneratedChangeAttributionQuery, "workspace" | "role" | "provider" | "model"> & {
    readonly workspace?: string | readonly string[] | undefined;
    readonly role?: string | readonly string[] | undefined;
    readonly provider?: string | readonly string[] | undefined;
    readonly model?: string | readonly string[] | undefined;
};

function filterParameter(value: string | readonly string[] | undefined): string | undefined {
    return value === undefined ? undefined : typeof value === "string" ? value : value.filter((entry) => entry.length > 0).join(",");
}

/**
Read bounded, source-confirmed file-change and commit attribution evidence.
*/
export async function fetchChangeAttribution(
    query: ChangeAttributionFetchQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<SessionChangeAttributionReport>> {
    const { workspace, role, provider, model, ...scalarQuery } = query;
    const workspaceFilter = filterParameter(workspace);
    const roleFilter = filterParameter(role);
    const providerFilter = filterParameter(provider);
    const modelFilter = filterParameter(model);
    const operationQuery: GeneratedChangeAttributionQuery = {
        ...scalarQuery,
        ...(workspaceFilter !== undefined && { workspace: workspaceFilter }),
        ...(roleFilter !== undefined && { role: roleFilter }),
        ...(providerFilter !== undefined && { provider: providerFilter }),
        ...(modelFilter !== undefined && { model: modelFilter })
    };
    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/get-change-attribution", { params: { query: operationQuery }, signal }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    if (isSessionChangeAttributionReport(result.data)) {
        return { kind: "ok", data: result.data };
    }
    return invalidResponse("SessionChangeAttributionReport", "get-change-attribution");
}

// Read retained coordinator evidence through the canonical Incur operation.
export async function fetchDelegatedTaskLookup(
    taskId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<DelegatedTaskLookup>> {
    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/get-delegated-task-lookup", { params: { query: { taskId } }, signal }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    const parsed = delegatedTaskLookupSchema.safeParse(result.data);
    return parsed.success && (parsed.data.status !== "resolved" || parsed.data.task.taskId === taskId)
        ? { kind: "ok", data: parsed.data }
        : invalidResponse("DelegatedTaskLookup", "get-delegated-task-lookup");
}

// Read the verified ChatGPT alias without exposing enrollment records.
export async function fetchChatgptConversationLookup(
    conversationId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ChatgptConversationLookup>> {
    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/get-chatgpt-conversation-lookup", { params: { query: { conversationId } }, signal }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    if (isChatgptConversationLookup(result.data)) return { kind: "ok", data: result.data };
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_chatgpt_lookup_response",
        message: "The Control API returned an invalid ChatGPT conversation lookup result."
    };
}

export function beginChatgptConversationVerification(
    conversationId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<BeginChatgptConversationVerificationResult>> {
    return fetchIncurOperation<BeginChatgptConversationVerificationResult>(
        (client, signal) =>
            client.POST("/begin-chatgpt-conversation-verification", {
                body: { conversationId },
                signal
            }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
}

/**
Read the cross-session fleet scan.
*/
export async function fetchFleetSessionScan(
    limit: number,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<SessionFleetScanResponse>> {
    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/get-recent-session-scan", { params: { query: { limit } }, signal }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    if (isSessionFleetScanResponse(result.data)) {
        return { kind: "ok", data: result.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_fleet_scan_response",
        message: "AutoDev Control API returned an incompatible fleet-scan response; the Console requires the v2 fleet-scan contract."
    };
}

/**
Read the hook-denial summary.
*/
export async function fetchHookDenials(
    sinceDays: number,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<SessionHookDenialsResponse>> {
    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/list-hook-denials", { params: { query: { sinceDays } }, signal }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    if (isSessionHookDenialsResponse(result.data)) {
        return { kind: "ok", data: result.data };
    }
    return {
        kind: INVALID_RESPONSE_KIND,
        code: "autodev_control_api_invalid_hook_denials_response",
        message: "AutoDev Control API returned an incompatible hook-denial response; the Console requires the v2 hook-denials contract."
    };
}

export async function fetchSearch(
    query: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions & { readonly limit?: number } = {}
): Promise<ControlApiResult<ControlApiSearchResponse>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.GET(`/${CONTROL_API_SEARCH_OPERATION_NAME}`, {
                params: {
                    query: {
                        query,
                        ...(options.limit !== undefined && { limit: options.limit })
                    }
                },
                signal
            }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    const parsed = controlApiSearchResponseSchema.safeParse(result.data);
    return parsed.success ? { kind: "ok", data: parsed.data } : invalidResponse("Search", CONTROL_API_SEARCH_SCHEMA_ID);
}

export async function fetchChatgptTunnel(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ChatgptTunnelStatus>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) => client.GET(`/${CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME}`, { signal }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? CONTROL_API_TIMEOUT_MS }
    );
    if (result.kind !== "ok") return result;
    const parsed = chatgptTunnelStatusSchema.safeParse(result.data);
    if (!parsed.success) return invalidResponse("ChatgptTunnel", CHATGPT_TUNNEL_SCHEMA_ID);
    return { kind: "ok", data: parsed.data };
}

export async function updateChatgptTunnel(
    mutation: ChatgptTunnelMutation,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ChatgptTunnelStatus>> {
    const result = await fetchIncurOperation<unknown>(
        (client, signal) =>
            client.PATCH(`/${CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME}`, {
                body: mutation,
                signal
            }),
        config,
        { ...options, timeoutMs: options.timeoutMs ?? 250_000, maxRetries: 0 }
    );
    if (result.kind !== "ok") return result;
    const parsed = chatgptTunnelStatusSchema.safeParse(result.data);
    if (!parsed.success) return invalidResponse("ChatgptTunnel", CHATGPT_TUNNEL_SCHEMA_ID);
    return { kind: "ok", data: parsed.data };
}

function parseExternalWorkspaceAdmissionsResponse(result: ControlApiResult<unknown>): ControlApiResult<ExternalWorkspaceAdmissionsStatus> {
    if (result.kind !== "ok") return result;
    const parsed = externalWorkspaceAdmissionsStatusSchema.safeParse(result.data);
    if (!parsed.success) {
        return invalidResponse("ExternalWorkspaceAdmissions", EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID);
    }
    return { kind: "ok", data: parsed.data };
}

export async function fetchExternalWorkspaceAdmissions(
    config: ControlApiConfig,
    options?: FetchControlApiOptions
): Promise<ControlApiResult<ExternalWorkspaceAdmissionsStatus>> {
    return parseExternalWorkspaceAdmissionsResponse(
        await fetchIncurOperation((client, signal) => client.GET("/list-external-workspace-admissions", { signal }), config, options ?? {})
    );
}

/**
Send an operator mutation through the canonical Incur operation.
*/
export async function changeExternalWorkspaceAdmission(
    mutation: ExternalWorkspaceAdmissionMutation,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ExternalWorkspaceAdmissionsStatus>> {
    return parseExternalWorkspaceAdmissionsResponse(
        await fetchIncurOperation(
            (client, signal) =>
                mutation.action === "admit"
                    ? client.POST("/admit-external-workspace", {
                          body: {
                              expectedRevision: mutation.expectedRevision,
                              conversationKey: mutation.conversationKey,
                              role: mutation.role,
                              workspace: mutation.workspace,
                              ...(mutation.rebind !== undefined && { rebind: mutation.rebind })
                          },
                          signal
                      })
                    : client.POST("/revoke-external-workspace", {
                          body: {
                              expectedRevision: mutation.expectedRevision,
                              conversationKey: mutation.conversationKey,
                              role: mutation.role
                          },
                          signal
                      }),
            config,
            { ...options, maxRetries: 0 }
        )
    );
}

/**
The goals status the Core contract publishes.

The Console validates every answer against the Core schema, so the type a
caller sees is that schema's own type rather than the generated operation's:
the generated types describe the wire, and Core is what publishes it.
*/
function parseChatgptGoalsResponse(result: ControlApiResult<unknown>): ControlApiResult<ChatgptGoalsStatus> {
    if (result.kind !== "ok") return result;
    const parsed = chatgptGoalsStatusSchema.safeParse(result.data);
    if (!parsed.success) {
        return invalidResponse("ChatgptGoals", CHATGPT_GOALS_SCHEMA_ID);
    }
    return { kind: "ok", data: parsed.data };
}

export async function fetchChatgptGoals(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ChatgptGoalsStatus>> {
    return parseChatgptGoalsResponse(
        await fetchIncurOperation((client, signal) => client.GET("/get-chatgpt-goal-status", { signal }), config, {
            timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS,
            ...options
        })
    );
}

export async function updateChatgptGoal(
    mutation: ChatgptGoalOperationMutation,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ChatgptGoalsStatus>> {
    return parseChatgptGoalsResponse(
        await fetchIncurOperation(
            (client, signal) => {
                switch (mutation.action) {
                    case "pause": {
                        return client.POST("/pause-chatgpt-goal", { body: mutation.body, signal });
                    }
                    case "resume": {
                        return client.POST("/resume-chatgpt-goal", { body: mutation.body, signal });
                    }
                    case "cancel": {
                        return client.POST("/cancel-chatgpt-goal", { body: mutation.body, signal });
                    }
                    case "clear": {
                        return client.POST("/archive-chatgpt-goal", { body: mutation.body, signal });
                    }
                    case "reconcile_ambiguous": {
                        return client.POST("/reconcile-chatgpt-goal", { body: mutation.body, signal });
                    }
                    default: {
                        throw new Error("Unsupported ChatGPT goal operation.");
                    }
                }
            },
            config,
            { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options, maxRetries: 0 }
        )
    );
}

export async function fetchQualification(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiQualificationResponse>> {
    const result = await fetchIncurOperation((client, signal) => client.GET("/get-qualification-status", { signal }), config, options);
    if (result.kind !== "ok") return result;
    const parsed = controlApiQualificationResponseSchema.safeParse(result.data);
    if (!parsed.success) return invalidResponse("Qualification", CONTROL_API_QUALIFICATION_SCHEMA_ID);
    return { kind: "ok", data: parsed.data };
}

export async function fetchRecoveryDiagnostics(
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<RecoveryDiagnosticsReportContract>> {
    const result = await fetchIncurOperation(
        (client, signal) => client.GET("/get-recovery-diagnostics", { params: { query: { dirtyOnly: true } }, signal }),
        config,
        { timeoutMs: DIAGNOSTICS_CONTROL_API_TIMEOUT_MS, ...options }
    );
    if (result.kind !== "ok") return result;
    const parsed = recoveryDiagnosticsReportSchema.safeParse(result.data);
    if (!parsed.success) {
        return invalidResponse("RecoveryDiagnostics", "get-recovery-diagnostics");
    }
    return { kind: "ok", data: parsed.data };
}
