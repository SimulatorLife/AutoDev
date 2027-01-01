import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runParameterizedClickHouseStatement } from "../clickhouse/clickhouse-client.ts";
import { type OpenLitClickHouseOptions, resolveOpenLitClickHouseConnection } from "./clickhouse-config.ts";

export interface ProviderCatalogEntry {
    readonly providerId: string;
    readonly displayName: string;
    readonly description: string;
    readonly requiresVault: boolean;
    readonly configSchema: Record<string, unknown>;
    readonly isDefault: boolean;
}

/**
What a provider publishes for a million tokens, in USD. `cacheWrite` is 0 where
the provider bills a cache write as ordinary input.
*/
export interface TokenPrices {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
}

/**
A model AutoDev routes to. `prices` is null where no per-token price is known:
the sync stores no row for it, so its cost stays unknown. A row priced at zero
would say its attempts were free.
*/
export interface ModelCatalogEntry {
    readonly provider: string;
    readonly modelId: string;
    readonly displayName: string;
    readonly modelType: "chat" | "completion" | "embedding";
    readonly contextWindow: number;
    readonly prices: TokenPrices | null;
    readonly capabilities: readonly string[];
    readonly isDefault: boolean;
}

export type SyncModelsOptions = OpenLitClickHouseOptions;

export interface SyncModelsResult {
    readonly totalProviders: number;
    readonly totalModels: number;
    readonly providersInserted: readonly string[];
    readonly providersUnchanged: readonly string[];
    readonly modelsInserted: readonly string[];
    readonly modelsUpdated: readonly string[];
    /**
    The models whose stored rows were removed because no price is known.
    */
    readonly modelsUnpriced: readonly string[];
    readonly modelsUnchanged: readonly string[];
}

const DEFAULT_CONFIG_SCHEMA = {
    temperature: {
        min: 0,
        max: 2,
        step: 0.1,
        default: 1,
        description: "Sampling temperature"
    },
    maxTokens: {
        min: 1,
        max: 16_000,
        step: 1,
        default: 2000,
        description: "Maximum tokens to generate"
    },
    topP: {
        min: 0,
        max: 1,
        step: 0.1,
        default: 1,
        description: "Nucleus sampling threshold"
    }
};

/**
The opencli providers, one per signed-in web chat.
*/
const OPENCLI_CHATGPT = "opencli-chatgpt";
const OPENCLI_GEMINI = "opencli-gemini";

/**
The Antigravity providers, one per agy subscription quota.
*/
const ANTIGRAVITY_GEMINI = "antigravity-gemini";
const ANTIGRAVITY_CLAUDE_GPT = "antigravity-claude-gpt";

/**
The Lattice models AutoDev routes to, with the model the provider serves by
default.
*/
const LATTICE_MODELS = [
    { id: "gemma-4-12b", displayName: "Gemma 4 12B", isDefault: true },
    { id: "nemotron-bolt-e2b", displayName: "Nemotron Bolt E2B", isDefault: false },
    { id: "sharp-spark-x2.5-4b", displayName: "Sharp Spark X2.5 4B", isDefault: false },
    { id: "lattice-auto", displayName: "Lattice Auto", isDefault: false }
] as const;

