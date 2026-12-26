/**
Adapter-owned model identity and transport routeability rules.

The static provider registry (`config/providers.jsonc`) holds only connection
and operator metadata (never static model lists or regexes). Model routeability
and shared-transport partitioning live here so the router and discovery
adapters agree on them without configuration-file edits when models are
released, renamed, or retired.

Claude Opus and Sonnet are served by two providers: the Claude subscription
bridge and the Antigravity (`agy`) CLI. Their ids never collide because each
side has its own naming convention. Anthropic ids are lowercase,
hyphen-separated and carry no reasoning suffix (`claude-opus-5-5`); agy
encodes reasoning depth in the id itself, exactly as `agy models` lists it
(`claude-opus-5-5-high`, `claude-sonnet-5-5-medium`). An effort-suffixed
Claude id therefore belongs to Antigravity and every other Claude id to the
Claude bridge, so a model id alone names its provider whatever the route
order. The same holds for GPT: agy's open-weight GPT ids are
`gpt-oss-<size>-<effort>` and Codex never serves a `gpt-oss-` id, so the
Codex pattern excludes that prefix.

The one Antigravity service (the `agy` CLI behind its bridge on :4002) has
separate AutoDev routes for its Gemini and effort-suffixed Claude/GPT-OSS
model families, matching its two quota pools. These route ids are not quota identities:
quota-axi reports the service as `agy`; the Console shows that shared usage
beneath each matching route while leaving the report identity unchanged.
*/

import { ANTIGRAVITY_PROVIDERS, type AntigravityProvider, type ControlApiDiscoveredProviderModel } from "@simulatorlife/autodev-core";

const CLAUDE_MODEL_FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;

/**
The family alias Claude serves a versioned model under (`claude-sonnet-5-5`
is `sonnet`), or null for an id outside the Claude families. Claude ACP's
model option and the Claude subscription catalog name a family by its alias
rather than by a versioned id. The alias always runs the family's newest
version, so it identifies a listing and never stands in for an allocated id.
*/
const LINE_SEPARATOR = "\u{2028}";
const PARAGRAPH_SEPARATOR = "\u{2029}";

export function claudeModelAlias(model: string): (typeof CLAUDE_MODEL_FAMILIES)[number] | null {
    for (const alias of CLAUDE_MODEL_FAMILIES) {
        const family = `claude-${alias}`;
        if (model === family) return alias;
        const suffix = model.slice(family.length);
        if (!model.startsWith(family)) continue;
        const hasSupportedSeparatorPrefix = suffix.startsWith("-") || suffix.startsWith("@");
        const hasLineTerminator =
            suffix.includes("\r") || suffix.includes("\n") || suffix.includes(LINE_SEPARATOR) || suffix.includes(PARAGRAPH_SEPARATOR);
        if (hasSupportedSeparatorPrefix && !hasLineTerminator) return alias;
    }
    return null;
}

/**
Syntactic bound on any provider-qualified model ID: non-empty, no `/`,
so `<provider>/<model>` keys remain unambiguous.
*/
export const PROVIDER_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;

/**
agy's Gemini ids (`gemini-3.8-flash-medium`, `gemini-pro-orchestrator-argon`).
*/
export const ANTIGRAVITY_GEMINI_MODEL_PATTERN = /^gemini-[A-Za-z0-9][A-Za-z0-9._-]*$/i;

/**
agy's effort-suffixed Claude and GPT-OSS ids.
*/
export const ANTIGRAVITY_CLAUDE_GPT_MODEL_PATTERN = /^(?:claude-[a-z0-9-]*[a-z0-9]|gpt-oss-[a-z0-9-]*[a-z0-9])-(?:low|medium|high)$/;

/**
The model ids each Antigravity provider serves. Core owns the provider ids
(`ANTIGRAVITY_PROVIDERS`), because the Console shares them.
*/
export const ANTIGRAVITY_PROVIDER_PATTERNS: Readonly<Record<AntigravityProvider, RegExp>> = Object.freeze({
    "antigravity-gemini": ANTIGRAVITY_GEMINI_MODEL_PATTERN,
    "antigravity-claude-gpt": ANTIGRAVITY_CLAUDE_GPT_MODEL_PATTERN
});

/**
Partition a model ID returned by `agy models` into its Antigravity quota-pool
provider. Gemini IDs belong to `antigravity-gemini`; all other `agy` models
belong to `antigravity-claude-gpt` so newly released non-Gemini `agy` models
work automatically without regex updates.
*/
export function antigravityPartitionForDiscoveredModel(model: string): AntigravityProvider {
    return ANTIGRAVITY_GEMINI_MODEL_PATTERN.test(model) ? "antigravity-gemini" : "antigravity-claude-gpt";
}

/**
The Antigravity provider that owns an agy model id, or null.
*/
export function antigravityProvider(model: unknown): AntigravityProvider | null {
    if (typeof model !== "string") return null;
    for (const provider of ANTIGRAVITY_PROVIDERS) if (ANTIGRAVITY_PROVIDER_PATTERNS[provider].test(model)) return provider;
    return null;
}

/**
Codex's own ids. `gpt-oss-` ids belong to Antigravity.
*/
export const CODEX_MODEL_PATTERN = /^(gpt-(?!oss-)[A-Za-z0-9][A-Za-z0-9.-]*|o[1-9][A-Za-z0-9.-]*|codex-[A-Za-z0-9][A-Za-z0-9.-]*)$/;

/**
AutoDev's route alias for Copilot's native default selection.
*/
export const COPILOT_DEFAULT_MODEL = "copilot";

