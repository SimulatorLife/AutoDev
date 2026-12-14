/**
Runtime-owned, off-hot-path discovery of provider model capabilities.
*/
import { homedir } from "node:os";

import {
    type AntigravityProvider,
    CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
    type ControlApiDiscoveredProviderModel,
    type ControlApiProviderModelDiscovery,
    type ControlApiProviderModelsResponse,
    isRecord
} from "@simulatorlife/autodev-core";
import { reconcileMcodeModelApiModels } from "@simulatorlife/autodev-runtime/platform";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { resolveAgyBinary } from "@simulatorlife/autodev-runtime/shared/executables";
import { modelApiHostsFor } from "@simulatorlife/autodev-runtime/shared/model-api-providers";
import { providerSignInRequiredMessage } from "@simulatorlife/autodev-runtime/shared/provider-http";
import {
    antigravityPartitionForDiscoveredModel,
    COPILOT_DECLARED_MODEL_IDS,
    COPILOT_MODEL_DECLARATION_SOURCE,
    OPENCLI_PROVIDERS,
    type OpencliProvider,
    providerModelRouteability
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { resolveManagedSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { ExponentialBackoff, type IBackoff, noJitterGenerator } from "cockatiel";
import { execa } from "execa";

import type { ProviderRoute } from "../router/routing.ts";
import { ROUTES, ROUTING_POLICY } from "../router/routing-state.ts";
import { readClaudeOAuthToken } from "./claude-credential.ts";
import { loadCodexAuth } from "./codex-auth.ts";
import { resolveOpencliServiceEndpoint } from "./opencli-role.ts";

/**
The marker `boundedResponseText` puts in an oversized-body error.
*/
const SIZE_BOUND_MESSAGE = "size bound";
const DEFAULT_REFRESH_INTERVAL_MS = 15 * 60_000;
const DEFAULT_RETRY_BASE_MS = 30_000;
// `agy models` performs its own remote listing and runs off the request/routing
// path, so give this CLI source an independent, still-bounded deadline. The
// listing is a provider-side remote call: it measured 3.0-9.0 seconds on an
// idle machine on 2026-10-22 and exceeded twelve seconds while the machine
// was busy, which turned a valid listing into a stale one and left the
// Antigravity models unselectable.
const ANTIGRAVITY_CLI_TIMEOUT_MS = 30_000;
const PROVIDER_API_DISCOVERY_TIMEOUT_MS = 8000;
const MAX_AGY_OUTPUT_BYTES = 64 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
// The Codex account model list is not a compact ID list: every model carries
// its base instructions, tool descriptors and message payloads, so a
// six-model account response is already ~310 KB and grows with the plan. The
// compact bound rejected every Codex refresh, which left the Runtime with a
// stale Codex model list and no selectable Codex model.
const MAX_CODEX_MODEL_LIST_BYTES = 2 * 1024 * 1024;
const MINIMAX_API_BASE_URL = "https://api.minimax.io";
const ANTHROPIC_MODEL_LIST_URL = "https://api.anthropic.com/v1/models?limit=100";
const ANTHROPIC_API_VERSION = "2023-06-01";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";
const CODEX_BACKEND_BASE_URL = "https://chatgpt.com/backend-api/codex";
const CODEX_MODEL_LIST_URL = `${CODEX_BACKEND_BASE_URL}/models`;
/**
The client version the Runtime declares to the Codex account model list.

The endpoint filters the account's models by the client version the caller
declares, so a client that is not the Codex CLI has to declare a version of
its own. The Runtime drives the Codex backend directly: it does not spawn
the Codex CLI, and it sends no client version with inference requests, so
the installed CLI's release is not a bound on what the Runtime can use.
Declaring the installed CLI's version hid the models the Runtime's own
routing configuration selects -- `gpt-6-sol` and `gpt-6-luna` need a
client at 0.155.0 -- while the Runtime drove them successfully all the
same. The Runtime declares a version above every client release, so the
listing is the account's own model set: the set an operator may assign to
a role.
*/
const CODEX_ACCOUNT_CLIENT_VERSION = "0.999.0";
const MAX_DISCOVERED_MODELS = 512;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DISPLAY_NAME_LIMIT = 256;
const MODEL_LIST_LINE_SPLIT = /\r?\n/u;
const TRAILING_SLASH_PATTERN = /\/+$/u;
const MODEL_DISCOVERY_COLLATOR = new Intl.Collator();
const DISCOVERY_PERSISTENCE_SCHEMA = "autodev-provider-model-discovery-state-v1" as const;

interface PersistedProviderModels {
    readonly source: string;
    readonly observedAt: string;
    readonly lastAttemptAt: string;
    readonly reason: string | null;
    readonly models: readonly ProviderModelDiscoveryItem[];
}

const persistedProviderModels = new Map<string, PersistedProviderModels>();
const persistedProviderModelsValidity = { isInvalid: false };

export interface ProviderModelDiscoveryItem {
    readonly id: string;
    readonly displayName: string | null;
}

export interface ProviderModelObservation {
    readonly models: readonly ProviderModelDiscoveryItem[];
    readonly observedAt: string | null;
}

export interface ProviderModelDiscoveryAdapter {
    readonly source: string;
    /**
  The listing names exactly the model IDs the provider's executor accepts:
  a model it omits cannot be served, and an empty result is an observation,
  not a missing listing. Allocation refuses an omitted model before launch.
  */
    readonly exhaustive?: boolean;
    discover(
        signal: AbortSignal,
        options?: { readonly isOperatorRequested?: boolean }
    ): Promise<readonly ProviderModelDiscoveryItem[] | ProviderModelObservation>;
}

export interface ProviderModelDiscoveryOptions {
    readonly providerIds?: () => readonly string[];
    readonly adapters?: Readonly<Record<string, ProviderModelDiscoveryAdapter>>;
    readonly now?: () => Date;
    readonly refreshIntervalMs?: number;
    /**
  First retry delay after a failed or empty listing; doubles to the refresh interval.
  */
    readonly retryBaseMs?: number;
    readonly onSnapshotChanged?: (() => void) | undefined;
    /**
  What each listing said about the provider's account: the bridge's message
  when it reported the account must be signed in again, null when it listed
  models. The Router records it as provider health evidence.
  */
    readonly onSignIn?: ((provider: string, detail: string | null) => void) | undefined;
}

/**
A model listing a bridge refused because its provider account must be
signed in again (`sign_in_required`).
*/
export class ProviderSignInRequiredError extends Error {
    override readonly name = "ProviderSignInRequiredError";
}

function isCanonicalTimestamp(value: unknown): value is string {
    return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

/**
Snapshot only the last provider-confirmed IDs, never credentials or routing policy.
*/
export function providerModelDiscoveryPersistenceSnapshot(): unknown {
    return {
        schema: DISCOVERY_PERSISTENCE_SCHEMA,
        providers: [...persistedProviderModels]
            .sort(([left], [right]) => MODEL_DISCOVERY_COLLATOR.compare(left, right))
            .map(([provider, snapshot]) => ({ provider, ...snapshot }))
    };
}

/**
Restore a bounded cache; Runtime will expose it as stale until refresh succeeds.
*/
export function didRestoreProviderModelDiscoveryPersistence(value: unknown): boolean {
    persistedProviderModels.clear();
    persistedProviderModelsValidity.isInvalid = false;
    if (value === null || value === undefined) return true;
    if (!isRecord(value) || value.schema !== DISCOVERY_PERSISTENCE_SCHEMA || !Array.isArray(value.providers) || value.providers.length > 64) {
        persistedProviderModelsValidity.isInvalid = true;
        return false;
    }

    const configured = new Set(ROUTING_POLICY.providerIds());
    const providers = new Set<string>();
    for (const candidate of value.providers) {
        if (
            !isRecord(candidate) ||
            typeof candidate.provider !== "string" ||
            candidate.provider.trim() !== candidate.provider ||
            !PROVIDER_ID_PATTERN.test(candidate.provider) ||
            providers.has(candidate.provider) ||
            typeof candidate.source !== "string" ||
            candidate.source.trim().length === 0 ||
            candidate.source.length > 128 ||
            !isCanonicalTimestamp(candidate.observedAt) ||
            !isCanonicalTimestamp(candidate.lastAttemptAt) ||
            (candidate.reason !== null &&
                (typeof candidate.reason !== "string" || candidate.reason.trim().length === 0 || candidate.reason.length > 2048)) ||
            !Array.isArray(candidate.models) ||
            candidate.models.length > MAX_DISCOVERED_MODELS
        ) {
            persistedProviderModels.clear();
            persistedProviderModelsValidity.isInvalid = true;
            return false;
        }

        const modelIds = new Set<string>();
        const models: ProviderModelDiscoveryItem[] = [];
        for (const model of candidate.models) {
            if (
                !isRecord(model) ||
                typeof model.id !== "string" ||
                !MODEL_ID_PATTERN.test(model.id) ||
                modelIds.has(model.id) ||
                (model.displayName !== null && (typeof model.displayName !== "string" || model.displayName.length > DISPLAY_NAME_LIMIT))
            ) {
                persistedProviderModels.clear();
                persistedProviderModelsValidity.isInvalid = true;
                return false;
            }
            modelIds.add(model.id);
            models.push({
                id: model.id,
                displayName: model.displayName as string | null
            });
        }
        providers.add(candidate.provider);
        // A provider that is no longer configured has no listing to refresh, so
        // restoring its snapshot would persist it again on every write.
        if (!configured.has(candidate.provider)) continue;
        persistedProviderModels.set(candidate.provider, {
            source: candidate.source,
            observedAt: candidate.observedAt,
            lastAttemptAt: candidate.lastAttemptAt,
            reason: candidate.reason as string | null,
            models
        });
    }
    return true;
}

export function parseAntigravityModelList(output: string): readonly ProviderModelDiscoveryItem[] {
    if (Buffer.byteLength(output, "utf8") > MAX_AGY_OUTPUT_BYTES) {
        throw new Error("agy model list exceeded the response bound");
    }
    const lines = output.split(MODEL_LIST_LINE_SPLIT).filter((line) => line.trim().length > 0);
    if (lines.length > MAX_DISCOVERED_MODELS) {
        throw new Error("agy model list exceeded the model-count bound");
    }
    const models: ProviderModelDiscoveryItem[] = [];
    const seen = new Set<string>();
    for (const line of lines) {
        const separator = line.indexOf("\t");
        const id = (separator === -1 ? line : line.slice(0, separator)).trim();
        if (!MODEL_ID_PATTERN.test(id) || seen.has(id)) {
            throw new Error("agy model list contained an invalid or duplicate model ID");
        }
        const displayName = separator === -1 ? "" : line.slice(separator + 1).trim();
        if (displayName.length > DISPLAY_NAME_LIMIT) {
            throw new Error("agy model list contained an oversized display name");
        }
        seen.add(id);
        models.push({ id, displayName: displayName || null });
    }
    return models;
}

/**
One model-discovery adapter per Antigravity provider, all answered by one
`agy models` listing.

`agy models` lists every model the subscription serves; each Antigravity
provider (`antigravity-gemini`, `antigravity-claude-gpt`) offers the ones its route owns. A refresh asks
every provider, so the providers asking while a listing is running share it
rather than each spawning the CLI.
*/
export function createAntigravityModelDiscoveryAdapters(
    environment: NodeJS.ProcessEnv = process.env,
    timeoutMs: number = ANTIGRAVITY_CLI_TIMEOUT_MS
): Readonly<Record<AntigravityProvider, ProviderModelDiscoveryAdapter>> {
    let listing: Promise<readonly ProviderModelDiscoveryItem[]> | null = null;
    // The identity of the listing the shared slot currently holds. It is
    // created before the work starts, so the completion handler can tell
    // whether the listing it finished is still the shared one without
    // referring to the promise it is completing.
    let listingIdentity: symbol | null = null;
    const sharedListing = (signal: AbortSignal): Promise<readonly ProviderModelDiscoveryItem[]> => {
        if (listing === null) {
            const identity = Symbol("agy-model-listing");
            listingIdentity = identity;
            const started = (async () => {
                try {
                    return await listAgyModels(environment, timeoutMs, signal);
                } finally {
                    // A listing that replaced this one must survive it; only
                    // release the shared slot while it still holds this
                    // listing.
                    if (listingIdentity === identity) {
                        listingIdentity = null;
                        listing = null;
                    }
                }
            })();
            listing = started;
        }
        return listing;
    };
    // `agy models` lists the IDs `agy acp` accepts. A route none of whose
    // models it lists offers nothing; only an empty listing as a whole says
    // nothing about any route.
    const adapter = (provider: AntigravityProvider): ProviderModelDiscoveryAdapter => ({
        source: "agy models",
        exhaustive: true,
        discover: async (signal) => {
            const models = await sharedListing(signal);
            if (models.length === 0) throw new Error("agy listed no models");
            return models.filter((model) => antigravityPartitionForDiscoveredModel(model.id) === provider);
        }
    });
    return {
        "antigravity-gemini": adapter("antigravity-gemini"),
        "antigravity-claude-gpt": adapter("antigravity-claude-gpt")
    };
}

/**
Run the `agy models` listing once. Execa owns the subprocess lifecycle
(deadline, output bound, cancellation, termination); this function only
translates its result into the discovery contract.
*/
async function listAgyModels(environment: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal): Promise<readonly ProviderModelDiscoveryItem[]> {
    const cancelled = (): Error => new Error("provider model discovery was cancelled");
    if (signal.aborted) throw cancelled();
    const result = await execa(resolveAgyBinary(environment), ["models"], {
        cwd: environment.AUTODEV_REPO_ROOT?.trim() || process.cwd(),
        env: environment,
        extendEnv: false,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "buffer",
        maxBuffer: { stdout: MAX_AGY_OUTPUT_BYTES },
        timeout: timeoutMs,
        cancelSignal: signal,
        forceKillAfterDelay: 250,
        reject: false
    });
    if (result.isCanceled) throw cancelled();
    if (result.timedOut) throw new Error("agy model discovery timed out");
    if (result.isMaxBuffer) {
        throw new Error("agy model list exceeded the response bound");
    }
    if (result.exitCode === undefined && !result.isTerminated) {
        throw new Error("agy models could not be started");
    }
    if (result.exitCode !== 0) {
        throw new Error("agy models exited with status " + String(result.exitCode ?? null));
    }
    return parseAntigravityModelList(Buffer.from(result.stdout).toString("utf8"));
}

async function boundedResponseText(response: Response, limitBytes: number): Promise<string> {
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
        throw new Error("Provider model-list response exceeded the size bound.");
    }
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const readNext = async (): Promise<void> => {
        const { done, value } = await reader.read();
        if (done) return;
        totalBytes += value.byteLength;
        if (totalBytes > limitBytes) {
            void reader.cancel();
            throw new Error("Provider model-list response exceeded the size bound.");
        }
        chunks.push(value);
        await readNext();
    };
    await readNext();
    return Buffer.concat(
        chunks.map((chunk) => Buffer.from(chunk)),
        totalBytes
    ).toString("utf8");
}

/**
The response text, or an empty string when the body cannot be read.
*/
async function boundedResponseTextOrEmpty(response: Response, limitBytes: number): Promise<string> {
    try {
        return await boundedResponseText(response, limitBytes);
    } catch {
        return "";
    }
}

function parseOpenAiModelList(payload: unknown, label: string): readonly ProviderModelDiscoveryItem[] {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray((payload as { data?: unknown }).data)) {
        throw new Error(`${label} model-list response did not contain a model list.`);
    }
    const entries = (payload as { data: unknown[] }).data;
    if (entries.length > MAX_DISCOVERED_MODELS) {
        throw new Error(`${label} model list exceeded the model-count bound.`);
    }
    const seen = new Set<string>();
    return entries.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new Error(`${label} model list contained an invalid entry.`);
        }
        const candidate = entry as Record<string, unknown>;
        const id = candidate.id;
        const displayName = candidate.name;
        if (
            typeof id !== "string" ||
            !MODEL_ID_PATTERN.test(id) ||
            seen.has(id) ||
            (displayName !== undefined && (typeof displayName !== "string" || displayName.length > DISPLAY_NAME_LIMIT))
        ) {
            throw new Error(`${label} model list contained an invalid or duplicate model ID.`);
        }
        seen.add(id);
        return {
            id,
            displayName: typeof displayName === "string" ? displayName : null
        };
    });
}