/**
Canonical AutoDev providers to register into OpenLIT.
*/
export function getAutoDevelopmentProviders(): ProviderCatalogEntry[] {
    return [
        {
            providerId: "claude",
            displayName: "Claude Code",
            description: "Anthropic Claude Code subscription and bridge models",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        // One provider per Antigravity subscription quota, all bridged through
        // the one Antigravity CLI.
        {
            providerId: ANTIGRAVITY_GEMINI,
            displayName: "Antigravity Gemini",
            description: "Google Gemini models bridged via Antigravity CLI",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: ANTIGRAVITY_CLAUDE_GPT,
            displayName: "Antigravity Claude & GPT-OSS",
            description: "Claude and GPT-OSS models bridged via Antigravity CLI",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: "minimax",
            displayName: "MiniMax",
            description: "MiniMax models bridged via local proxy",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: "copilot",
            displayName: "GitHub Copilot",
            description: "GitHub Copilot models bridged via Copilot CLI",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: OPENCLI_CHATGPT,
            displayName: "ChatGPT (opencli)",
            description: "ChatGPT web chat driven through opencli and the signed-in browser",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: OPENCLI_GEMINI,
            displayName: "Gemini (opencli)",
            description: "Gemini web chat driven through opencli and the signed-in browser",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: "lattice",
            displayName: "Lattice",
            description: "Lattice chat models, run in the host agent CLI chosen for this model-API provider",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: "codex",
            displayName: "OpenAI Codex",
            description: "OpenAI Codex models managed by AutoDev router",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        },
        {
            providerId: "autodev",
            displayName: "AutoDev Virtual Roles",
            description: "AutoDev role-based virtual agent router endpoints",
            requiresVault: false,
            configSchema: DEFAULT_CONFIG_SCHEMA,
            isDefault: true
        }
    ];
}

/**
List prices, each from the provider's own price page (read 2027-01-01):
Claude   https://platform.claude.com/docs/en/about-claude/pricing (5-minute cache writes)
OpenAI   https://developers.openai.com/api/docs/pricing (30-minute cache writes)
Google   https://aistudio.google.com/docs/pricing
MiniMax  https://platform.minimax.io/docs/guides/pricing-paygo

A turn's recorded tokens are the sum of its requests, so the size of any one
prompt is not known. Where a provider charges more for a long prompt, the
standard rate is used.
*/
const CLAUDE_OPUS: TokenPrices = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const CLAUDE_SONNET: TokenPrices = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const CLAUDE_HAIKU_5_5: TokenPrices = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const CLAUDE_HAIKU_4_5: TokenPrices = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
const CLAUDE_FABLE_5: TokenPrices = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
const CLAUDE_FABLE_5_1: TokenPrices = { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 };
const CLAUDE_FABLE_5_2: TokenPrices = { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 };
const MINIMAX_M3: TokenPrices = { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 };
const MINIMAX_M3_1_FLASH: TokenPrices = { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 };
// Lattice's published allowance rates are the same numeric token rates its
// cash rate card uses, so every model named here is priced at them.
const LATTICE: TokenPrices = { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 };

/**
The models the Claude CLI serves: the aliases it accepts, then the ids it
reports for what it served.
*/
const CLAUDE_MODELS = [
    { modelId: "sonnet", displayName: "Claude Sonnet", contextWindow: 1_000_000, prices: CLAUDE_SONNET, isDefault: true },
    { modelId: "opus", displayName: "Claude Opus", contextWindow: 1_000_000, prices: CLAUDE_OPUS },
    { modelId: "haiku", displayName: "Claude Haiku", contextWindow: 1_000_000, prices: CLAUDE_HAIKU_5_5 },
    { modelId: "claude-opus-5-6", displayName: "Claude Opus 5.6", contextWindow: 1_000_000, prices: CLAUDE_OPUS },
    { modelId: "claude-opus-5-5", displayName: "Claude Opus 5.5", contextWindow: 1_000_000, prices: CLAUDE_OPUS },
    { modelId: "claude-sonnet-5-6", displayName: "Claude Sonnet 5.6", contextWindow: 1_000_000, prices: CLAUDE_SONNET },
    { modelId: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", contextWindow: 1_000_000, prices: CLAUDE_SONNET },
    { modelId: "claude-haiku-5-5", displayName: "Claude Haiku 5.5", contextWindow: 1_000_000, prices: CLAUDE_HAIKU_5_5 },
    { modelId: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5", contextWindow: 200_000, prices: CLAUDE_HAIKU_4_5 },
    { modelId: "claude-fable-5-2", displayName: "Claude Fable 5.2", contextWindow: 1_000_000, prices: CLAUDE_FABLE_5_2 },
    { modelId: "claude-fable-5-1", displayName: "Claude Fable 5.1", contextWindow: 1_000_000, prices: CLAUDE_FABLE_5_1 },
    { modelId: "claude-fable-5", displayName: "Claude Fable 5", contextWindow: 1_000_000, prices: CLAUDE_FABLE_5 }
] as const;

const OPENAI_MODELS = [
    {
        modelId: "gpt-6-luna",
        displayName: "GPT-6 Luna",
        prices: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
        isDefault: true
    },
    { modelId: "gpt-5.6-terra", displayName: "GPT-5.6 Terra", prices: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 } },
    { modelId: "gpt-6-sol", displayName: "GPT-6 Sol", prices: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } }
] as const;

/**
The families agy serves. It encodes reasoning depth in the model id, so every
effort of a family is its own model at the family's prices.
*/
const GEMINI_FAMILIES = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", prices: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", prices: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 } },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", prices: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 } }
] as const;
const AGY_CLAUDE_FAMILIES = [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", prices: CLAUDE_OPUS },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", prices: CLAUDE_SONNET }
] as const;
const EFFORTS = [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" }
] as const;

