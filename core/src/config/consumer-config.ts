import { z } from "zod";

/**
Single-sourced consumer configuration schema (`$AUTODEV_HOME/config/consumer.json`).

Owns operator/consumer preferences, optional GitHub automation binding,
workspace discovery roots, OpenLIT organization labelling, and default
approved command profile selection independently from distributed defaults.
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

export const consumerConfigSchema = z
    .object({
        schema: z.literal(CONSUMER_CONFIG_SCHEMA),
        github: consumerGithubConfigSchema,
        discovery: consumerDiscoveryConfigSchema,
        openlit: consumerOpenlitConfigSchema,
        commandProfile: z.string().trim().regex(PROFILE_NAME_PATTERN, "Command profile must be lowercase alphanumeric or '-'.").nullable()
    })
    .strict()
    .readonly();

export type ConsumerCommitIdentity = z.infer<typeof consumerCommitIdentitySchema>;
export type ConsumerGithubConfig = z.infer<typeof consumerGithubConfigSchema>;
export type ConsumerDiscoveryConfig = z.infer<typeof consumerDiscoveryConfigSchema>;
export type ConsumerOpenlitConfig = z.infer<typeof consumerOpenlitConfigSchema>;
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
        commandProfile: null
    };
}