export async function discoverMiniMaxModels(
    environment: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    parentSignal?: AbortSignal
): Promise<readonly ProviderModelDiscoveryItem[]> {
    const apiKey = resolveManagedSecret("MINIMAX_API_KEY", environment);
    if (!apiKey) {
        throw new Error("MINIMAX_API_KEY is not configured for model discovery.");
    }
    const timeout = AbortSignal.timeout(PROVIDER_API_DISCOVERY_TIMEOUT_MS);
    const signal = parentSignal === undefined ? timeout : AbortSignal.any([parentSignal, timeout]);
    const response = await fetchImpl(`${MINIMAX_API_BASE_URL}/v1/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal
    });
    if (!response.ok) {
        throw new Error(`MiniMax model-list API returned HTTP ${response.status}.`);
    }
    let payload: unknown;
    try {
        payload = JSON.parse(await boundedResponseText(response, MAX_HTTP_RESPONSE_BYTES)) as unknown;
    } catch (error) {
        if (error instanceof Error && error.message.includes(SIZE_BOUND_MESSAGE)) throw error;
        throw new Error("MiniMax model-list API returned invalid JSON.", { cause: error });
    }
    return parseOpenAiModelList(payload, "MiniMax");
}

function minimaxModelAdapter(environment: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): ProviderModelDiscoveryAdapter {
    return {
        source: "MiniMax GET /v1/models",
        discover: (signal) => discoverMiniMaxModels(environment, fetchImpl, signal)
    };
}

/**
A model-API provider's model list for the account's key.

A model-API provider serves the OpenAI-shaped `GET /models` listing on the
route's own base URL (which already carries any `/v1` the provider's API
needs), answering with the models that key can run. The listing is
exhaustive: a model it leaves out is not offered.
*/
export async function discoverModelApiModels(
    route: ProviderRoute,
    environment: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    parentSignal?: AbortSignal
): Promise<readonly ProviderModelDiscoveryItem[]> {
    if (!route.envKey) throw new Error(`Model-API provider '${route.provider}' has no credential reference for model discovery.`);
    const apiKey = resolveManagedSecret(route.envKey, environment);
    if (!apiKey) {
        throw new Error(`${route.envKey} is not configured for model discovery.`);
    }
    const timeout = AbortSignal.timeout(PROVIDER_API_DISCOVERY_TIMEOUT_MS);
    const signal = parentSignal === undefined ? timeout : AbortSignal.any([parentSignal, timeout]);
    const response = await fetchImpl(`${route.baseUrl.replace(TRAILING_SLASH_PATTERN, "")}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal
    });
    if (response.status === 401 || response.status === 403) {
        throw new ProviderSignInRequiredError(`${route.provider} model-list API rejected the configured credential (HTTP ${response.status}).`);
    }
    if (!response.ok) {
        throw new Error(`${route.provider} model-list API returned HTTP ${response.status}.`);
    }
    let payload: unknown;
    try {
        payload = JSON.parse(await boundedResponseText(response, MAX_HTTP_RESPONSE_BYTES)) as unknown;
    } catch (error) {
        if (error instanceof Error && error.message.includes(SIZE_BOUND_MESSAGE)) throw error;
        throw new Error(`${route.provider} model-list API returned invalid JSON.`, { cause: error });
    }
    return parseOpenAiModelList(payload, route.provider);
}