/**
The signed-in web chats. They are subscriptions that report no tokens and
publish no per-token price.
*/
const OPENCLI_MODELS = [
    { provider: OPENCLI_CHATGPT, modelId: "opencli-chatgpt-fast", displayName: "ChatGPT Fast (opencli)" },
    { provider: OPENCLI_CHATGPT, modelId: "opencli-chatgpt-balanced", displayName: "ChatGPT Balanced (opencli)" },
    { provider: OPENCLI_CHATGPT, modelId: "opencli-chatgpt-advanced", displayName: "ChatGPT Advanced (opencli)" },
    { provider: OPENCLI_CHATGPT, modelId: "opencli-chatgpt-xhigh", displayName: "ChatGPT Very High (opencli)" },
    { provider: OPENCLI_CHATGPT, modelId: "opencli-chatgpt-pro", displayName: "ChatGPT Pro (opencli)" },
    { provider: OPENCLI_CHATGPT, modelId: "opencli-chatgpt-gpt-5.6-pro", displayName: "ChatGPT GPT-5.6 Pro (opencli)" },
    { provider: OPENCLI_GEMINI, modelId: "opencli-gemini-3.5-flash-lite", displayName: "Gemini 3.5 Flash Lite (opencli)" },
    { provider: OPENCLI_GEMINI, modelId: "opencli-gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen (opencli)" },
    { provider: OPENCLI_GEMINI, modelId: "opencli-gemini-3.1-pro", displayName: "Gemini 3.1 Pro (opencli)" },
    { provider: OPENCLI_GEMINI, modelId: "opencli-gemini-4-argon", displayName: "Gemini 4 Argon (opencli)" },
    { provider: OPENCLI_GEMINI, modelId: "opencli-gemini-4-carbon", displayName: "Gemini 4 Carbon (opencli)" }
] as const;

type ModelDetails = Pick<ModelCatalogEntry, "modelId" | "displayName" | "contextWindow" | "prices"> &
    Partial<Pick<ModelCatalogEntry, "capabilities" | "isDefault">>;

function chatModel(provider: string, details: ModelDetails): ModelCatalogEntry {
    return { provider, modelType: "chat", capabilities: ["chat", "tools", "reasoning"], isDefault: false, ...details };
}

function effortModels(
    provider: string,
    family: { readonly id: string; readonly name: string; readonly prices: TokenPrices | null },
    contextWindow: number
): ModelCatalogEntry[] {
    return EFFORTS.map((effort) =>
        chatModel(provider, {
            modelId: `${family.id}-${effort.id}`,
            displayName: `${family.name} (${effort.name})`,
            contextWindow,
            prices: family.prices
        })
    );
}

