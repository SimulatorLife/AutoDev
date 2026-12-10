/**
Model-API providers and the agent CLIs that host them.

Most AutoDev providers ship their own agent harness: the provider's CLI runs
the turn and AutoDev drives it over ACP. A model-API provider ships only a
model API (Lattice, for one, serves an OpenAI-compatible chat API). Its turns
run in a *host*: an agent CLI that speaks the provider's API protocol and
takes the provider as a custom endpoint. The routing configuration declares
which protocol a model-API provider speaks and the token budget its models
accept; the operator chooses which registered host runs it; the host's own
executor adapter (for MiniMax Code, `runtime/src/platform/mcode-profile.ts`)
registers the provider and its discovered models with that CLI.

Adding a host is a `MODEL_API_HOSTS` entry plus that CLI's registration and
launch support; adding a model-API provider is a `modelApi` block on its
`config/providers.jsonc` entry.
*/

import type { AcpProviderId } from "./acp-executors.ts";

/**
The API protocols a model-API provider can speak.

`openai-chat` is OpenAI's Chat Completions API (`POST /chat/completions`,
`GET /models`), with streamed tool calls.
*/
export const MODEL_API_PROTOCOLS = ["openai-chat"] as const;

export type ModelApiProtocol = (typeof MODEL_API_PROTOCOLS)[number];

/**
The token budget a model accepts: the prompt it can take (`context`) and the
completion it can be asked for (`output`). A host sizes its requests from
these, so a provider that refuses an over-budget request (Lattice reserves the
full requested output before dispatch) is never sent one.
*/
export interface ModelApiLimits {
    readonly context: number;
    readonly output: number;
}

/**
A provider's `modelApi` declaration: the protocol it speaks and the default
token budget of its models. A model the provider's catalogue describes may
narrow the budget for itself.
*/
export interface ModelApiSpec {
    readonly api: ModelApiProtocol;
    readonly limits: ModelApiLimits;
}

/**
An agent CLI that can host model-API providers.
*/
export interface ModelApiHost {
    /**
  Stable identifier, persisted as the operator's choice.
  */
    readonly id: string;
    readonly label: string;
    /**
  The ACP executor that runs a hosted turn.
  */
    readonly executor: AcpProviderId;
    readonly apis: readonly ModelApiProtocol[];
}

/**
Every registered host, in the order a provider falls back to when the
operator has not chosen one.
*/
export const MODEL_API_HOSTS: readonly ModelApiHost[] = Object.freeze([
    Object.freeze({ id: "mcode", label: "MiniMax Code", executor: "mcode", apis: Object.freeze(["openai-chat"] as const) })
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveTokenCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isModelApiProtocol(value: unknown): value is ModelApiProtocol {
    return typeof value === "string" && (MODEL_API_PROTOCOLS as readonly string[]).includes(value);
}

/**
Validate a provider's `modelApi` declaration. Throws with the provider named
so a malformed registry fails loudly at load.
*/
export function parseModelApiSpec(provider: string, raw: unknown): ModelApiSpec {
    if (!isRecord(raw)) throw new Error(`Provider registry entry '${provider}' modelApi must be an object.`);
    for (const key of Object.keys(raw)) {
        if (key !== "api" && key !== "limits") throw new Error(`Provider registry entry '${provider}' modelApi has unknown key '${key}'.`);
    }
    if (!isModelApiProtocol(raw.api)) {
        throw new Error(`Provider registry entry '${provider}' modelApi.api must be one of: ${MODEL_API_PROTOCOLS.join(", ")}.`);
    }
    const limits = raw.limits;
    if (!isRecord(limits) || !isPositiveTokenCount(limits.context) || !isPositiveTokenCount(limits.output)) {
        throw new Error(`Provider registry entry '${provider}' modelApi.limits must name positive integer 'context' and 'output' token counts.`);
    }
    for (const key of Object.keys(limits)) {
        if (key !== "context" && key !== "output") throw new Error(`Provider registry entry '${provider}' modelApi.limits has unknown key '${key}'.`);
    }
    return { api: raw.api, limits: { context: limits.context, output: limits.output } };
}

/**
The token budget a catalogue entry declares for one model, falling back to
the provider's default for whatever it leaves out. Catalogue entries use the
catalogue's snake_case fields `context_window` and `max_output_tokens`.
*/
export function modelApiLimitsFor(defaults: ModelApiLimits, catalogEntry: unknown): ModelApiLimits {
    if (!isRecord(catalogEntry)) return defaults;
    return {
        context: isPositiveTokenCount(catalogEntry.context_window) ? catalogEntry.context_window : defaults.context,
        output: isPositiveTokenCount(catalogEntry.max_output_tokens) ? catalogEntry.max_output_tokens : defaults.output
    };
}

/**
The registered hosts that speak `api`.
*/
export function modelApiHostsFor(api: ModelApiProtocol): readonly ModelApiHost[] {
    return MODEL_API_HOSTS.filter((host) => host.apis.includes(api));
}

export function findModelApiHost(id: unknown): ModelApiHost | null {
    return typeof id === "string" ? (MODEL_API_HOSTS.find((host) => host.id === id) ?? null) : null;
}

/**
The host that runs a provider speaking `api`: the operator's choice when it
names a registered host that speaks the protocol, otherwise the first such
host. Null only when no registered host speaks the protocol.
*/
export function resolveModelApiHost(api: ModelApiProtocol, preferred: string | null | undefined): ModelApiHost | null {
    const candidates = modelApiHostsFor(api);
    return candidates.find((host) => host.id === preferred) ?? candidates[0] ?? null;
}
