/**
Control API readiness policy for Console startup and service reconciliation.
It owns the Console-specific configuration and the API response probes required
before a service serves its pages.
*/

import path from "node:path";

import { readEnvironmentFileValue } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { DelegateBackoff, handleWhen, retry } from "cockatiel";

import { readBoundedJsonResponse } from "../shared/bounded-response.ts";
import {
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    controlApiContractResponseSchema,
    controlApiEvaluationsResponseSchema,
    controlApiPlaytestingCapabilitiesPreflightSchema,
    controlApiPlaytestingReadinessResponseSchema,
    controlApiProviderModelsResponseSchema,
    type ControlApiProvidersResponse,
    controlApiProvidersResponseSchema,
    isRecord,
    LOCAL_CONTROL_API_ACTOR
} from "../shared/core-contract.ts";

const CONTROL_API_CONTRACT_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`;
const CONTROL_API_EVALUATIONS_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`;
const CONTROL_API_PLAYTESTING_CAPABILITIES_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/playtesting/capabilities`;
const CONTROL_API_PLAYTESTING_READINESS_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/playtesting/readDataReadiness`;
const CONTROL_API_PROBE_TIMEOUT_MS = 10_000;
/**
The smallest budget a probe may start with. A probe that begins without a
budget it can use aborts before its request reaches the Control API, and the
resulting timeout would hide the failure that actually occurred.
*/
const CONTROL_API_MIN_PROBE_BUDGET_MS = 1000;
const DEV_PROBE_WORKSPACE_ID = "autodev-dev-probe/not-configured";
const DEFAULT_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
const CONTROL_API_BASE_URL_DEFAULT_PATTERN = /^\$\{AUTODEV_CONTROL_API_BASE_URL:-([^{}]+)\}$/u;
const TRAILING_SLASHES = /\/+$/u;

export interface ControlApiCompatibilityConfig {
    readonly baseUrl: string;
    readonly serviceToken: string;
}

function controlApiBaseUrlFromEnvironmentFile(value: string | null): string | null {
    if (!value) return null;
    const defaultExpression = CONTROL_API_BASE_URL_DEFAULT_PATTERN.exec(value);
    return (defaultExpression?.[1] ?? value).trim();
}

export function readControlApiConfig(
    root = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname)),
    environment: NodeJS.ProcessEnv = process.env
): ControlApiCompatibilityConfig {
    const consoleEnvironment = path.join(root, "console", ".env.local");
    const serviceToken = environment.AUTODEV_CONTROL_API_TOKEN?.trim() || readEnvironmentFileValue(consoleEnvironment, "AUTODEV_CONTROL_API_TOKEN");
    if (!serviceToken) {
        throw new Error("Console Control API credentials are missing. Run the Console secret bootstrap before starting the dev server.");
    }

    const baseUrl =
        environment.AUTODEV_CONTROL_API_BASE_URL?.trim() ||
        controlApiBaseUrlFromEnvironmentFile(readEnvironmentFileValue(consoleEnvironment, "AUTODEV_CONTROL_API_BASE_URL")) ||
        DEFAULT_CONTROL_API_BASE_URL;
    return { baseUrl: baseUrl.replace(TRAILING_SLASHES, ""), serviceToken };
}

export interface ControlApiWaitOptions {
    readonly timeoutMs?: number;
    readonly retryDelayMs?: number;
}

/**
The Control API did not answer.

This is the "not now" class: the endpoint could not be reached, or it
answered with a server-side failure. A stale contract and a rejected
credential are different classes again, and they are not temporary.
*/
export class ControlApiUnavailableError extends Error {
    constructor(reason: string) {
        super(
            `The configured AutoDev Control API could not be reached (${reason}). Verify AUTODEV_CONTROL_API_BASE_URL and that the Model Router's private Control API listener is running. The Console was not started.`
        );
        this.name = "ControlApiUnavailableError";
    }
}

function isControlApiContractResponse(value: unknown): boolean {
    return controlApiContractResponseSchema.safeParse(value).success;
}

