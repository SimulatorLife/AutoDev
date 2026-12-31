/**
Whether a provider's transport can run an agent turn on a model.
*/

import { type AntigravityProvider, type ControlApiDiscoveredProviderModel, isRecord } from "@simulatorlife/autodev-core";

import { providerCatalogModels } from "./model-catalog.ts";
import {
    ANTIGRAVITY_GEMINI_MODEL_PATTERN,
    COPILOT_DECLARED_MODEL_IDS,
    COPILOT_DEFAULT_MODEL,
    isEmbeddingModel,
    OPENCLI_PROVIDER_SITES,
    opencliModel,
    PROVIDER_MODEL_ID_PATTERN
} from "./provider-model-ids.ts";

/**
The smallest context window an agent turn fits in. The smallest request an
agent CLI sends, MiniMax Code's trimmed profile with a role prompt and no MCP
servers, is about 30 KB, near 7,600 tokens, before any tool result.
*/
const MINIMUM_AGENT_CONTEXT_TOKENS = 8192;

/**
The context window the provider's catalogue states for a model, or null.
*/
function catalogContextWindow(provider: string, model: string): number | null {
    const raw = providerCatalogModels(provider).find((entry) => entry.slug === model)?.raw;
    return isRecord(raw) && typeof raw.context_window === "number" ? raw.context_window : null;
}

function antigravityRouteability(provider: AntigravityProvider, modelId: string): ControlApiDiscoveredProviderModel["routeability"] {
    const isGemini = ANTIGRAVITY_GEMINI_MODEL_PATTERN.test(modelId);
    if (provider === "antigravity-gemini") {
        return isGemini
            ? { status: "supported" }
            : { status: "unsupported", reason: "Non-Gemini Antigravity models belong to the antigravity-claude-gpt route." };
    }
    return isGemini
        ? { status: "unsupported", reason: "Gemini Antigravity models belong to the antigravity-gemini route." }
        : { status: "supported" };
}

/**
Adapter-owned capability and transport routeability check for an explicit
`(provider, modelId)` pair.

Static provider configuration (`config/providers.jsonc`) carries no model
regexes: freshly discovered model IDs from any provider's own discovery adapter
must not fail merely because the model name is new. Only genuine transport or
capability invariants live here:
- Shared Antigravity partition (`antigravity-gemini` vs `antigravity-claude-gpt`)
- Embedding model exclusions (embeddings cannot serve chat)
- Models whose catalogued context window cannot hold an agent's instructions
- Copilot declared model set (upstream limitation: Copilot CLI exposes no
  machine-readable model listing)
- OpenCLI shared-bridge site prefixes (`opencli-chatgpt-*`, `opencli-gemini-*`)
*/
export function providerModelRouteability(provider: string, modelId: string): ControlApiDiscoveredProviderModel["routeability"] {
    const normalizedProvider = provider.trim().toLowerCase();
    const trimmedModel = modelId.trim();
    if (!trimmedModel || trimmedModel !== modelId || !PROVIDER_MODEL_ID_PATTERN.test(trimmedModel)) {
        return {
            status: "unsupported",
            reason: "Model ID is empty or contains invalid characters."
        };
    }
    if (isEmbeddingModel(trimmedModel)) {
        return { status: "unsupported", reason: "Embedding models cannot serve chat turns." };
    }
    const contextWindow = catalogContextWindow(normalizedProvider, trimmedModel);
    if (contextWindow !== null && contextWindow < MINIMUM_AGENT_CONTEXT_TOKENS) {
        return {
            status: "unsupported",
            reason: `Its ${contextWindow.toLocaleString("en-US")}-token context window is too small for an agent's instructions and tools.`
        };
    }
    if (normalizedProvider === "antigravity-gemini" || normalizedProvider === "antigravity-claude-gpt") {
        return antigravityRouteability(normalizedProvider, trimmedModel);
    }
    if (normalizedProvider === "copilot") {
        // Upstream limitation: GitHub Copilot CLI does not expose a
        // machine-readable model listing, so routeability is bounded to the
        // documented --model declaration plus the native default alias.
        return trimmedModel === COPILOT_DEFAULT_MODEL || COPILOT_DECLARED_MODEL_IDS.has(trimmedModel)
            ? { status: "supported" }
            : {
                  status: "unsupported",
                  reason: "Copilot CLI exposes no model listing; only declared Copilot models or the default alias are routable."
              };
    }
    if (Object.hasOwn(OPENCLI_PROVIDER_SITES, normalizedProvider)) {
        return opencliModel(trimmedModel)?.provider === normalizedProvider
            ? { status: "supported" }
            : {
                  status: "unsupported",
                  reason: `OpenCLI route '${normalizedProvider}' requires a '${normalizedProvider}-' qualified model ID.`
              };
    }
    return { status: "supported" };
}

export function canProviderRouteModel(provider: string, modelId: string): boolean {
    return providerModelRouteability(provider, modelId).status === "supported";
}