/**
GitHub's documented --model IDs, excluding the automatic selector.
*/
export const COPILOT_MODEL_DECLARATION_SOURCE =
    "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#supported-models";
export const COPILOT_DECLARED_MODEL_IDS: ReadonlySet<string> = new Set([
    "claude-sonnet-5.5",
    "gpt-5.4",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-6-luna",
    "claude-opus-5.5",
    "claude-haiku-5.5",
    "claude-haiku-4.5",
    "gpt-5.3-codex",
    "gemini-3.7-flash",
    "gemini-3.8-flash",
    "gemini-4-hydrogen"
]);

/**
Claude family aliases and Anthropic's lowercase, hyphen-separated ids --
never `claude-opus-5.5`, and never an agy effort-suffixed id.
*/
export const CLAUDE_MODEL_PATTERN = /^(sonnet|opus|haiku|claude-(?![a-z0-9-]*-(?:low|medium|high)$)[a-z0-9-]*[a-z0-9])$/;

/**
Every MiniMax model id, in MiniMax's own casing (`MiniMax-M3`, `MiniMax-M3.1-Flash`).
*/
export const MINIMAX_MODEL_PATTERN = /^MiniMax-[A-Za-z0-9][A-Za-z0-9.-]*$/;

/**
An embedding model's id (`embeddings-gemma2-multimodal`,
`text-embedding-3-small`). Model APIs list embedding models beside chat
models on `GET /models`; an embedding model answers embeddings, not chat, so
it can never serve a turn.
*/
const EMBEDDING_MODEL_PATTERN = /(?:^|[-_.])embeddings?(?:$|[-_.])/iu;

export function isEmbeddingModel(model: string): boolean {
    return EMBEDDING_MODEL_PATTERN.test(model);
}

/**
Whether a lifecycle request names a model served by the given provider.
Preserve each provider's request normalization independently of routing.
*/
export function isProviderRequestModel(input: string, provider: "antigravity" | "claude" | "minimax"): boolean {
    try {
        const request: unknown = JSON.parse(input);
        if (!request || typeof request !== "object" || Array.isArray(request)) return false;
        const model = (request as Record<string, unknown>).model;
        if (typeof model !== "string") return false;

        if (provider === "antigravity") return antigravityProvider(model.trim().toLowerCase()) !== null;
        if (provider === "claude") return CLAUDE_MODEL_PATTERN.test(model.trim());
        return MINIMAX_MODEL_PATTERN.test(model);
    } catch {
        return false;
    }
}

/**
The web chat sites the opencli bridge serves, each as its own provider.

opencli drives a site's own web chat through the user's signed-in browser.
Each site is a provider (`opencli-chatgpt`, `opencli-gemini`) with the
models that site offers, so the Console assigns a site model per role like
any other provider's. A model id is `<provider>-<site model>`:
`opencli-chatgpt-advanced` asks ChatGPT at its Advanced level and
`opencli-gemini-3.1-pro` asks Gemini's 3.1 Pro. The prefix keeps every id
distinct from the other providers' (an Antigravity id is `gemini-...`).
Both providers are served by the one bridge (`runtime/src/providers/
opencli.ts`), whose site registry must cover each site.
*/
export const OPENCLI_PROVIDER_SITES = Object.freeze({
    "opencli-chatgpt": "chatgpt",
    "opencli-gemini": "gemini"
} as const);

export type OpencliProvider = keyof typeof OPENCLI_PROVIDER_SITES;
export type OpencliSite = (typeof OPENCLI_PROVIDER_SITES)[OpencliProvider];

export const OPENCLI_PROVIDERS = Object.keys(OPENCLI_PROVIDER_SITES) as OpencliProvider[];

export const OPENCLI_SITES = Object.values(OPENCLI_PROVIDER_SITES) as OpencliSite[];

/**
An opencli site's own model name: alphanumeric, dots, underscores, and dashes.
*/
const SITE_MODEL = "[A-Za-z0-9][A-Za-z0-9._-]*";

/**
`opencli-chatgpt-<level>`: a ChatGPT model or intelligence level.
*/
export const OPENCLI_CHATGPT_MODEL_PATTERN = new RegExp(`^opencli-chatgpt-${SITE_MODEL}$`);

/**
`opencli-gemini-<model>`: a model `opencli gemini models` lists.
*/
export const OPENCLI_GEMINI_MODEL_PATTERN = new RegExp(`^opencli-gemini-${SITE_MODEL}$`);

export interface OpencliModel {
    readonly provider: OpencliProvider;
    readonly site: OpencliSite;
    /**
  The site's own model name, as opencli takes it (`3.1-pro`, `advanced`).
  */
    readonly siteModel: string;
}

/**
The provider, site and site model an opencli model id names, or null.
*/
export function opencliModel(model: unknown): OpencliModel | null {
    if (typeof model !== "string") return null;
    for (const provider of OPENCLI_PROVIDERS) {
        const prefix = `${provider}-`;
        if (model.startsWith(prefix) && new RegExp(`^${SITE_MODEL}$`).test(model.slice(prefix.length)))
            return {
                provider,
                site: OPENCLI_PROVIDER_SITES[provider],
                siteModel: model.slice(prefix.length)
            };
    }
    return null;
}

/**
The model id for a site model of an opencli provider.
*/
export function opencliModelId(provider: OpencliProvider, siteModel: string): string {
    return `${provider}-${siteModel}`;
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
- Copilot declared model set (upstream limitation: Copilot CLI exposes no
  machine-readable model listing)
- OpenCLI shared-bridge site prefixes (`opencli-chatgpt-*`, `opencli-gemini-*`)
*/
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