/**
Canonical AutoDev models and their list prices, registered into OpenLIT.

A trace can name the model's maker instead of the AutoDev provider that served
it, so the OpenAI, Google and Anthropic models are registered under both.
*/
export function getAutoDevelopmentModels(): ModelCatalogEntry[] {
    return [
        ...CLAUDE_MODELS.map((model) => chatModel("claude", model)),
        chatModel("anthropic", CLAUDE_MODELS[0]),
        ...["codex", "openai"].flatMap((provider) => OPENAI_MODELS.map((model) => chatModel(provider, { contextWindow: 1_000_000, ...model }))),
        ...[ANTIGRAVITY_GEMINI, "google"].flatMap((provider) => GEMINI_FAMILIES.flatMap((family) => effortModels(provider, family, 1_000_000))),
        ...[ANTIGRAVITY_CLAUDE_GPT, "anthropic"].flatMap((provider) =>
            AGY_CLAUDE_FAMILIES.flatMap((family) => effortModels(provider, family, 1_000_000))
        ),
        // Open-weight, with no Google price for serving it through Antigravity.
        ...effortModels(ANTIGRAVITY_CLAUDE_GPT, { id: "gpt-oss-120b", name: "GPT-OSS 120B", prices: null }, 131_072),
        chatModel("minimax", { modelId: "MiniMax-M3", displayName: "MiniMax-M3", contextWindow: 1_000_000, prices: MINIMAX_M3, isDefault: true }),
        chatModel("minimax", {
            modelId: "MiniMax-M3.1-Flash-Preview",
            displayName: "MiniMax-M3.1-Flash-Preview",
            contextWindow: 1_000_000,
            prices: null
        }),
        chatModel("minimax", {
            modelId: "MiniMax-M3.1-Flash",
            displayName: "MiniMax-M3.1-Flash",
            contextWindow: 1_000_000,
            prices: MINIMAX_M3_1_FLASH
        }),
        chatModel("minimax", { modelId: "MiniMax-M2.7", displayName: "MiniMax-M2.7", contextWindow: 1_000_000, prices: null }),
        // Lattice publishes no per-model context window; its models fail above
        // a ~16K-token prompt, the budget `config/providers.jsonc` declares.
        ...LATTICE_MODELS.map(({ id, ...model }) =>
            chatModel("lattice", { modelId: id, contextWindow: 16_384, prices: LATTICE, capabilities: ["chat", "tools"], ...model })
        ),
        // Copilot picks the model behind `auto` and bills it in its own units.
        chatModel("copilot", {
            modelId: "auto",
            displayName: "GitHub Copilot",
            contextWindow: 128_000,
            prices: null,
            capabilities: ["chat", "tools"],
            isDefault: true
        }),
        ...OPENCLI_MODELS.map(({ provider, ...model }) =>
            chatModel(provider, { contextWindow: 128_000, prices: null, capabilities: ["chat", "tools"], ...model })
        )
    ];
}

interface ExistingProviderRow {
    readonly provider_id: string;
}

interface ExistingModelRow {
    readonly provider: string;
    readonly model_id: string;
    readonly context_window: number;
    readonly input_price_per_m_token: number;
    readonly output_price_per_m_token: number;
    readonly cache_read_price_per_m_token: number;
    readonly cache_creation_price_per_m_token: number;
}

type PricedModel = ModelCatalogEntry & { readonly prices: TokenPrices };

function isPriced(model: ModelCatalogEntry): model is PricedModel {
    return model.prices !== null;
}

function modelKey(provider: string, modelId: string): string {
    return `${provider}::${modelId}`;
}

function isCurrentRow(row: ExistingModelRow, model: PricedModel): boolean {
    return (
        row.context_window === model.contextWindow &&
        row.input_price_per_m_token === model.prices.input &&
        row.output_price_per_m_token === model.prices.output &&
        row.cache_read_price_per_m_token === model.prices.cacheRead &&
        row.cache_creation_price_per_m_token === model.prices.cacheWrite
    );
}

