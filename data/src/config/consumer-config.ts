import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    type ConsumerCommitIdentity,
    type ConsumerConfig,
    consumerConfigSchema,
    type ConsumerDiscoveryConfig,
    type ConsumerGithubConfig,
    type ConsumerLspConfig,
    type ConsumerOpenlitConfig,
    defaultConsumerConfig
} from "@simulatorlife/autodev-core";

import { atomicWriteSync } from "../files/atomic-write.ts";
import { consumerConfigFilePath } from "./consumer-paths.ts";

export class ConsumerConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ConsumerConfigError";
    }
}

export interface ConsumerConfigOptions {
    readonly configPath?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
    readonly home?: string | undefined;
}

export type ConsumerConfigRead =
    | {
          readonly status: "valid";
          readonly path: string;
          readonly config: ConsumerConfig;
          readonly revision: string;
      }
    | {
          readonly status: "unavailable";
          readonly path: string;
          readonly config: ConsumerConfig;
          readonly revision: null;
          readonly reason: string;
      }
    | {
          readonly status: "invalid";
          readonly path: string;
          readonly config: null;
          readonly revision: string;
          readonly reason: string;
      };

export interface ConsumerConfigPatch {
    readonly github?: {
        readonly automationRepository?: string | null;
        readonly defaultOwner?: string | null;
        readonly tokenSecretName?: string;
        readonly commitIdentity?: Partial<ConsumerCommitIdentity>;
    };
    readonly discovery?: Partial<ConsumerDiscoveryConfig>;
    readonly openlit?: Partial<ConsumerOpenlitConfig>;
    readonly commandProfile?: string | null;
    readonly lsp?: ConsumerLspConfig;
}