/**
How each model-API host registers a provider's confirmed models with its
agent CLI, keyed by `MODEL_API_HOSTS` id.
*/
const MODEL_API_HOST_REGISTRATIONS: Readonly<
    Record<
        string,
        (options: {
            readonly environment: NodeJS.ProcessEnv;
            readonly providerId: string;
            readonly models: readonly ProviderModelDiscoveryItem[];
        }) => void
    >
> = {
    mcode: ({ environment, providerId, models }) => {
        const home = environment.HOME?.trim() || homedir();
        reconcileMcodeModelApiModels({
            repositoryRoot: resolveRuntimeSourceRoot(import.meta.dirname, environment.AUTODEV_REPO_ROOT),
            autodevHome: autodevHome(environment, home),
            providerId,
            models
        });
    }
};

/**
Discovery for a model-API provider: the account listing, registered with
every host that speaks the provider's protocol, so a turn finds its model
registered whichever host the operator chooses. A registration that fails
fails discovery, and the provider stays unconfirmed.
*/
export function modelApiModelAdapter(
    route: ProviderRoute,
    environment: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch
): ProviderModelDiscoveryAdapter {
    const modelApi = route.modelApi;
    if (!modelApi) throw new Error(`Provider '${route.provider}' is not a model-API provider.`);
    const hosts = modelApiHostsFor(modelApi.api);
    return {
        source: `${route.provider} GET /models and ${hosts.map((host) => host.label).join(", ")} registration`,
        exhaustive: true,
        discover: async (signal) => {
            const models = await discoverModelApiModels(route, environment, fetchImpl, signal);
            signal.throwIfAborted();
            const routeable = models.filter((model) => providerModelRouteability(route.provider, model.id).status === "supported");
            for (const host of hosts) {
                const register = MODEL_API_HOST_REGISTRATIONS[host.id];
                if (!register) throw new Error(`Model-API host '${host.id}' has no model registration.`);
                register({ environment, providerId: route.provider, models: routeable });
            }
            return models;
        }
    };
}

