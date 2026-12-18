import { z } from "zod";

/**
Single-sourced consumer configuration schema (`$AUTODEV_HOME/config/consumer.json`).

Owns operator/consumer preferences, optional GitHub automation binding,
workspace discovery roots, OpenLIT organization labelling, default approved
command profile selection, and operator-registered language servers
independently from distributed defaults.
*/
export const CONSUMER_CONFIG_SCHEMA = "autodev-consumer-v1" as const;

export const REPOSITORY_SLUG_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
export const OWNER_SEGMENT_PATTERN = /^[^/\s]+$/u;
export const OPENLIT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u;
export const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;

export const consumerCommitIdentitySchema = z
    .object({
        name: z.string().trim().min(1).nullable(),
        email: z.string().trim().min(1).nullable()
    })
    .strict()
    .readonly();

export const consumerGithubConfigSchema = z
    .object({
        automationRepository: z.string().trim().regex(REPOSITORY_SLUG_PATTERN, "Must use owner/name form.").nullable(),
        defaultOwner: z.string().trim().regex(OWNER_SEGMENT_PATTERN, "Owner must not contain whitespace or '/'.").nullable(),
        tokenSecretName: z.string().trim().min(1),
        commitIdentity: consumerCommitIdentitySchema
    })
    .strict()
    .readonly();

export const consumerDiscoveryConfigSchema = z
    .object({
        roots: z
            .array(
                z
                    .string()
                    .trim()
                    .min(1)
                    .refine((value) => value.startsWith("/"), "Discovery roots must be absolute paths.")
            )
            .readonly(),
        includeDefaultDirectories: z.boolean()
    })
    .strict()
    .readonly();

export const consumerOpenlitConfigSchema = z
    .object({
        organisationName: z.string().trim().min(1),
        organisationSlug: z.string().trim().regex(OPENLIT_SLUG_PATTERN, "Slug must be lowercase alphanumeric, '-' or '_'.")
    })
    .strict()
    .readonly();

/**
Language servers AutoDev provisions itself as exact Runtime dependencies. The
operator may add servers for other languages but not replace these.
*/
export const RUNTIME_LANGUAGE_SERVER_IDS = ["typescript", "python"] as const;

export const LANGUAGE_SERVER_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;
const FILE_EXTENSION_PATTERN = /^\.[^\s/\\.][^\s/\\]*$/u;
const LANGUAGE_SERVER_COMMAND_PATH_SEPARATOR_PATTERN = /[/\\]/u;
const NON_EMPTY_STRINGS = z.array(z.string().trim().min(1)).min(1).readonly();

/**
One operator-registered language server for the LSP MCP server. The command
is a bare executable name resolved on PATH or an absolute path: never a
relative path, so the workspace the server runs in cannot supply it.
*/
export const consumerLanguageServerSchema = z
    .object({
        id: z
            .string()
            .regex(LANGUAGE_SERVER_ID_PATTERN, "Language server id must be lowercase alphanumeric or '-'.")
            .refine(
                (id) => !(RUNTIME_LANGUAGE_SERVER_IDS as readonly string[]).includes(id),
                `Language servers ${RUNTIME_LANGUAGE_SERVER_IDS.join(" and ")} are provisioned by AutoDev and cannot be replaced.`
            ),
        extensions: z.array(z.string().regex(FILE_EXTENSION_PATTERN, "Extensions must look like '.ext'.")).min(1).readonly(),
        languageIds: NON_EMPTY_STRINGS,
        command: z
            .string()
            .trim()
            .min(1)
            .refine(
                (command) => command.startsWith("/") || !LANGUAGE_SERVER_COMMAND_PATH_SEPARATOR_PATTERN.test(command),
                "Language server command must be a bare executable name or an absolute path."
            ),
        args: z.array(z.string()).readonly(),
        rootPatterns: NON_EMPTY_STRINGS.optional()
    })
    .strict()
    .readonly();

export const consumerLspConfigSchema = z
    .object({
        servers: z
            .array(consumerLanguageServerSchema)
            .readonly()
            .refine((servers) => new Set(servers.map((server) => server.id)).size === servers.length, "Language server ids must be unique.")
    })
    .strict()
    .readonly();

export const consumerConfigSchema = z
    .object({
        schema: z.literal(CONSUMER_CONFIG_SCHEMA),
        github: consumerGithubConfigSchema,
        discovery: consumerDiscoveryConfigSchema,
        openlit: consumerOpenlitConfigSchema,
        commandProfile: z.string().trim().regex(PROFILE_NAME_PATTERN, "Command profile must be lowercase alphanumeric or '-'.").nullable(),
        lsp: consumerLspConfigSchema.default({ servers: [] })
    })
    .strict()
    .readonly();

export type ConsumerCommitIdentity = z.infer<typeof consumerCommitIdentitySchema>;
export type ConsumerGithubConfig = z.infer<typeof consumerGithubConfigSchema>;
export type ConsumerDiscoveryConfig = z.infer<typeof consumerDiscoveryConfigSchema>;
export type ConsumerOpenlitConfig = z.infer<typeof consumerOpenlitConfigSchema>;
export type ConsumerLanguageServer = z.infer<typeof consumerLanguageServerSchema>;
export type ConsumerLspConfig = z.infer<typeof consumerLspConfigSchema>;
export type ConsumerConfig = z.infer<typeof consumerConfigSchema>;

/**
Safe clean-install defaults for an unconfigured AutoDev installation.
*/
export function defaultConsumerConfig(): ConsumerConfig {
    return {
        schema: CONSUMER_CONFIG_SCHEMA,
        github: {
            automationRepository: null,
            defaultOwner: null,
            tokenSecretName: "AUTODEV_GITHUB_TOKEN",
            commitIdentity: {
                name: null,
                email: null
            }
        },
        discovery: {
            roots: [],
            includeDefaultDirectories: true
        },
        openlit: {
            organisationName: "AutoDev",
            organisationSlug: "autodev"
        },
        commandProfile: null,
        lsp: { servers: [] }
    };
}