function isPlaytestingCapabilitiesResponse(value: unknown, workspaceId: string): boolean {
    const parsed = controlApiPlaytestingCapabilitiesPreflightSchema.safeParse(value);
    return parsed.success && parsed.data.workspaceId === workspaceId;
}

/**
Whether a probe answered with one of the current Playtesting surface's own
typed refusals. The probe workspace is deliberately unregistered, so a typed
refusal (for example `workspace_not_found`) proves the current route serves;
only an unknown path does not.
*/
function isCurrentPlaytestingRefusal(body: unknown): boolean {
    const error = isRecord(body) && isRecord(body.error) ? body.error : null;
    const code = error && typeof error.code === "string" ? error.code : "";
    return code.startsWith("autodev_control_playtesting_") && code !== "autodev_control_playtesting_unknown_path";
}

/**
The discovery response, as the shared schema states it, and the providers this
Console checkout expects to find in it.

The shape is the Core schema's, because the Console reads the same response
and the two must not read it differently. Which providers must answer is this
checkout's own question: a Runtime that serves a different set of providers is
not the Runtime this Console was written for.
*/
function isControlApiProviderModelsResponse(value: unknown, expectedProviders: ReadonlySet<string>): boolean {
    const parsed = controlApiProviderModelsResponseSchema.safeParse(value);
    if (!parsed.success) return false;
    const providers = new Set(parsed.data.providers.map((entry) => entry.provider));
    return providers.size === expectedProviders.size && expectedProviders.isSubsetOf(providers);
}

function startupError(reason: string): Error {
    return new Error(
        `The configured AutoDev Control API is not compatible with this Console checkout (${reason}). The Console was not started. Refresh the Runtime with \`pnpm run install:autodev\` when no active task depends on the Model Router. For a live session, use \`bash scripts/install.sh --materialize-only\` and restart the Router later.`
    );
}

function unavailableError(reason: string): Error {
    return new ControlApiUnavailableError(reason);
}

function authorizationError(): Error {
    return new Error(
        "The AutoDev Control API rejected the Console service credential or local actor. Verify AUTODEV_CONTROL_API_TOKEN and the Runtime actor allowlists. The Console was not started."
    );
}

interface ControlApiProbeResponse {
    readonly response: Response;
    readonly body: unknown;
}

type ControlApiProbe = (pathAndQuery: string, init?: Pick<RequestInit, "method" | "body">) => Promise<ControlApiProbeResponse>;

async function verifyProviderModelDiscovery(request: ControlApiProbe, expectedProviders: ReadonlySet<string>): Promise<void> {
    let result: ControlApiProbeResponse;
    try {
        result = await request(`${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDER_MODELS_OPERATION_NAME}`);
    } catch {
        throw unavailableError("the provider-model discovery endpoint did not respond");
    }
    if (result.response.status === 401 || result.response.status === 403) {
        throw authorizationError();
    }
    if (result.response.status >= 500) {
        throw unavailableError(`the provider-model discovery endpoint returned HTTP ${result.response.status}`);
    }
    if (!result.response.ok || !isControlApiProviderModelsResponse(isRecord(result.body) ? result.body.data : undefined, expectedProviders)) {
        throw startupError("the provider-model discovery response contract is missing");
    }
}