/**
A local bridge listing for provider-owned models, used by opencli.
*/
export interface BridgeModelListSource {
    /**
  The name the provider is reported under in errors.
  */
    readonly label: string;
    readonly host: string;
    readonly port: string;
    /**
  A query naming the provider, for a bridge serving several.
  */
    readonly query?: string;
    /**
  Keep only the ids that start with this, for a bridge serving several providers.
  */
    readonly modelPrefix?: string;
}

export interface DiscoverBridgeModelsOptions {
    /**
    The fetch implementation to use instead of the global one.
    */
    readonly fetchImpl?: typeof fetch;
    /**
    The signal that cancels a discovery the caller started.
    */
    readonly parentSignal?: AbortSignal;
    /**
    The operator endpoint to ask instead of the bridge itself.
    */
    readonly operatorEndpoint?: { readonly baseUrl: string; readonly token: string };
}

export async function discoverBridgeModels(
    source: BridgeModelListSource,
    options: DiscoverBridgeModelsOptions = {}
): Promise<ProviderModelObservation> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const operatorEndpoint = options.operatorEndpoint;
    const timeout = AbortSignal.timeout(operatorEndpoint ? 28_000 : PROVIDER_API_DISCOVERY_TIMEOUT_MS);
    const signal = options.parentSignal === undefined ? timeout : AbortSignal.any([options.parentSignal, timeout]);
    const baseUrl = operatorEndpoint?.baseUrl ?? `http://${source.host}:${source.port}`;
    const response = await fetchImpl(`${baseUrl}/v1/models${source.query ? `?${source.query}` : ""}`, {
        method: operatorEndpoint ? "POST" : "GET",
        headers: { Accept: "application/json", ...(operatorEndpoint && { authorization: `Bearer ${operatorEndpoint.token}` }) },
        signal
    });
    if (!response.ok) {
        const body = await boundedResponseTextOrEmpty(response, MAX_HTTP_RESPONSE_BYTES);
        const signIn = providerSignInRequiredMessage(body);
        if (signIn !== null) throw new ProviderSignInRequiredError(signIn);
        if (source.label === "opencli-gemini" && response.status === 503 && body.includes('"model_refresh_required"')) {
            throw new Error("Gemini model availability is not current. Use the operator's provider Check action to refresh it.");
        }
        throw new Error(`${source.label} bridge model list returned HTTP ${response.status}.`);
    }
    let payload: unknown;
    try {
        payload = JSON.parse(await boundedResponseText(response, MAX_HTTP_RESPONSE_BYTES)) as unknown;
    } catch (error) {
        if (error instanceof Error && error.message.includes(SIZE_BOUND_MESSAGE)) throw error;
        throw new Error(`${source.label} bridge model list returned invalid JSON.`, { cause: error });
    }
    const models = parseOpenAiModelList(payload, source.label);
    const prefix = source.modelPrefix;
    const observedAt = response.headers.get("x-autodev-model-observed-at");
    if (observedAt !== null && !Number.isFinite(Date.parse(observedAt))) {
        throw new Error("OpenCLI returned an invalid model observation time.");
    }
    return { models: prefix === undefined ? models : models.filter((model) => model.id.startsWith(prefix)), observedAt };
}

