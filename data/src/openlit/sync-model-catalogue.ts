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

export interface ModelCatalogEntry {
    readonly provider: string;
    readonly modelId: string;
    readonly displayName: string;
    readonly modelType: "chat" | "completion" | "embedding";
    readonly contextWindow: number;
    readonly inputPricePerMToken: number;
    readonly outputPricePerMToken: number;
    readonly cacheReadPricePerMToken: number;
    readonly cacheCreationPricePerMToken: number;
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
    { id: "pylon-vega-gemma4", displayName: "Pylon Vega Gemma 4", isDefault: true },
    { id: "pylon-vega-gemma4-12b", displayName: "Pylon Vega Gemma 4 12B", isDefault: false },
    { id: "pylon-vega-gemma4-fast", displayName: "Pylon Vega Gemma 4 Fast", isDefault: false },
    { id: "pylon-vega-qwen35-9b", displayName: "Pylon Vega Qwen 3.5 9B", isDefault: false },
    { id: "pylon-vega-sharp-spark", displayName: "Pylon Vega Sharp Spark", isDefault: false },
    { id: "pylon-dsv41-flash-1017-maveros", displayName: "Pylon DSv4.1 Flash 1017 (Maveros)", isDefault: false },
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
            description: "Lattice chat models served through the local MiniMax Code executor",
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
Canonical AutoDev models and pricing to register into OpenLIT.
*/
export function getAutoDevelopmentModels(): ModelCatalogEntry[] {
    return [
        // Claude (Anthropic)
        {
            provider: "claude",
            modelId: "sonnet",
            displayName: "Claude Sonnet",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 3,
            outputPricePerMToken: 15,
            cacheReadPricePerMToken: 0.3,
            cacheCreationPricePerMToken: 3.75,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: true
        },
        {
            provider: "claude",
            modelId: "opus",
            displayName: "Claude Opus",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 15,
            outputPricePerMToken: 75,
            cacheReadPricePerMToken: 1.5,
            cacheCreationPricePerMToken: 18.75,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "claude",
            modelId: "haiku",
            displayName: "Claude Haiku",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0.8,
            outputPricePerMToken: 4,
            cacheReadPricePerMToken: 0.08,
            cacheCreationPricePerMToken: 1,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        // The models the Claude CLI names when it serves them. The reasoning
        // effort is not part of the name the CLI reports, so these carry the same
        // prices their effort-suffixed siblings do.
        {
            provider: "claude",
            modelId: "claude-opus-5-5",
            displayName: "Claude Opus 5.5",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 15,
            outputPricePerMToken: 75,
            cacheReadPricePerMToken: 1.5,
            cacheCreationPricePerMToken: 18.75,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "claude",
            modelId: "claude-sonnet-5-5",
            displayName: "Claude Sonnet 5.5",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 3,
            outputPricePerMToken: 15,
            cacheReadPricePerMToken: 0.3,
            cacheCreationPricePerMToken: 3.75,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },

        // Antigravity (Google)
        //
        // agy encodes reasoning depth in the model id, so each effort is its own
        // model and carries the family's prices. The family is generated rather
        // than written out one effort at a time: a variant written by hand is a
        // variant that can be left out, and a model the provider serves with no
        // price row is a model whose attempts the pricing cron skips, so its
        // traffic reads as though it cost nothing.
        ...(
            [
                {
                    family: "gemini-3.8-flash",
                    name: "Gemini 3.8 Flash",
                    input: 0.5,
                    output: 3,
                    cacheRead: 0.05
                }
            ] as const
        ).flatMap((entry) =>
            (["low", "medium", "high"] as const).map((effort) => ({
                provider: ANTIGRAVITY_GEMINI,
                modelId: `${entry.family}-${effort}`,
                displayName: `${entry.name} ${effort[0]!.toUpperCase()}${effort.slice(1)}`,
                modelType: "chat" as const,
                contextWindow: 1_000_000,
                inputPricePerMToken: entry.input,
                outputPricePerMToken: entry.output,
                cacheReadPricePerMToken: entry.cacheRead,
                cacheCreationPricePerMToken: 0,
                capabilities: ["chat", "tools", "reasoning"],
                isDefault: effort === "medium"
            }))
        ),
        {
            provider: ANTIGRAVITY_GEMINI,
            modelId: "gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 1.25,
            outputPricePerMToken: 10,
            cacheReadPricePerMToken: 0.125,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: ANTIGRAVITY_GEMINI,
            modelId: "gemini-2.5-flash",
            displayName: "Gemini 2.5 Flash",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0.3,
            outputPricePerMToken: 2.5,
            cacheReadPricePerMToken: 0.03,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },

        // Claude families and GPT-OSS share one Antigravity quota. agy encodes
        // reasoning depth in the model id, so each effort is its own model.
        ...(["opus", "sonnet"] as const).flatMap((family) =>
            (["low", "medium", "high"] as const).map((effort) => ({
                provider: ANTIGRAVITY_CLAUDE_GPT,
                modelId: `claude-${family}-5-5-${effort}`,
                displayName: `Claude ${family === "opus" ? "Opus" : "Sonnet"} 5.5 (${effort[0]!.toUpperCase()}${effort.slice(1)})`,
                modelType: "chat" as const,
                contextWindow: 200_000,
                inputPricePerMToken: family === "opus" ? 15 : 3,
                outputPricePerMToken: family === "opus" ? 75 : 15,
                cacheReadPricePerMToken: family === "opus" ? 1.5 : 0.3,
                cacheCreationPricePerMToken: family === "opus" ? 18.75 : 3.75,
                capabilities: ["chat", "tools", "reasoning"],
                isDefault: false
            }))
        ),
        // GPT-OSS is open-weight with no Google API price for it through
        // Antigravity, so it is priced at zero rather than at a guessed rate.
        ...(["low", "medium", "high"] as const).map((effort) => ({
            provider: ANTIGRAVITY_CLAUDE_GPT,
            modelId: `gpt-oss-120b-${effort}`,
            displayName: `GPT-OSS 120B (${effort[0]!.toUpperCase()}${effort.slice(1)})`,
            modelType: "chat" as const,
            contextWindow: 131_072,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        })),

        // MiniMax
        {
            provider: "minimax",
            modelId: "MiniMax-M3",
            displayName: "MiniMax-M3",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0.3,
            outputPricePerMToken: 1.2,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: true
        },
        {
            provider: "minimax",
            modelId: "MiniMax-M3.1-Flash-Preview",
            displayName: "MiniMax-M3.1-Flash-Preview",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0.3,
            outputPricePerMToken: 1.2,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "minimax",
            modelId: "MiniMax-M3.1-Flash",
            displayName: "MiniMax-M3.1-Flash",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0.3,
            outputPricePerMToken: 1.2,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "minimax",
            modelId: "MiniMax-M2.7",
            displayName: "MiniMax-M2.7",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0.3,
            outputPricePerMToken: 1.2,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },

        // Lattice: its published allowance rates are the same numeric token
        // rates its cash rate card uses, so every Lattice model is priced at
        // them. Lattice publishes no per-model context window (its
        // documentation states only a per-model configured context bound), so
        // the catalogue accounts for these families at 128K.
        ...LATTICE_MODELS.map((model) => ({
            provider: "lattice",
            modelId: model.id,
            displayName: model.displayName,
            modelType: "chat" as const,
            contextWindow: 131_072,
            inputPricePerMToken: 0.15,
            outputPricePerMToken: 0.5,
            cacheReadPricePerMToken: 0.03,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: model.isDefault
        })),

        // Copilot
        {
            provider: "copilot",
            modelId: "copilot",
            displayName: "GitHub Copilot",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: true
        },

        // opencli web chat sites: the user's own signed-in subscription, which
        // reports no tokens and bills nothing per token.
        {
            provider: OPENCLI_CHATGPT,
            modelId: "opencli-chatgpt-fast",
            displayName: "ChatGPT Fast (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_CHATGPT,
            modelId: "opencli-chatgpt-balanced",
            displayName: "ChatGPT Balanced (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_CHATGPT,
            modelId: "opencli-chatgpt-advanced",
            displayName: "ChatGPT Advanced (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_CHATGPT,
            modelId: "opencli-chatgpt-xhigh",
            displayName: "ChatGPT Very High (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_CHATGPT,
            modelId: "opencli-chatgpt-pro",
            displayName: "ChatGPT Pro (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_CHATGPT,
            modelId: "opencli-chatgpt-gpt-5.6-pro",
            displayName: "ChatGPT GPT-5.6 Pro (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_GEMINI,
            modelId: "opencli-gemini-3.5-flash-lite",
            displayName: "Gemini 3.5 Flash Lite (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_GEMINI,
            modelId: "opencli-gemini-4-hydrogen",
            displayName: "Gemini 4 Hydrogen (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_GEMINI,
            modelId: "opencli-gemini-3.1-pro",
            displayName: "Gemini 3.1 Pro (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_GEMINI,
            modelId: "opencli-gemini-4-argon",
            displayName: "Gemini 4 Argon (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: OPENCLI_GEMINI,
            modelId: "opencli-gemini-4-carbon",
            displayName: "Gemini 4 Carbon (opencli)",
            modelType: "chat",
            contextWindow: 128_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },

        // Codex (OpenAI)
        {
            provider: "codex",
            modelId: "gpt-6-luna",
            displayName: "GPT-6 Luna",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 5,
            outputPricePerMToken: 20,
            cacheReadPricePerMToken: 0.5,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: true
        },
        {
            provider: "codex",
            modelId: "gpt-5.6-terra",
            displayName: "GPT-5.6 Terra",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 2.5,
            outputPricePerMToken: 10,
            cacheReadPricePerMToken: 0.25,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "codex",
            modelId: "gpt-6-sol",
            displayName: "GPT-6 Sol",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 1,
            outputPricePerMToken: 5,
            cacheReadPricePerMToken: 0.1,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },

        // AutoDev Virtual Roles
        {
            provider: "autodev",
            modelId: "autodev/default",
            displayName: "AutoDev Default Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: true
        },
        {
            provider: "autodev",
            modelId: "autodev/worker",
            displayName: "AutoDev Worker Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/orchestrator",
            displayName: "AutoDev Orchestrator Role",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/explorer",
            displayName: "AutoDev Explorer Role",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/smart",
            displayName: "AutoDev Smart Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/validator",
            displayName: "AutoDev Validator Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/docs-researcher",
            displayName: "AutoDev Docs Researcher Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/browser-tester",
            displayName: "AutoDev Browser Tester Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/playtester",
            displayName: "AutoDev Playtester Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools"],
            isDefault: false
        },
        {
            provider: "autodev",
            modelId: "autodev/playtest-analyst",
            displayName: "AutoDev Playtest Analyst Role",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 0,
            outputPricePerMToken: 0,
            cacheReadPricePerMToken: 0,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },

        // Aliases under canonical provider names for trace attribution
        {
            provider: "anthropic",
            modelId: "sonnet",
            displayName: "Claude Sonnet (AutoDev)",
            modelType: "chat",
            contextWindow: 200_000,
            inputPricePerMToken: 3,
            outputPricePerMToken: 15,
            cacheReadPricePerMToken: 0.3,
            cacheCreationPricePerMToken: 3.75,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        // The alias a trace attributed to Google carries, so a Gemini turn
        // recorded under Google's name is still priced. It is the same family as
        // the antigravity rows above and carries the same prices, and it names
        // every effort of it: an alias that covers one effort prices one effort
        // and leaves the rest of the family unpriced, which reads as though that
        // traffic cost nothing.
        ...(["low", "medium", "high"] as const).map((effort) => ({
            provider: "google",
            modelId: `gemini-3.8-flash-${effort}`,
            displayName: `Gemini 3.8 Flash ${effort[0]!.toUpperCase() + effort.slice(1)} (AutoDev)`,
            modelType: "chat" as const,
            contextWindow: 1_000_000,
            inputPricePerMToken: 0.5,
            outputPricePerMToken: 3,
            cacheReadPricePerMToken: 0.05,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        })),
        // The agy bridge serves Claude under the `antigravity-claude-gpt` provider, so the
        // Anthropic-side aliases are what let trace attribution still price those
        // turns as Claude rather than leaving them unattributed.
        ...(["opus", "sonnet"] as const).flatMap((family) =>
            (["low", "medium", "high"] as const).map((effort) => ({
                provider: "anthropic",
                modelId: `claude-${family}-5-5-${effort}`,
                displayName: `Claude ${family === "opus" ? "Opus" : "Sonnet"} 5.5 ${effort} (AutoDev Antigravity)`,
                modelType: "chat" as const,
                contextWindow: 200_000,
                inputPricePerMToken: family === "opus" ? 15 : 3,
                outputPricePerMToken: family === "opus" ? 75 : 15,
                cacheReadPricePerMToken: family === "opus" ? 1.5 : 0.3,
                cacheCreationPricePerMToken: family === "opus" ? 18.75 : 3.75,
                capabilities: ["chat", "tools", "reasoning"],
                isDefault: false
            }))
        ),
        {
            provider: "openai",
            modelId: "gpt-6-luna",
            displayName: "GPT-6 Luna (AutoDev)",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 5,
            outputPricePerMToken: 20,
            cacheReadPricePerMToken: 0.5,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "openai",
            modelId: "gpt-5.6-terra",
            displayName: "GPT-5.6 Terra (AutoDev)",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 2.5,
            outputPricePerMToken: 10,
            cacheReadPricePerMToken: 0.25,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        },
        {
            provider: "openai",
            modelId: "gpt-6-sol",
            displayName: "GPT-6 Sol (AutoDev)",
            modelType: "chat",
            contextWindow: 1_000_000,
            inputPricePerMToken: 1,
            outputPricePerMToken: 5,
            cacheReadPricePerMToken: 0.1,
            cacheCreationPricePerMToken: 0,
            capabilities: ["chat", "tools", "reasoning"],
            isDefault: false
        }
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

async function fetchExistingModels(endpoint: string): Promise<Map<string, ExistingModelRow>> {
    const text = await runParameterizedClickHouseStatement(
        endpoint,
        `SELECT provider, model_id, context_window, input_price_per_m_token, output_price_per_m_token FROM ${PROVIDER_MODELS_TABLE} FORMAT JSONEachRow`
    );
    const map = new Map<string, ExistingModelRow>();
    for (const line of text.trim().split("\n")) {
        if (!line) continue;
        try {
            const parsed = JSON.parse(line) as ExistingModelRow;
            if (parsed.provider && parsed.model_id) {
                map.set(`${parsed.provider}::${parsed.model_id}`, parsed);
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

async function insertModels(endpoint: string, rows: readonly ModelCatalogEntry[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString().slice(0, 19).replace("T", " ");
    const jsonLines = rows.map((r) =>
        JSON.stringify({
            id: randomUUID(),
            provider: r.provider,
            model_id: r.modelId,
            display_name: r.displayName,
            model_type: r.modelType,
            context_window: r.contextWindow,
            input_price_per_m_token: r.inputPricePerMToken,
            output_price_per_m_token: r.outputPricePerMToken,
            cache_read_price_per_m_token: r.cacheReadPricePerMToken,
            cache_creation_price_per_m_token: r.cacheCreationPricePerMToken,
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

    const modelsToInsert: ModelCatalogEntry[] = [];
    const modelsInserted: string[] = [];
    const modelsUpdated: string[] = [];
    const modelsUnchanged: string[] = [];

    for (const m of models) {
        const key = `${m.provider}::${m.modelId}`;
        const existing = existingModels.get(key);
        if (!existing) {
            modelsToInsert.push(m);
            modelsInserted.push(key);
        } else if (
            existing.input_price_per_m_token === m.inputPricePerMToken &&
            existing.output_price_per_m_token === m.outputPricePerMToken &&
            existing.context_window === m.contextWindow
        ) {
            modelsUnchanged.push(key);
        } else {
            // ClickHouse ReplacingMergeTree or re-insert with latest pricing
            modelsToInsert.push(m);
            modelsUpdated.push(key);
        }
    }

    await Promise.all([
        providersToInsert.length > 0 ? insertProviders(endpoint, providersToInsert) : Promise.resolve(),
        modelsToInsert.length > 0 ? insertModels(endpoint, modelsToInsert) : Promise.resolve()
    ]);

    return {
        totalProviders: providers.length,
        totalModels: models.length,
        providersInserted,
        providersUnchanged,
        modelsInserted,
        modelsUpdated,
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