/**
The provider and model tables have a protocol of their own: they are read as
`FORMAT JSONEachRow` and written as `application/x-ndjson` with no trailing
newline, which is what those tables expect. The request itself -- the URL,
the content type, the ceiling on how long it may wait, and the error raised
when ClickHouse says no -- still belongs to the shared client, so this
adapter supplies the query and the rows and nothing else.
*/
const PROVIDER_METADATA_TABLE = "openlit.openlit_provider_metadata";
const PROVIDER_MODELS_TABLE = "openlit.openlit_provider_models";
const NDJSON_CONTENT_TYPE = "application/x-ndjson";

async function fetchExistingProviders(endpoint: string): Promise<Set<string>> {
    const text = await runParameterizedClickHouseStatement(endpoint, `SELECT provider_id FROM ${PROVIDER_METADATA_TABLE} FORMAT JSONEachRow`);
    const set = new Set<string>();
    for (const line of text.trim().split("\n")) {
        if (!line) continue;
        try {
            const parsed = JSON.parse(line) as ExistingProviderRow;
            if (parsed.provider_id) set.add(parsed.provider_id);
        } catch {
            // ignore malformed lines
        }
    }
    return set;
}

async function fetchExistingModels(endpoint: string): Promise<Map<string, ExistingModelRow[]>> {
    const text = await runParameterizedClickHouseStatement(
        endpoint,
        `SELECT provider, model_id, context_window, input_price_per_m_token, output_price_per_m_token, cache_read_price_per_m_token, cache_creation_price_per_m_token FROM ${PROVIDER_MODELS_TABLE} FORMAT JSONEachRow`
    );
    const map = new Map<string, ExistingModelRow[]>();
    for (const line of text.trim().split("\n")) {
        if (!line) continue;
        try {
            const parsed = JSON.parse(line) as ExistingModelRow;
            if (parsed.provider && parsed.model_id) {
                const key = modelKey(parsed.provider, parsed.model_id);
                map.set(key, [...(map.get(key) ?? []), parsed]);
            }
        } catch {
            // ignore malformed lines
        }
    }
    return map;
}