/**
One opencli provider's models: the opencli bridge lists every site's models
(Gemini's read from the site itself), and each provider keeps its own.
*/
export function opencliModelSource(provider: OpencliProvider, environment: NodeJS.ProcessEnv = process.env): BridgeModelListSource {
    return {
        label: provider,
        host: environment.OPENCLI_PROXY_HOST?.trim() || "127.0.0.1",
        port: environment.OPENCLI_PROXY_PORT?.trim() || "4004",
        query: `provider=${provider}`,
        modelPrefix: `${provider}-`
    };
}

function bridgeModelAdapter(source: BridgeModelListSource, fetchImpl: typeof fetch = fetch): ProviderModelDiscoveryAdapter {
    return {
        source: `${source.label} bridge GET /v1/models`,
        discover: (signal, options) =>
            discoverBridgeModels(source, {
                fetchImpl,
                parentSignal: signal,
                ...(options?.isOperatorRequested && { operatorEndpoint: resolveOpencliServiceEndpoint() })
            })
    };
}

/**
The Anthropic model list for the signed-in Claude account.

The listing authenticates with the account's own OAuth token, so it reports
the models this account can run rather than the models Anthropic sells. The
Runtime needs that distinction: a model the account cannot run is not a
choice an operator may assign to a role.
*/
export function parseAnthropicModelList(payload: unknown): readonly ProviderModelDiscoveryItem[] {
    if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length > MAX_DISCOVERED_MODELS) {
        throw new Error("Claude model-list response did not contain a bounded models array.");
    }
    const seen = new Set<string>();
    return payload.data.map((entry) => {
        if (!isRecord(entry)) {
            throw new Error("Claude model-list response contained an invalid entry.");
        }
        const id = entry.id;
        const displayName = entry.display_name;
        if (
            typeof id !== "string" ||
            !MODEL_ID_PATTERN.test(id) ||
            seen.has(id) ||
            (displayName !== undefined && (typeof displayName !== "string" || displayName.length > DISPLAY_NAME_LIMIT))
        ) {
            throw new Error("Claude model-list response contained an invalid or duplicate model ID.");
        }
        seen.add(id);
        return {
            id,
            displayName: typeof displayName === "string" ? displayName : null
        };
    });
}

export async function discoverClaudeModels(
    environment: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    parentSignal?: AbortSignal,
    readToken: (environment_: NodeJS.ProcessEnv) => string = readClaudeOAuthToken
): Promise<readonly ProviderModelDiscoveryItem[]> {
    const token = readToken(environment);
    if (!token) {
        throw new Error("Claude Code OAuth token is not configured for model discovery.");
    }
    const timeout = AbortSignal.timeout(PROVIDER_API_DISCOVERY_TIMEOUT_MS);
    const signal = parentSignal === undefined ? timeout : AbortSignal.any([parentSignal, timeout]);
    const response = await fetchImpl(ANTHROPIC_MODEL_LIST_URL, {
        method: "GET",
        headers: {
            Authorization: `Bearer ${token}`,
            "anthropic-beta": ANTHROPIC_OAUTH_BETA,
            "anthropic-version": ANTHROPIC_API_VERSION,
            Accept: "application/json"
        },
        signal
    });
    if (!response.ok) {
        throw new Error(`Claude model-list API returned HTTP ${response.status}.`);
    }
    let payload: unknown;
    try {
        payload = JSON.parse(await boundedResponseText(response, MAX_HTTP_RESPONSE_BYTES)) as unknown;
    } catch (error) {
        if (error instanceof Error && error.message.includes(SIZE_BOUND_MESSAGE)) throw error;
        throw new Error("Claude model-list API returned invalid JSON.", { cause: error });
    }
    return parseAnthropicModelList(payload);
}