function sha256(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function normalizeConsumerConfig(parsed: ConsumerConfig): ConsumerConfig {
    const normalizedRoots = Array.from(new Set(parsed.discovery.roots.map((root) => path.resolve(root))));
    return {
        schema: parsed.schema,
        github: {
            automationRepository: parsed.github.automationRepository,
            defaultOwner: parsed.github.defaultOwner,
            tokenSecretName: parsed.github.tokenSecretName,
            commitIdentity: {
                name: parsed.github.commitIdentity.name,
                email: parsed.github.commitIdentity.email
            }
        },
        discovery: {
            roots: normalizedRoots,
            includeDefaultDirectories: parsed.discovery.includeDefaultDirectories
        },
        openlit: {
            organisationName: parsed.openlit.organisationName,
            organisationSlug: parsed.openlit.organisationSlug
        },
        commandProfile: parsed.commandProfile,
        lsp: { servers: parsed.lsp.servers }
    };
}

function resolvePath(options: ConsumerConfigOptions = {}): string {
    if (options.configPath?.trim()) return path.resolve(options.configPath);
    return consumerConfigFilePath(options.environment, options.home);
}

/**
Validate an arbitrary parsed value against `autodev-consumer-v1`.
*/
export function parseConsumerConfig(raw: unknown): ConsumerConfig {
    const result = consumerConfigSchema.safeParse(raw);
    if (!result.success) {
        const issue = result.error.issues[0];
        const issuePath = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        throw new ConsumerConfigError(`Consumer config is invalid (${issuePath}${issue?.message ?? "validation failed"}).`);
    }
    return normalizeConsumerConfig(result.data);
}

/**
Read persistent consumer configuration without silently discarding corruption.
*/
export function readConsumerConfig(options: ConsumerConfigOptions = {}): ConsumerConfigRead {
    const targetPath = resolvePath(options);
    if (!existsSync(targetPath)) {
        return {
            status: "unavailable",
            path: targetPath,
            config: defaultConsumerConfig(),
            revision: null,
            reason: `Consumer config not found: ${targetPath}`
        };
    }
    let bytes: Buffer;
    try {
        bytes = readFileSync(targetPath);
    } catch (error) {
        return {
            status: "unavailable",
            path: targetPath,
            config: defaultConsumerConfig(),
            revision: null,
            reason: `Consumer config could not be read: ${error instanceof Error ? error.message : String(error)}`
        };
    }
    const revision = sha256(bytes);
    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch (error) {
        return {
            status: "invalid",
            path: targetPath,
            config: null,
            revision,
            reason: `Consumer config is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
        };
    }
    try {
        return {
            status: "valid",
            path: targetPath,
            config: parseConsumerConfig(parsedJson),
            revision
        };
    } catch (error) {
        return {
            status: "invalid",
            path: targetPath,
            config: null,
            revision,
            reason: error instanceof ConsumerConfigError ? error.message : String(error)
        };
    }
}

/**
Resolve effective consumer config, failing closed when the config file is malformed.
*/
export function loadEffectiveConsumerConfig(options: ConsumerConfigOptions = {}): ConsumerConfig {
    const read = readConsumerConfig(options);
    if (read.status === "invalid") {
        throw new ConsumerConfigError(read.reason);
    }
    return read.config;
}

/**
Validate and atomically persist consumer config.
*/
export function writeConsumerConfig(
    config: ConsumerConfig,
    options: ConsumerConfigOptions = {}
): { readonly path: string; readonly config: ConsumerConfig; readonly revision: string } {
    const targetPath = resolvePath(options);
    const validated = parseConsumerConfig(config);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    const serialized = `${JSON.stringify(validated, null, 2)}\n`;
    atomicWriteSync(targetPath, serialized, { mode: 0o600 });
    const revision = sha256(readFileSync(targetPath));
    return { path: targetPath, config: validated, revision };
}

/**
Initialize default persistent consumer config only when absent, preserving existing config across upgrades.
*/
export function ensureConsumerConfigFile(options: ConsumerConfigOptions = {}): {
    readonly path: string;
    readonly created: boolean;
    readonly config: ConsumerConfig;
} {
    const targetPath = resolvePath(options);
    if (existsSync(targetPath)) {
        return {
            path: targetPath,
            created: false,
            config: loadEffectiveConsumerConfig(options)
        };
    }
    const written = writeConsumerConfig(defaultConsumerConfig(), options);
    return {
        path: written.path,
        created: true,
        config: written.config
    };
}

/**
Merge a partial patch into existing (or default) consumer config, validate, and persist atomically.
*/
export function updateConsumerConfig(
    patch: ConsumerConfigPatch,
    options: ConsumerConfigOptions = {}
): { readonly path: string; readonly config: ConsumerConfig; readonly revision: string } {
    const current = loadEffectiveConsumerConfig(options);
    const nextGithub: ConsumerGithubConfig = {
        automationRepository:
            patch.github?.automationRepository === undefined ? current.github.automationRepository : patch.github.automationRepository,
        defaultOwner: patch.github?.defaultOwner === undefined ? current.github.defaultOwner : patch.github.defaultOwner,
        tokenSecretName: patch.github?.tokenSecretName ?? current.github.tokenSecretName,
        commitIdentity: {
            name: patch.github?.commitIdentity?.name === undefined ? current.github.commitIdentity.name : patch.github.commitIdentity.name,
            email: patch.github?.commitIdentity?.email === undefined ? current.github.commitIdentity.email : patch.github.commitIdentity.email
        }
    };
    const nextDiscovery: ConsumerDiscoveryConfig = {
        roots: patch.discovery?.roots ?? current.discovery.roots,
        includeDefaultDirectories: patch.discovery?.includeDefaultDirectories ?? current.discovery.includeDefaultDirectories
    };
    const nextOpenlit: ConsumerOpenlitConfig = {
        organisationName: patch.openlit?.organisationName ?? current.openlit.organisationName,
        organisationSlug: patch.openlit?.organisationSlug ?? current.openlit.organisationSlug
    };
    const nextConfig: ConsumerConfig = {
        schema: current.schema,
        github: nextGithub,
        discovery: nextDiscovery,
        openlit: nextOpenlit,
        commandProfile: patch.commandProfile === undefined ? current.commandProfile : patch.commandProfile,
        lsp: patch.lsp ?? current.lsp
    };
    return writeConsumerConfig(nextConfig, options);
}
