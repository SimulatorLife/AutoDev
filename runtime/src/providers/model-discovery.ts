/**
Runtime-owned, off-hot-path discovery of provider model capabilities.
*/
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import { AGENT_METHODS, ClientApp, ndJsonStream, PROTOCOL_VERSION, RequestError, type SessionConfigOption } from "@agentclientprotocol/sdk";
import {
    type AntigravityProvider,
    canonicalTimestampSchema,
    CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
    type ControlApiDiscoveredProviderModel,
    type ControlApiProviderModelDiscovery,
    type ControlApiProviderModelsResponse,
    isRecord,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointOrigin
} from "@simulatorlife/autodev-core";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";
import { reconcileMcodeModelApiModels } from "@simulatorlife/autodev-runtime/platform";
import { findAcpExecutor, MCODE_MANAGED_REGION, mcodeManagedProfileDirectory } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { resolveAgyBinary } from "@simulatorlife/autodev-runtime/shared/executables";
import { managedToolchainPath } from "@simulatorlife/autodev-runtime/shared/managed-toolchain";
import { parseMcodeModelValue } from "@simulatorlife/autodev-runtime/shared/mcode-model-value";
import { modelApiHostsFor } from "@simulatorlife/autodev-runtime/shared/model-api-providers";
import { providerSignInRequiredMessage } from "@simulatorlife/autodev-runtime/shared/provider-http";
import {
    antigravityPartitionForDiscoveredModel,
    COPILOT_DECLARED_MODEL_IDS,
    COPILOT_MODEL_DECLARATION_SOURCE,
    OPENCLI_PROVIDERS,
    type OpencliProvider
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-routeability";
import { resolveManagedSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { ExponentialBackoff, type IBackoff, noJitterGenerator } from "cockatiel";
import { z } from "zod";

import type { ProviderRoute } from "../router/routing.ts";
import { ROUTES, ROUTING_POLICY } from "../router/routing-state.ts";
import { readBoundedResponseText } from "../shared/bounded-response.ts";
import { didSettleWithin } from "../shared/bounded-wait.ts";
import { readClaudeOAuthToken } from "./claude-credential.ts";
import { loadCodexAuth } from "./codex-auth.ts";
import { resolveOpencliServiceEndpoint } from "./opencli-role.ts";
import { ProviderRefreshLoop } from "./provider-refresh-loop.ts";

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
const MCODE_ACP_DISCOVERY_TIMEOUT_MS = 15_000;
const PROVIDER_API_DISCOVERY_TIMEOUT_MS = 8000;
const MAX_AGY_OUTPUT_BYTES = 64 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
// The Codex account model list is not a compact ID list: every model carries
// its base instructions, tool descriptors and message payloads, so a
// six-model account response is already ~310 KB and grows with the plan. The
// compact bound rejected every Codex refresh, which left the Runtime with a
// stale Codex model list and no selectable Codex model.
const MAX_CODEX_MODEL_LIST_BYTES = 2 * 1024 * 1024;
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
const MAX_PERSISTED_PROVIDERS = 64;
const MAX_PERSISTED_SOURCE_LENGTH = 128;
const MAX_PERSISTED_REASON_LENGTH = 2048;

/**
The persisted snapshot of the last provider listings the Runtime confirmed.

The snapshot is a persisted record, so Zod owns its structure: the schemas
below are the one contract that says what a persisted listing may look like,
and the record's own type is read out of them. A key this Runtime does not
know is left out of the record rather than refused -- a snapshot written by a
newer Runtime is still read for the fields this one understands.
*/
const persistedProviderModelSchema = z.object({
    id: z.string().regex(MODEL_ID_PATTERN),
    displayName: z.string().max(DISPLAY_NAME_LIMIT).nullable()
});

const persistedProviderEntrySchema = z
    .object({
        provider: z
            .string()
            .regex(PROVIDER_ID_PATTERN)
            .refine((value) => value.trim() === value, {
                message: "A provider id must not carry surrounding whitespace."
            }),
        source: z
            .string()
            .max(MAX_PERSISTED_SOURCE_LENGTH)
            .refine((value) => value.trim().length > 0, {
                message: "A source must say something."
            }),
        observedAt: canonicalTimestampSchema,
        lastAttemptAt: canonicalTimestampSchema,
        reason: z
            .string()
            .max(MAX_PERSISTED_REASON_LENGTH)
            .refine((value) => value.trim().length > 0, {
                message: "A reason must say something."
            })
            .nullable(),
        models: z.array(persistedProviderModelSchema).max(MAX_DISCOVERED_MODELS)
    })
    .refine((entry) => new Set(entry.models.map((model) => model.id)).size === entry.models.length, {
        message: "A provider may list one model only once."
    });

const persistedProviderModelsSnapshotSchema = z
    .object({
        schema: z.literal(DISCOVERY_PERSISTENCE_SCHEMA),
        providers: z.array(persistedProviderEntrySchema).max(MAX_PERSISTED_PROVIDERS)
    })
    .refine((snapshot) => new Set(snapshot.providers.map((entry) => entry.provider)).size === snapshot.providers.length, {
        message: "A provider may be persisted only once."
    });

/**
One provider's listing as the Runtime keeps it: the persisted entry without
the provider it is keyed by.
*/
type PersistedProviderModels = Omit<z.infer<typeof persistedProviderEntrySchema>, "provider">;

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
    const parsed = persistedProviderModelsSnapshotSchema.safeParse(value);
    if (!parsed.success) {
        persistedProviderModelsValidity.isInvalid = true;
        return false;
    }

    const configured = new Set(ROUTING_POLICY.providerIds());
    for (const entry of parsed.data.providers) {
        // A provider that is no longer configured has no listing to refresh, so
        // restoring its snapshot would persist it again on every write.
        if (!configured.has(entry.provider)) continue;
        persistedProviderModels.set(entry.provider, {
            source: entry.source,
            observedAt: entry.observedAt,
            lastAttemptAt: entry.lastAttemptAt,
            reason: entry.reason,
            models: entry.models.map((model) => ({ id: model.id, displayName: model.displayName }))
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
Run the `agy models` listing once through the shared subprocess runner.
This function translates its result into the discovery contract.
*/
async function listAgyModels(environment: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal): Promise<readonly ProviderModelDiscoveryItem[]> {
    const cancelled = (): Error => new Error("provider model discovery was cancelled");
    if (signal.aborted) throw cancelled();
    const result = await runCommand(resolveAgyBinary(environment), ["models"], {
        cwd: environment.AUTODEV_REPO_ROOT?.trim() || process.cwd(),
        env: environment,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "buffer",
        maxOutput: { stdout: MAX_AGY_OUTPUT_BYTES },
        timeoutMs,
        signal,
        killGraceMs: 250
    });
    if (result.failure === "cancelled") throw cancelled();
    if (result.failure === "timeout") throw new Error("agy model discovery timed out");
    if (result.failure === "output_limit") {
        throw new Error("agy model list exceeded the response bound");
    }
    if (result.failure === "start") throw new Error("agy models could not be started");
    if (result.status !== 0) {
        throw new Error("agy models exited with status " + String(result.status));
    }
    return parseAntigravityModelList(result.stdout);
}

async function boundedResponseText(response: Response, limitBytes: number): Promise<string> {
    const result = await readBoundedResponseText(response, {
        maxBytes: limitBytes,
        timeoutMs: PROVIDER_API_DISCOVERY_TIMEOUT_MS,
        label: "Provider model-list response"
    });
    if (result.kind === "oversized") {
        throw new Error("Provider model-list response exceeded the size bound.");
    }
    if (result.kind !== "ok") {
        throw new Error(result.message);
    }
    return result.text;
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

const MCODE_HOST_ENVIRONMENT_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM"] as const;
const MCODE_AUTH_ERROR_PATTERN = /\b(?:authentication required|sign[ -]?in required|login required)\b/iu;
const MCODE_GRACEFUL_EXIT_MS = 250;
const MCODE_SIGTERM_GRACE_MS = 500;
// Longer than ending one MiniMax probe takes in the worst case.
const DISCOVERY_SETTLE_MS = 2000;

/**
Extract native `provider === "minimax"` model IDs from the ACP `session/new`
model selector advertised by `mcode acp`, deduplicating `#variant` suffixes.
Hosted `custom_provider:*` and API-key `minimax_api/*` entries are excluded so
only models the native MiniMax route serves are retained.
*/
export function parseMcodeAdvertisedModels(configOptions: readonly SessionConfigOption[] | null | undefined): readonly ProviderModelDiscoveryItem[] {
    const modelOption = configOptions?.find((option) => option.id === "model" || option.category === "model");
    if (modelOption?.type !== "select") {
        throw new Error("MiniMax Code ACP session did not advertise a model selector.");
    }
    const rawValues = modelOption.options.flatMap((entry) => ("value" in entry ? [entry.value] : entry.options.map((nested) => nested.value)));
    const seen = new Set<string>();
    const models: ProviderModelDiscoveryItem[] = [];
    for (const value of rawValues) {
        const parsed = parseMcodeModelValue(value);
        if (parsed?.provider !== "minimax") continue;
        if (!MODEL_ID_PATTERN.test(parsed.model)) {
            throw new Error("MiniMax Code ACP session advertised an invalid model ID.");
        }
        if (seen.has(parsed.model)) continue;
        seen.add(parsed.model);
        models.push({ id: parsed.model, displayName: null });
        if (models.length > MAX_DISCOVERED_MODELS) {
            throw new Error("MiniMax Code ACP model list exceeded the model-count bound.");
        }
    }
    return models;
}

function mcodeDiscoveryEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const home = environment.HOME?.trim() || homedir();
    const autodevHomeDirectory = autodevHome(environment, home);
    const sanitized: NodeJS.ProcessEnv = {};
    for (const key of MCODE_HOST_ENVIRONMENT_KEYS) {
        const value = environment[key];
        if (typeof value === "string" && value.length > 0) sanitized[key] = value;
    }
    // The managed `mcode` entry point starts through `env node`, and a
    // supervised Runtime's own PATH names no Node.
    sanitized.PATH = managedToolchainPath(environment);
    sanitized.AUTODEV_HOME = autodevHomeDirectory;
    sanitized.MINIMAX_DATA_DIR = mcodeManagedProfileDirectory(autodevHomeDirectory);
    sanitized.MAVIS_REGION = MCODE_MANAGED_REGION.native;
    const apiKey = resolveManagedSecret("MINIMAX_API_KEY", environment);
    if (apiKey) sanitized.MINIMAX_API_KEY = apiKey;
    return sanitized;
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    if (process.platform !== "win32") {
        try {
            process.kill(-pid, signal);
            return;
        } catch {
            // Fall back to signalling the direct child if the process group already exited.
        }
    }
    try {
        child.kill(signal);
    } catch {
        // Process already exited.
    }
}

async function didChildExitWithin(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return true;
    let onExit: (() => void) | undefined;
    const exitPromise = new Promise<boolean>((resolve) => {
        onExit = () => resolve(true);
        child.once("exit", onExit);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
    });
    try {
        return await Promise.race([exitPromise, timeoutPromise]);
    } finally {
        if (onExit !== undefined) child.off("exit", onExit);
        if (timer !== undefined) clearTimeout(timer);
    }
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
    try {
        child.stdin?.end();
    } catch {
        // Best-effort EOF on stdin.
    }
    if (await didChildExitWithin(child, MCODE_GRACEFUL_EXIT_MS)) return;
    signalProcessTree(child, "SIGTERM");
    if (await didChildExitWithin(child, MCODE_SIGTERM_GRACE_MS)) return;
    signalProcessTree(child, "SIGKILL");
    if (!(await didChildExitWithin(child, MCODE_SIGTERM_GRACE_MS))) {
        throw new Error("MiniMax Code ACP model-discovery process did not exit after termination.");
    }
}

/**
Discover the authoritative native MiniMax model catalogue by running a bounded
`mcode acp` `initialize` + `session/new` probe against the managed profile.
Never sends a prompt and never exposes credentials.
*/
export async function discoverMiniMaxModels(
    environment: NodeJS.ProcessEnv = process.env,
    parentSignal?: AbortSignal
): Promise<readonly ProviderModelDiscoveryItem[]> {
    parentSignal?.throwIfAborted();
    const executor = findAcpExecutor("mcode", environment);
    if (!executor) {
        throw new Error("MiniMax Code (mcode) is not installed for model discovery.");
    }
    const probeCwd = mkdtempSync(path.join(tmpdir(), "autodev-mcode-discovery-"));
    const probeEnvironment = mcodeDiscoveryEnvironment(environment);
    const child = spawn(executor.program, [...executor.programArgs, "acp"], {
        cwd: probeCwd,
        env: probeEnvironment,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32"
    });
    // Drain stderr so the child cannot block on a full pipe; never surface raw stderr.
    child.stderr?.resume();

    const processAbort = new AbortController();
    let didSpawnFail = false;
    let didExitEarly = false;
    child.once("error", () => {
        didSpawnFail = true;
        processAbort.abort(new Error("MiniMax Code (mcode) could not be started for model discovery."));
    });
    child.once("exit", () => {
        didExitEarly = true;
        processAbort.abort(new Error("MiniMax Code ACP exited before advertising its model catalog."));
    });

    const timeoutSignal = AbortSignal.timeout(MCODE_ACP_DISCOVERY_TIMEOUT_MS);
    const signals: AbortSignal[] = [timeoutSignal, processAbort.signal];
    if (parentSignal !== undefined) signals.push(parentSignal);
    const probeSignal = AbortSignal.any(signals);
    const requestOptions = {
        cancellationSignal: probeSignal,
        stopWaitingOnCancel: true
    } as const;

    // Named in the failure, because the provider's own text is never published.
    let stage: "initialize" | "session/new" = "initialize";
    try {
        if (!child.stdin || !child.stdout) {
            throw new Error("MiniMax Code ACP did not open stdio pipes.");
        }
        const client = new ClientApp({ name: "autodev-minimax-model-discovery" });
        const connection = client.connect(
            ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>)
        );
        await connection.agent.request(
            AGENT_METHODS.initialize,
            {
                protocolVersion: PROTOCOL_VERSION,
                clientCapabilities: {}
            },
            requestOptions
        );
        probeSignal.throwIfAborted();
        stage = "session/new";
        const session = await connection.agent.request(
            AGENT_METHODS.session_new,
            {
                cwd: probeCwd,
                mcpServers: []
            },
            requestOptions
        );
        probeSignal.throwIfAborted();
        return parseMcodeAdvertisedModels(session.configOptions);
    } catch (error) {
        if (parentSignal?.aborted) throw error;
        if (didSpawnFail) throw new Error("MiniMax Code (mcode) could not be started for model discovery.", { cause: error });
        if (timeoutSignal.aborted) throw new Error(`MiniMax Code ACP model discovery timed out at ${stage}.`, { cause: error });
        if (error instanceof RequestError && MCODE_AUTH_ERROR_PATTERN.test(error.message)) {
            throw new ProviderSignInRequiredError("MiniMax Code requires sign-in (run mcode login in the managed profile).");
        }
        if (error instanceof RequestError) {
            throw new Error(`MiniMax Code ACP refused ${stage} during model discovery (error ${String(error.code)}).`, { cause: error });
        }
        if (didExitEarly) throw new Error(`MiniMax Code ACP exited at ${stage}, before advertising its model catalog.`, { cause: error });
        if (error instanceof Error && error.message.startsWith("MiniMax Code ACP")) throw error;
        // The pipe can close before the exit is observed, so this is what a
        // process that died looks like from the protocol side.
        throw new Error(`MiniMax Code ACP closed its connection at ${stage}, before advertising its model catalog.`, { cause: error });
    } finally {
        try {
            await terminateProcessTree(child);
        } finally {
            rmSync(probeCwd, { recursive: true, force: true });
        }
    }
}

export function minimaxModelAdapter(environment: NodeJS.ProcessEnv = process.env): ProviderModelDiscoveryAdapter {
    return {
        source: "mcode acp session/new",
        exhaustive: true,
        discover: (signal) => discoverMiniMaxModels(environment, signal)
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
    const baseUrl =
        operatorEndpoint?.baseUrl ??
        serviceEndpointOrigin(
            resolveServiceHost(source.host, "127.0.0.1", "OPENCLI_PROXY_HOST"),
            resolveServicePort(source.port, { kind: "client-address", name: "OPENCLI_PROXY_PORT", fallback: 4004 })
        );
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
    const host = resolveServiceHost(environment.OPENCLI_PROXY_HOST?.trim(), "127.0.0.1", "OPENCLI_PROXY_HOST");
    const port = resolveServicePort(environment.OPENCLI_PROXY_PORT?.trim(), {
        kind: "client-address",
        name: "OPENCLI_PROXY_PORT",
        fallback: 4004
    });
    return {
        label: provider,
        host,
        port: String(port),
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
function parseProviderAccountModelList(
    payload: unknown,
    provider: "Claude" | "Codex",
    modelListField: "data" | "models",
    modelIdField: "id" | "slug",
    shouldIncludeModel?: (entry: Record<string, unknown>) => boolean
): readonly ProviderModelDiscoveryItem[] {
    const entries = isRecord(payload) ? payload[modelListField] : undefined;
    if (!Array.isArray(entries) || entries.length > MAX_DISCOVERED_MODELS) {
        throw new Error(`${provider} model-list response did not contain a bounded models array.`);
    }

    const seen = new Set<string>();
    return entries.flatMap((entry) => {
        if (!isRecord(entry)) {
            throw new Error(`${provider} model-list response contained an invalid entry.`);
        }
        const id = entry[modelIdField];
        const displayName = entry.display_name;
        if (
            typeof id !== "string" ||
            !MODEL_ID_PATTERN.test(id) ||
            seen.has(id) ||
            (displayName !== undefined && (typeof displayName !== "string" || displayName.length > DISPLAY_NAME_LIMIT))
        ) {
            throw new Error(`${provider} model-list response contained an invalid or duplicate model ID.`);
        }
        seen.add(id);
        if (shouldIncludeModel && !shouldIncludeModel(entry)) return [];
        return {
            id,
            displayName: typeof displayName === "string" ? displayName : null
        };
    });
}

export function parseAnthropicModelList(payload: unknown): readonly ProviderModelDiscoveryItem[] {
    return parseProviderAccountModelList(payload, "Claude", "data", "id");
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
    return parseProviderAccountModelList(payload, "Codex", "models", "slug", (entry) => {
        // The account marks the models it keeps out of a model picker
        // (`visibility: "hide"`) and the ones it does not serve through the
        // API. Those are platform-internal models -- a reserved capacity pool,
        // the automatic reviewer -- and offering them as role assignments would
        // be offering a choice the provider itself does not offer.
        return entry.visibility === "list" && entry.supported_in_api !== false;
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
    private readonly refreshLoop: ProviderRefreshLoop;
    private readonly retryBaseMs: number;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryBackoff: IBackoff<unknown> | null = null;
    private refreshInFlight: Promise<void> | null = null;
    private readonly cancellation = new AbortController();
    private readonly probes = new Set<Promise<number>>();

    constructor(options: ProviderModelDiscoveryOptions = {}) {
        this.providerIds = options.providerIds ?? (() => ROUTING_POLICY.providerIds());
        this.adapters = options.adapters ?? defaultAdapters();
        this.now = options.now ?? (() => new Date());
        this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
        this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
        this.onSnapshotChanged = options.onSnapshotChanged;
        this.onSignIn = options.onSignIn;
        this.refreshLoop = new ProviderRefreshLoop(() => this.refresh(), this.refreshIntervalMs);
        this.restoreStates();
    }

    /**
  Begin from each provider's declaration or last saved listing.
  */
    private restoreStates(): void {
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
        if (unconfirmed === 0 || this.refreshLoop.isStopped) {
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
    private async refreshProviders(signal: AbortSignal, providers?: readonly string[], isOperatorRequested?: boolean): Promise<number> {
        const probe = this.probeProviders(signal, providers, isOperatorRequested);
        this.probes.add(probe);
        try {
            return await probe;
        } finally {
            this.probes.delete(probe);
        }
    }

    private async probeProviders(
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
                    if (this.refreshLoop.isStopped || signal.aborted) return;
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
                    if (this.refreshLoop.isStopped || signal.aborted) return;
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
                discovery: this.states.get(provider) ?? unavailable(null, null, "This provider has not been asked for its models yet.")
            }))
        };
    }

    /**
  Begin refreshing. A worker builds this service before the ingress hands it
  the saved listings, so they are read again here: a first listing that fails
  then leaves a provider's last models stale instead of leaving it none.
  */
    start(): void {
        if (this.refreshLoop.isStopped) return;
        this.restoreStates();
        this.refreshLoop.start();
    }

    stop(): void {
        this.refreshLoop.stop();
        if (this.retryTimer !== null) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.cancellation.abort();
        for (const provider of this.providerIds()) {
            ROUTING_POLICY.setDiscoveredProviderModels(provider, [], { status: "unavailable" });
        }
    }

    /**
    Wait for the probes a stopped service cancelled, so a provider CLI and its
    working directory are gone before this process is.
    */
    async settled(): Promise<void> {
        await didSettleWithin(Promise.allSettled(this.probes), DISCOVERY_SETTLE_MS);
    }

    refresh(): Promise<void> {
        if (this.refreshLoop.isStopped) return Promise.resolve();
        if (this.refreshInFlight) return this.refreshInFlight;
        this.refreshInFlight = (async () => {
            try {
                const unconfirmed = await this.refreshProviders(this.cancellation.signal);
                await this.scheduleRetry(unconfirmed);
            } finally {
                this.refreshInFlight = null;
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
        if (this.refreshLoop.isStopped) return null;
        const state = this.states.get(provider);
        if (state?.status === "declared") return state;
        if (!Object.hasOwn(this.adapters, provider)) return null;
        await this.refreshProviders(AbortSignal.any([this.cancellation.signal, AbortSignal.timeout(ANTIGRAVITY_CLI_TIMEOUT_MS)]), [provider], true);
        return this.states.get(provider) ?? null;
    }
}

export function createProviderModelDiscoveryService(options: ProviderModelDiscoveryOptions = {}): ProviderModelDiscoveryService {
    return new ProviderModelDiscoveryService(options);
}