function claudeModelAdapter(environment: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): ProviderModelDiscoveryAdapter {
    return {
        source: "Claude account GET /v1/models",
        discover: (signal) => discoverClaudeModels(environment, fetchImpl, signal)
    };
}

export function parseCodexModelList(payload: unknown): readonly ProviderModelDiscoveryItem[] {
    if (!isRecord(payload) || !Array.isArray(payload.models) || payload.models.length > MAX_DISCOVERED_MODELS) {
        throw new Error("Codex model-list response did not contain a bounded models array.");
    }
    const seen = new Set<string>();
    return payload.models.flatMap((entry) => {
        if (!isRecord(entry)) {
            throw new Error("Codex model-list response contained an invalid entry.");
        }
        const id = entry.slug;
        const displayName = entry.display_name;
        if (
            typeof id !== "string" ||
            !MODEL_ID_PATTERN.test(id) ||
            seen.has(id) ||
            (displayName !== undefined && (typeof displayName !== "string" || displayName.length > DISPLAY_NAME_LIMIT))
        ) {
            throw new Error("Codex model-list response contained an invalid or duplicate model ID.");
        }
        seen.add(id);
        // The account marks the models it keeps out of a model picker
        // (`visibility: "hide"`) and the ones it does not serve through the
        // API. Those are platform-internal models -- a reserved capacity pool,
        // the automatic reviewer -- and offering them as role assignments would
        // be offering a choice the provider itself does not offer.
        if (entry.visibility !== "list" || entry.supported_in_api === false) return [];
        return {
            id,
            displayName: typeof displayName === "string" ? displayName : null
        };
    });
}

function doesCodexRouteUseAccountBackend(): boolean {
    const route = ROUTES.find((candidate) => candidate.provider === "codex");
    if (!route) return false;
    try {
        const configured = new URL(route.baseUrl);
        const expected = new URL(CODEX_BACKEND_BASE_URL);
        return (
            configured.origin === expected.origin &&
            configured.pathname.replace(TRAILING_SLASH_PATTERN, "") === expected.pathname.replace(TRAILING_SLASH_PATTERN, "")
        );
    } catch {
        return false;
    }
}

export async function discoverCodexModels(
    fetchImpl: typeof fetch = fetch,
    loadAuth: typeof loadCodexAuth = loadCodexAuth,
    parentSignal?: AbortSignal
): Promise<readonly ProviderModelDiscoveryItem[]> {
    if (!doesCodexRouteUseAccountBackend()) {
        throw new Error("Codex route is not the account backend used for provider model discovery.");
    }
    const timeout = AbortSignal.timeout(PROVIDER_API_DISCOVERY_TIMEOUT_MS);
    const signal = parentSignal === undefined ? timeout : AbortSignal.any([parentSignal, timeout]);
    let auth: Awaited<ReturnType<typeof loadCodexAuth>>;
    try {
        auth = await loadAuth();
    } catch {
        throw new Error("Codex account authentication is unavailable for model discovery.");
    }
    if (signal.aborted) {
        throw new Error("Codex model discovery was cancelled.");
    }
    const url = new URL(CODEX_MODEL_LIST_URL);
    url.searchParams.set("client_version", CODEX_ACCOUNT_CLIENT_VERSION);

    const response = await fetchImpl(url, {
        method: "GET",
        headers: {
            Authorization: `Bearer ${auth.token}`,
            "chatgpt-account-id": auth.accountId,
            Accept: "application/json"
        },
        signal
    });
    if (!response.ok) {
        throw new Error(`Codex model-list API returned HTTP ${response.status}.`);
    }
    let payload: unknown;
    try {
        payload = JSON.parse(await boundedResponseText(response, MAX_CODEX_MODEL_LIST_BYTES)) as unknown;
    } catch (error) {
        if (error instanceof Error && error.message.includes(SIZE_BOUND_MESSAGE)) {
            throw error;
        }
        throw new Error("Codex model-list API returned invalid JSON.", { cause: error });
    }
    return parseCodexModelList(payload);
}

function codexModelAdapter(fetchImpl: typeof fetch = fetch): ProviderModelDiscoveryAdapter {
    return {
        source: "Codex account GET /backend-api/codex/models",
        discover: (signal) => discoverCodexModels(fetchImpl, loadCodexAuth, signal)
    };
}

function defaultAdapters(): Readonly<Record<string, ProviderModelDiscoveryAdapter>> {
    return {
        ...createAntigravityModelDiscoveryAdapters(),
        minimax: minimaxModelAdapter(),
        ...Object.fromEntries(ROUTES.filter((route) => route.modelApi).map((route) => [route.provider, modelApiModelAdapter(route)])),
        codex: codexModelAdapter(),
        claude: claudeModelAdapter(),
        ...Object.fromEntries(OPENCLI_PROVIDERS.map((provider) => [provider, bridgeModelAdapter(opencliModelSource(provider))]))
    };
}

function unavailable(source: string | null, lastAttemptAt: string | null, reason: string): ControlApiProviderModelDiscovery {
    return { status: "unavailable", source, lastAttemptAt, reason };
}