async function verifyPlaytestingRoutes(request: ControlApiProbe): Promise<void> {
    const playtestingQuery = new URLSearchParams({ workspaceId: DEV_PROBE_WORKSPACE_ID });
    let playtesting: Awaited<ReturnType<typeof request>>;
    try {
        playtesting = await request(CONTROL_API_PLAYTESTING_CAPABILITIES_OPERATION_PATH, {
            method: "POST",
            body: JSON.stringify({ workspaceId: DEV_PROBE_WORKSPACE_ID })
        });
    } catch {
        throw unavailableError("the Playtesting capabilities operation did not respond");
    }
    if (playtesting.response.status === 401 || playtesting.response.status === 403) {
        throw authorizationError();
    }
    if (playtesting.response.status >= 500) {
        throw unavailableError(`the Playtesting capabilities operation returned HTTP ${playtesting.response.status}`);
    }
    const capabilities = isRecord(playtesting.body) ? playtesting.body.data : undefined;
    const isCurrentCapabilities = playtesting.response.ok && isPlaytestingCapabilitiesResponse(capabilities, DEV_PROBE_WORKSPACE_ID);
    if (!isCurrentCapabilities && !isCurrentPlaytestingRefusal(playtesting.body)) {
        throw startupError("the current Playtesting capabilities operation response is missing");
    }

    let readiness: Awaited<ReturnType<typeof request>>;
    try {
        readiness = await request(`${CONTROL_API_PLAYTESTING_READINESS_OPERATION_PATH}?${playtestingQuery.toString()}`);
    } catch {
        throw unavailableError("the Playtesting readiness operation did not respond");
    }
    if (readiness.response.status === 401 || readiness.response.status === 403) {
        throw authorizationError();
    }
    if (readiness.response.status >= 500) {
        throw unavailableError(`the Playtesting readiness operation returned HTTP ${readiness.response.status}`);
    }
    const readinessData = isRecord(readiness.body) ? readiness.body.data : undefined;
    const parsedReadiness = controlApiPlaytestingReadinessResponseSchema.safeParse(readinessData);
    const currentReadinessResponse = readiness.response.ok && parsedReadiness.success && parsedReadiness.data.workspaceId === DEV_PROBE_WORKSPACE_ID;
    if (!currentReadinessResponse && !isCurrentPlaytestingRefusal(readiness.body)) {
        throw startupError("the current Playtesting readiness operation response is missing");
    }
}

async function verifyControlApiCompatibilityOnce(
    config: ControlApiCompatibilityConfig,
    fetchImpl: typeof fetch,
    probeTimeoutMs = CONTROL_API_PROBE_TIMEOUT_MS
): Promise<void> {
    const headers = {
        Authorization: `Bearer ${config.serviceToken}`,
        "X-AutoDev-Actor": LOCAL_CONTROL_API_ACTOR,
        Accept: "application/json"
    };
    const request: ControlApiProbe = async (pathAndQuery, init) => {
        const requestHeaders = new Headers(headers);
        if (init?.body !== undefined && init.body !== null) requestHeaders.set("content-type", "application/json");
        const probeSignal = AbortSignal.timeout(Math.max(1, probeTimeoutMs));
        const response = await fetchImpl(`${config.baseUrl}${pathAndQuery}`, {
            method: init?.method ?? "GET",
            headers: requestHeaders,
            ...(init?.body !== undefined && init.body !== null && { body: init.body }),
            signal: probeSignal
        });
        const bodyRead = await readBoundedJsonResponse(response, {
            maxBytes: 256 * 1024,
            signal: probeSignal,
            label: "Control API preflight response"
        });
        return { response, body: bodyRead.kind === "ok" ? bodyRead.data : null };
    };

    let contract: Awaited<ReturnType<typeof request>>;
    try {
        contract = await request(CONTROL_API_CONTRACT_OPERATION_PATH);
    } catch {
        throw unavailableError("the Control API contract endpoint did not respond");
    }
    if (contract.response.status === 401 || contract.response.status === 403) {
        throw authorizationError();
    }
    if (contract.response.status >= 500) {
        throw unavailableError(`the Control API contract endpoint returned HTTP ${contract.response.status}`);
    }
    if (contract.response.status === 404) {
        throw startupError(
            `the Control API contract endpoint returned HTTP 404; expected ${CONTROL_API_CONTRACT.schema} version ${String(CONTROL_API_CONTRACT.version)}`
        );
    }
    const contractData = isRecord(contract.body) ? contract.body.data : undefined;
    if (!contract.response.ok || !isControlApiContractResponse(contractData)) {
        throw startupError("the current Control API contract revision is missing or stale");
    }

    let providers: Awaited<ReturnType<typeof request>>;
    try {
        providers = await request(`${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`);
    } catch {
        throw unavailableError("the Providers endpoint did not respond");
    }
    if (providers.response.status === 401 || providers.response.status === 403) {
        throw authorizationError();
    }
    if (providers.response.status >= 500) {
        throw unavailableError(`the Providers endpoint returned HTTP ${providers.response.status}`);
    }
    const parsedProviders = controlApiProvidersResponseSchema.safeParse(isRecord(providers.body) ? providers.body.data : undefined);
    if (!providers.response.ok || !parsedProviders.success) {
        throw startupError("the current Providers v5 response contract is missing");
    }
    const providerData: ControlApiProvidersResponse = parsedProviders.data;

    const providerIds = new Set(providerData.providers.map(({ id }) => id));
    await verifyProviderModelDiscovery(request, providerIds);

    await verifyPlaytestingRoutes(request);

    await verifyEvaluationsRoute(request);
}