async function insertProviders(endpoint: string, rows: readonly ProviderCatalogEntry[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString().slice(0, 19).replace("T", " ");
    const jsonLines = rows.map((r) =>
        JSON.stringify({
            provider_id: r.providerId,
            display_name: r.displayName,
            description: r.description,
            requires_vault: r.requiresVault ? 1 : 0,
            config_schema: JSON.stringify(r.configSchema),
            is_default: r.isDefault ? 1 : 0,
            created_at: now,
            updated_at: now
        })
    );

    await runParameterizedClickHouseStatement(
        endpoint,
        `INSERT INTO ${PROVIDER_METADATA_TABLE} FORMAT JSONEachRow`,
        {},
        { body: jsonLines.join("\n"), contentType: NDJSON_CONTENT_TYPE }
    );
}

async function insertModels(endpoint: string, rows: ReadonlyMap<string, PricedModel>): Promise<void> {
    if (rows.size === 0) return;
    const now = new Date().toISOString().slice(0, 19).replace("T", " ");
    const jsonLines = Array.from(rows, ([id, r]) =>
        JSON.stringify({
            id,
            provider: r.provider,
            model_id: r.modelId,
            display_name: r.displayName,
            model_type: r.modelType,
            context_window: r.contextWindow,
            input_price_per_m_token: r.prices.input,
            output_price_per_m_token: r.prices.output,
            cache_read_price_per_m_token: r.prices.cacheRead,
            cache_creation_price_per_m_token: r.prices.cacheWrite,
            capabilities: r.capabilities,
            is_default: r.isDefault ? 1 : 0,
            created_by_user_id: "",
            created_at: now,
            updated_at: now
        })
    );

    await runParameterizedClickHouseStatement(
        endpoint,
        `INSERT INTO ${PROVIDER_MODELS_TABLE} FORMAT JSONEachRow`,
        {},
        { body: jsonLines.join("\n"), contentType: NDJSON_CONTENT_TYPE }
    );
}

/**
Remove every row of the named models except the ones just written. It runs after
the insert, so a model that keeps a price is never without one.
*/
async function deleteSupersededModels(endpoint: string, keys: readonly string[], keptIds: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await runParameterizedClickHouseStatement(
        endpoint,
        `DELETE FROM ${PROVIDER_MODELS_TABLE} WHERE has({keys:Array(String)}, concat(provider, '::', model_id)) AND NOT has({keptIds:Array(String)}, toString(id))`,
        { keys, keptIds }
    );
}

export async function syncModelCatalogue(options: SyncModelsOptions = {}): Promise<SyncModelsResult> {
    const { endpoint } = resolveOpenLitClickHouseConnection(options);

    const providers = getAutoDevelopmentProviders();
    const models = getAutoDevelopmentModels();

    const [existingProviders, existingModels] = await Promise.all([fetchExistingProviders(endpoint), fetchExistingModels(endpoint)]);

    const providersToInsert: ProviderCatalogEntry[] = [];
    const providersInserted: string[] = [];
    const providersUnchanged: string[] = [];

    for (const p of providers) {
        if (existingProviders.has(p.providerId)) {
            providersUnchanged.push(p.providerId);
        } else {
            providersToInsert.push(p);
            providersInserted.push(p.providerId);
        }
    }

    const modelsToInsert = new Map<string, PricedModel>();
    const modelsInserted: string[] = [];
    const modelsUpdated: string[] = [];
    const modelsUnpriced: string[] = [];
    const modelsUnchanged: string[] = [];

    for (const model of models) {
        const key = modelKey(model.provider, model.modelId);
        const existing = existingModels.get(key) ?? [];
        if (!isPriced(model)) {
            (existing.length === 0 ? modelsUnchanged : modelsUnpriced).push(key);
        } else if (existing.length === 1 && isCurrentRow(existing[0]!, model)) {
            modelsUnchanged.push(key);
        } else {
            modelsToInsert.set(randomUUID(), model);
            (existing.length === 0 ? modelsInserted : modelsUpdated).push(key);
        }
    }

    await Promise.all([insertProviders(endpoint, providersToInsert), insertModels(endpoint, modelsToInsert)]);
    await deleteSupersededModels(endpoint, [...modelsUpdated, ...modelsUnpriced], modelsToInsert.keys().toArray());

    return {
        totalProviders: providers.length,
        totalModels: models.length,
        providersInserted,
        providersUnchanged,
        modelsInserted,
        modelsUpdated,
        modelsUnpriced,
        modelsUnchanged
    };
}

const invokedDirectly =
    process.argv[1] !== undefined &&
    (() => {
        try {
            return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
        } catch {
            return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
        }
    })();

async function runModelCatalogueCli(): Promise<void> {
    try {
        const result = await syncModelCatalogue();
        process.stdout.write(
            [
                `Synchronized ${result.totalProviders} providers and ${result.totalModels} models to AutoDev Console:`,
                `  Providers Inserted:  ${result.providersInserted.length}`,
                `  Providers Unchanged: ${result.providersUnchanged.length}`,
                `  Models Inserted:     ${result.modelsInserted.length}`,
                `  Models Updated:      ${result.modelsUpdated.length}`,
                `  Models Unpriced:     ${result.modelsUnpriced.length}`,
                `  Models Unchanged:    ${result.modelsUnchanged.length}`
            ].join("\n") + "\n"
        );
        process.exitCode = 0;
    } catch (error: unknown) {
        process.stderr.write(`Failed to sync AutoDev models to AutoDev Console: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}

if (invokedDirectly) {
    await runModelCatalogueCli();
}