export class ProviderModelDiscoveryService {
    private readonly providerIds: () => readonly string[];
    private readonly adapters: Readonly<Record<string, ProviderModelDiscoveryAdapter>>;
    private readonly now: () => Date;
    private readonly refreshIntervalMs: number;
    private readonly onSnapshotChanged: (() => void) | undefined;
    private readonly onSignIn: ((provider: string, detail: string | null) => void) | undefined;
    private readonly states = new Map<string, ControlApiProviderModelDiscovery>();
    private refreshTimer: ReturnType<typeof setInterval> | null = null;
    private readonly retryBaseMs: number;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryBackoff: IBackoff<unknown> | null = null;
    private refreshInFlight: Promise<void> | null = null;
    private abortController: AbortController | null = null;
    private stopped = false;

    constructor(options: ProviderModelDiscoveryOptions = {}) {
        this.providerIds = options.providerIds ?? (() => ROUTING_POLICY.providerIds());
        this.adapters = options.adapters ?? defaultAdapters();
        this.now = options.now ?? (() => new Date());
        this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
        this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
        this.onSnapshotChanged = options.onSnapshotChanged;
        this.onSignIn = options.onSignIn;
        for (const provider of this.providerIds()) {
            if (provider === "copilot") {
                const models = Array.from(COPILOT_DECLARED_MODEL_IDS, (id) => ({
                    id,
                    displayName: null,
                    routeability: ROUTING_POLICY.modelRouteability(provider, id)
                }));
                persistedProviderModels.delete(provider);
                ROUTING_POLICY.setDiscoveredProviderModels(provider, models, { status: "declared" });
                this.states.set(provider, {
                    status: "declared",
                    source: COPILOT_MODEL_DECLARATION_SOURCE,
                    models
                });
                continue;
            }
            const adapter = this.adapters[provider];
            if (!adapter) {
                persistedProviderModels.delete(provider);
                ROUTING_POLICY.setDiscoveredProviderModels(provider, [], { status: "unavailable" });
                this.states.set(provider, unavailable(null, null, "No machine-readable model discovery adapter is configured for this provider."));
                continue;
            }
            const persisted = persistedProviderModels.get(provider);
            if (persisted) {
                const models = persisted.models.map(
                    (model) =>
                        ({
                            ...model,
                            routeability: ROUTING_POLICY.modelRouteability(provider, model.id)
                        }) satisfies ControlApiDiscoveredProviderModel
                );
                const reason = persisted.reason
                    ? `Runtime restarted before a current listing was confirmed. Last refresh: ${persisted.reason}`
                    : "Runtime restarted; the last-known provider listing awaits fresh confirmation.";
                this.states.set(provider, {
                    status: "stale",
                    source: persisted.source,
                    observedAt: persisted.observedAt,
                    lastAttemptAt: persisted.lastAttemptAt,
                    reason,
                    models
                });
                ROUTING_POLICY.setDiscoveredProviderModels(provider, models, { status: "stale" });
                continue;
            }
            this.states.set(
                provider,
                unavailable(
                    adapter.source,
                    null,
                    persistedProviderModelsValidity.isInvalid
                        ? "The persisted model snapshot was invalid and was discarded; waiting for a fresh provider listing."
                        : "Model availability has not been observed yet."
                )
            );
            ROUTING_POLICY.setDiscoveredProviderModels(provider, [], { status: "unavailable" });
        }
    }