async function verifyEvaluationsRoute(request: ControlApiProbe): Promise<void> {
    let evaluations: Awaited<ReturnType<typeof request>>;
    try {
        evaluations = await request(CONTROL_API_EVALUATIONS_OPERATION_PATH);
    } catch {
        throw unavailableError("the Evaluations operation did not respond");
    }
    if (evaluations.response.status === 401 || evaluations.response.status === 403) {
        throw authorizationError();
    }
    if (evaluations.response.status >= 500) {
        throw unavailableError(`the Evaluations operation returned HTTP ${evaluations.response.status}`);
    }
    const data = isRecord(evaluations.body) ? evaluations.body.data : undefined;
    if (!evaluations.response.ok || !controlApiEvaluationsResponseSchema.safeParse(data).success) {
        throw startupError("the current Evaluations v1 response contract is missing");
    }
}

async function verifyControlApiCompatibilityWithRetry(
    config: ControlApiCompatibilityConfig,
    fetchImpl: typeof fetch,
    timeoutMs: number,
    retryDelayMs: number
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastFailure: ControlApiUnavailableError | undefined;
    let isSkippedProbeForBudget = false;
    const verify = async (): Promise<void> => {
        const remainingMs = deadline - Date.now();
        // The deadline bounds retrying, not the first probe. After an observed
        // failure, do not start a probe that cannot receive a usable budget;
        // doing so would replace the useful failure with an immediate timeout.
        if (lastFailure && remainingMs < CONTROL_API_MIN_PROBE_BUDGET_MS) {
            isSkippedProbeForBudget = true;
            throw lastFailure;
        }
        isSkippedProbeForBudget = false;
        const probeTimeoutMs =
            timeoutMs > 0
                ? Math.min(CONTROL_API_PROBE_TIMEOUT_MS, Math.max(CONTROL_API_MIN_PROBE_BUDGET_MS, remainingMs))
                : CONTROL_API_PROBE_TIMEOUT_MS;
        await verifyControlApiCompatibilityOnce(config, fetchImpl, probeTimeoutMs);
    };
    const maxAttempts = timeoutMs > 0 ? Math.max(1, Math.ceil(timeoutMs / retryDelayMs)) : 0;
    const policy = retry(
        handleWhen((error) => error instanceof ControlApiUnavailableError && !isSkippedProbeForBudget && Date.now() < deadline),
        {
            maxAttempts,
            backoff: new DelegateBackoff(() => Math.min(retryDelayMs, Math.max(1, deadline - Date.now())))
        }
    );
    policy.onRetry((failure) => {
        if ("error" in failure && failure.error instanceof ControlApiUnavailableError) lastFailure = failure.error;
    });
    await policy.execute(verify);
}

/**
Verify the Runtime's compatibility generation before any Console process
serves pages. The manifest is cheap and catches stale installations whose
individual endpoint schemas happen to overlap the current Console.
*/
export async function verifyControlApiCompatibility(
    config: ControlApiCompatibilityConfig,
    fetchImpl: typeof fetch | undefined,
    waitOptions: ControlApiWaitOptions = {}
): Promise<void> {
    const timeoutMs = Math.max(0, waitOptions.timeoutMs ?? 0);
    const retryDelayMs = Math.max(1, waitOptions.retryDelayMs ?? 250);
    await verifyControlApiCompatibilityWithRetry(config, fetchImpl ?? fetch, timeoutMs, retryDelayMs);
}