    /**
  Retry soon after a listing that did not confirm a provider's models.
  
  The periodic refresh is every 15 minutes, so one failed listing -- the
  Runtime starting before a bridge it lists from, a provider's API blip, a
  browser-driven site that rendered no picker -- left that provider with no
  fresh models for the whole interval, and with none at all when it had
  never been observed. A failed or empty listing is retried at 30 s,
  doubling to the refresh interval, until every provider confirms.
  */
    private scheduleRetry(unconfirmed: number): void {
        if (this.retryTimer !== null) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        if (unconfirmed === 0 || this.stopped) {
            this.retryBackoff = null;
            return;
        }
        const backoff =
            this.retryBackoff ??
            new ExponentialBackoff({
                initialDelay: this.retryBaseMs,
                maxDelay: this.refreshIntervalMs,
                generator: noJitterGenerator
            }).next();
        this.retryBackoff = backoff.next(undefined);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            void this.refresh();
        }, this.retryBackoff.duration);
        this.retryTimer.unref();
    }

    /**
  Refresh providers; resolves to how many did not confirm their models.
  */
    private async refreshProviders(
        signal: AbortSignal,
        providers: readonly string[] = this.providerIds(),
        isOperatorRequested = false
    ): Promise<number> {
        let unconfirmed = 0;
        await Promise.all(
            providers.map(async (provider) => {
                const adapter = this.adapters[provider];
                const previous = this.states.get(provider);
                if (!adapter || previous?.status === "declared") return;
                const attemptedAt = this.now().toISOString();
                try {
                    const discovered = await adapter.discover(signal, { isOperatorRequested });
                    if (this.stopped || signal.aborted) return;
                    const ids = new Set<string>();
                    const observedModels = "models" in discovered ? discovered.models : discovered;
                    const models = observedModels.map((model) => {
                        if (!MODEL_ID_PATTERN.test(model.id) || ids.has(model.id)) {
                            throw new Error("Provider model source returned an invalid or duplicate ID.");
                        }
                        ids.add(model.id);
                        return {
                            id: model.id,
                            displayName: model.displayName,
                            routeability: ROUTING_POLICY.modelRouteability(provider, model.id)
                        } satisfies ControlApiDiscoveredProviderModel;
                    });
                    if (models.length > MAX_DISCOVERED_MODELS) {
                        throw new Error("Provider model source exceeded the model-count bound.");
                    }
                    // A listing with no models says nothing the last listing did not:
                    // a provider that listed models has not lost all of them between
                    // two reads. Keep the last non-empty listing and ask again.
                    const previousModels = previous && (previous.status === "observed" || previous.status === "stale") ? previous.models : [];
                    if (previous && models.length === 0 && previousModels.length > 0 && adapter.exhaustive !== true) {
                        unconfirmed += 1;
                        this.states.set(provider, {
                            status: "stale",
                            source: adapter.source,
                            observedAt: "observedAt" in previous ? previous.observedAt : attemptedAt,
                            lastAttemptAt: attemptedAt,
                            reason: "The provider listed no models; keeping the last non-empty listing until it lists models again.",
                            models: previousModels
                        });
                        ROUTING_POLICY.setDiscoveredProviderModels(provider, previousModels, { status: "stale" });
                        this.persistCurrentState(provider);
                        return;
                    }
                    if (models.length === 0) unconfirmed += 1;
                    else this.onSignIn?.(provider, null);
                    const observedAt = ("models" in discovered ? discovered.observedAt : null) ?? this.now().toISOString();
                    this.states.set(provider, {
                        status: "observed",
                        source: adapter.source,
                        observedAt,
                        lastAttemptAt: attemptedAt,
                        models
                    });
                    ROUTING_POLICY.setDiscoveredProviderModels(provider, models, {
                        exhaustive: adapter.exhaustive === true,
                        status: "observed"
                    });
                    this.persistCurrentState(provider);
                } catch (error) {
                    if (this.stopped || signal.aborted) return;
                    unconfirmed += 1;
                    this.recordListingFailure(provider, adapter, previous, attemptedAt, error);
                }
            })
        );
        return unconfirmed;
    }

    /**
  A listing that failed: the provider keeps its last listing as stale, or
  has none; a listing refused for a signed-out account is reported too.
  */
    private recordListingFailure(
        provider: string,
        adapter: ProviderModelDiscoveryAdapter,
        previous: ControlApiProviderModelDiscovery | undefined,
        attemptedAt: string,
        error: unknown
    ): void {
        if (error instanceof ProviderSignInRequiredError) this.onSignIn?.(provider, error.message);
        const reason = error instanceof Error ? error.message : "Provider model discovery failed.";
        if (previous && (previous.status === "observed" || previous.status === "stale")) {
            this.states.set(provider, {
                status: "stale",
                source: adapter.source,
                observedAt: previous.observedAt,
                lastAttemptAt: attemptedAt,
                reason,
                models: previous.models
            });
            ROUTING_POLICY.setDiscoveredProviderModels(provider, previous.models, { status: "stale" });
            this.persistCurrentState(provider);
        } else {
            this.states.set(provider, unavailable(adapter.source, attemptedAt, reason));
            ROUTING_POLICY.setDiscoveredProviderModels(provider, [], { status: "unavailable" });
        }
    }

    private persistCurrentState(provider: string): void {
        const state = this.states.get(provider);
        if (state?.status !== "observed" && state?.status !== "stale") return;
        persistedProviderModels.set(provider, {
            source: state.source,
            observedAt: state.observedAt,
            lastAttemptAt: state.lastAttemptAt,
            reason: state.status === "stale" ? state.reason : null,
            models: state.models.map(({ id, displayName }) => ({ id, displayName }))
        });
        this.onSnapshotChanged?.();
    }

    snapshot(): ControlApiProviderModelsResponse {
        return {
            schema: CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
            source: "runtime-provider-discovery",
            providers: [...this.providerIds()].sort(MODEL_DISCOVERY_COLLATOR.compare).map((provider) => ({
                provider,
                discovery: this.states.get(provider) ?? unavailable(null, null, "Provider model availability was not observed.")
            }))
        };
    }

    start(): void {
        if (this.stopped || this.refreshTimer !== null) return;
        void this.refresh();
        this.refreshTimer = setInterval(() => void this.refresh(), this.refreshIntervalMs);
        this.refreshTimer.unref();
    }

    stop(): void {
        this.stopped = true;
        if (this.refreshTimer !== null) clearInterval(this.refreshTimer);
        this.refreshTimer = null;
        if (this.retryTimer !== null) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.abortController?.abort();
        for (const provider of this.providerIds()) {
            ROUTING_POLICY.setDiscoveredProviderModels(provider, [], { status: "unavailable" });
        }
    }

    refresh(): Promise<void> {
        if (this.stopped) return Promise.resolve();
        if (this.refreshInFlight) return this.refreshInFlight;
        const abortController = new AbortController();
        this.abortController = abortController;
        this.refreshInFlight = (async () => {
            try {
                const unconfirmed = await this.refreshProviders(abortController.signal);
                await this.scheduleRetry(unconfirmed);
            } finally {
                this.refreshInFlight = null;
                if (this.abortController === abortController) this.abortController = null;
            }
        })();
        return this.refreshInFlight;
    }

    /**
  Re-read one provider's listing now, as an operator's provider check does,
  and return its discovery state afterwards. A declaration needs no probe.
  A provider with no listing or declaration returns null.
  */
    async refreshProvider(provider: string): Promise<ControlApiProviderModelDiscovery | null> {
        if (this.stopped) return null;
        const state = this.states.get(provider);
        if (state?.status === "declared") return state;
        if (!Object.hasOwn(this.adapters, provider)) return null;
        await this.refreshProviders(AbortSignal.timeout(ANTIGRAVITY_CLI_TIMEOUT_MS), [provider], true);
        return this.states.get(provider) ?? null;
    }
}

export function createProviderModelDiscoveryService(options: ProviderModelDiscoveryOptions = {}): ProviderModelDiscoveryService {
    return new ProviderModelDiscoveryService(options);
}
