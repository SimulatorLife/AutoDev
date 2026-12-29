import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    type consumerConfigSchema,
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
    CONTROL_API_WORKSPACES_OPERATION_NAME,
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    controlApiWorkspacesResponseSchema,
    type workspaceCatalogEntrySchema,
    workspaceCatalogRemoveInputSchema,
    workspaceCatalogUpsertInputSchema
} from "@simulatorlife/autodev-core";
import {
    ConfigRepository,
    type ConsumerConfigPatch,
    ensureConsumerConfigFile,
    ensureWorkspaceCatalogFile,
    loadEffectiveConsumerConfig,
    readConsumerConfig,
    updateConsumerConfig,
    writableSchedulerPolicyFilePath,
    writableValidationProfilesFilePath,
    writableWorkspaceCatalogFilePath
} from "@simulatorlife/autodev-data";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import type { z } from "zod";

import { parseCommandCatalogueText } from "../mcp/commands-catalogue.ts";
import { createAutoDevelopmentCli } from "../operations/autodev.ts";
import { readBoundedJsonResponse } from "../shared/bounded-response.ts";
import { createOperationsCliContext } from "./operation-context.ts";

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

export interface ConfigStatus {
    readonly paths: {
        readonly consumer: string;
        readonly workspaces: string;
        readonly weights: string;
        readonly validationProfiles: string;
    };
    readonly consumerStatus: "valid" | "invalid" | "unavailable";
    readonly consumer: z.infer<typeof consumerConfigSchema>;
    readonly workspacesStatus: "valid" | "invalid" | "unavailable";
    readonly workspaces: readonly z.infer<typeof workspaceCatalogEntrySchema>[];
}

export interface ConfigInitInput {
    readonly automationRepository?: string | null;
    readonly defaultOwner?: string | null;
    readonly tokenSecretName?: string;
    readonly organisationName?: string;
    readonly organisationSlug?: string;
    readonly commandProfile?: string | null;
    readonly roots: readonly string[];
}

export interface ConfigValidation {
    readonly ok: boolean;
    readonly issues: readonly string[];
    readonly consumerStatus: "valid" | "invalid" | "unavailable";
    readonly workspacesStatus: "valid" | "invalid" | "unavailable";
    readonly workspaceCount: number;
}

/**
Read the effective consumer and workspace configuration for the local CLI.
*/
export function readConfigStatus(): ConfigStatus {
    const repository = new ConfigRepository(repositoryRoot);
    const consumer = repository.readConsumerConfig();
    const workspaces = repository.readWorkspaceCatalog();
    return {
        paths: {
            consumer: repository.consumerConfigPath(),
            workspaces: repository.workspaceCatalogPath(),
            weights: repository.schedulerPolicyPath(),
            validationProfiles: repository.validationProfilesPath()
        },
        consumerStatus: consumer.status,
        consumer: consumer.status === "valid" ? consumer.config : loadEffectiveConsumerConfig(),
        workspacesStatus: workspaces.status,
        workspaces: workspaces.status === "valid" ? workspaces.workspaces : []
    };
}

/**
Initialize local config files and apply any explicitly supplied settings.
*/
export function initializeConfig(input: ConfigInitInput): {
    readonly consumerPath: string;
    readonly consumerCreated: boolean;
    readonly workspacePath: string;
    readonly workspaceCreated: boolean;
} {
    const ensuredConsumer = ensureConsumerConfigFile();
    const ensuredWorkspaces = ensureWorkspaceCatalogFile(writableWorkspaceCatalogFilePath());

    const patchGithub = {
        ...(input.automationRepository !== undefined && { automationRepository: input.automationRepository }),
        ...(input.defaultOwner !== undefined && { defaultOwner: input.defaultOwner }),
        ...(input.tokenSecretName !== undefined && { tokenSecretName: input.tokenSecretName })
    };
    const patchOpenlit = {
        ...(input.organisationName !== undefined && { organisationName: input.organisationName }),
        ...(input.organisationSlug !== undefined && { organisationSlug: input.organisationSlug })
    };
    const roots = input.roots.map((root) => path.resolve(root));

    if (Object.keys(patchGithub).length + Object.keys(patchOpenlit).length + roots.length > 0 || input.commandProfile !== undefined) {
        const current = loadEffectiveConsumerConfig();
        const nextRoots = roots.length > 0 ? Array.from(new Set([...current.discovery.roots, ...roots])) : current.discovery.roots;
        updateConsumerConfig({
            ...(Object.keys(patchGithub).length > 0 && { github: patchGithub }),
            ...(Object.keys(patchOpenlit).length > 0 && { openlit: patchOpenlit }),
            ...(roots.length > 0 && { discovery: { roots: nextRoots } }),
            ...(input.commandProfile !== undefined && { commandProfile: input.commandProfile })
        });
    }

    return {
        consumerPath: ensuredConsumer.path,
        consumerCreated: ensuredConsumer.created,
        workspacePath: ensuredWorkspaces.path,
        workspaceCreated: ensuredWorkspaces.created
    };
}

/**
Apply one validated consumer setting.
*/
export function updateConfigSetting(key: string, rawValue: string): { readonly key: string } {
    const current = loadEffectiveConsumerConfig();
    switch (key) {
        case "github.automationRepository": {
            updateConsumerConfig({ github: { automationRepository: nullableString(rawValue) } });
            break;
        }
        case "github.defaultOwner": {
            updateConsumerConfig({ github: { defaultOwner: nullableString(rawValue) } });
            break;
        }
        case "github.tokenSecretName": {
            updateConsumerConfig({ github: { tokenSecretName: rawValue } });
            break;
        }
        case "github.commitIdentity.name": {
            updateConsumerConfig({ github: { commitIdentity: { name: nullableString(rawValue) } } });
            break;
        }
        case "github.commitIdentity.email": {
            updateConsumerConfig({ github: { commitIdentity: { email: nullableString(rawValue) } } });
            break;
        }
        case "discovery.addRoot": {
            const resolved = path.resolve(rawValue);
            updateConsumerConfig({ discovery: { roots: Array.from(new Set([...current.discovery.roots, resolved])) } });
            break;
        }
        case "discovery.removeRoot": {
            const resolved = path.resolve(rawValue);
            updateConsumerConfig({ discovery: { roots: current.discovery.roots.filter((root) => root !== resolved) } });
            break;
        }
        case "discovery.includeDefaultDirectories": {
            updateConsumerConfig({ discovery: { includeDefaultDirectories: rawValue === "true" } });
            break;
        }
        case "openlit.organisationName": {
            updateConsumerConfig({ openlit: { organisationName: rawValue } });
            break;
        }
        case "openlit.organisationSlug": {
            updateConsumerConfig({ openlit: { organisationSlug: rawValue } });
            break;
        }
        case "commandProfile": {
            updateConsumerConfig({ commandProfile: nullableString(rawValue) });
            break;
        }
        default: {
            throw new ConfigError(`Unknown config key "${key}".`);
        }
    }
    return { key };
}

function nullableString(value: string): string | null {
    return value === "null" || value === "" ? null : value;
}

function validateCommandCatalogue(commandProfile: string | null | undefined, issues: string[]): void {
    const commandsPath = path.join(repositoryRoot, "config", "commands.json");
    if (!existsSync(commandsPath)) return;
    try {
        const catalogue = parseCommandCatalogueText(readFileSync(commandsPath, "utf8"));
        const profiles = catalogue.profiles as Record<string, unknown> | undefined;
        if (commandProfile && (!profiles || !Object.hasOwn(profiles, commandProfile))) {
            issues.push(`Consumer commandProfile "${commandProfile}" is not declared in config/commands.json profiles.`);
        }
    } catch (error) {
        issues.push(`Command catalogue invalid: ${errorMessage(error)}`);
    }
}

function validateValidationProfilesFile(validationProfilesPath: string, issues: string[]): void {
    if (!existsSync(validationProfilesPath)) return;
    try {
        const parsed = JSON.parse(readFileSync(validationProfilesPath, "utf8")) as unknown;
        if (typeof parsed !== "object" || parsed === null) {
            issues.push(`Validation profiles file must be a JSON object: ${validationProfilesPath}`);
        }
    } catch (error) {
        issues.push(`Validation profiles JSON invalid: ${errorMessage(error)}`);
    }
}

/**
Validate local consumer, workspace, command, and validation-profile configuration.
*/
export function validateConfig(): ConfigValidation {
    const repository = new ConfigRepository(repositoryRoot);
    const issues: string[] = [];
    const consumerRead = readConsumerConfig();
    if (consumerRead.status === "invalid") issues.push(consumerRead.reason);

    const workspacesRead = repository.readWorkspaceCatalog();
    if (workspacesRead.status === "invalid") issues.push(`Workspace catalog is invalid: ${repository.workspaceCatalogPath()}`);

    validateCommandCatalogue(consumerRead.config?.commandProfile, issues);
    validateValidationProfilesFile(repository.validationProfilesPath(), issues);

    return {
        ok: issues.length === 0,
        issues,
        consumerStatus: consumerRead.status,
        workspacesStatus: workspacesRead.status,
        workspaceCount: workspacesRead.workspaces.length
    };
}

interface ConsumerBundleDocument {
    readonly consumer?: ConsumerConfigPatch;
    readonly workspaces?: readonly unknown[];
    readonly weights?: Record<string, unknown>;
    readonly validationProfiles?: Record<string, unknown>;
}

async function callCanonicalOperation<T>(
    operations: ReturnType<typeof createAutoDevelopmentCli>,
    operationName: string,
    method: "DELETE" | "GET" | "POST",
    input: unknown,
    outputSchema: z.ZodType<T>
): Promise<T> {
    const url = new URL(`http://autodev.local/${operationName}`);
    if (typeof input === "object" && input !== null && (method === "GET" || method === "DELETE")) {
        for (const [key, value] of Object.entries(input)) {
            url.searchParams.set(key, String(value));
        }
    }
    const response = await operations.fetch(
        new Request(url, {
            method,
            ...(method === "POST" &&
                input !== undefined && {
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(input)
                })
        })
    );
    const bodyRead = await readBoundedJsonResponse(response, {
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 10_000,
        label: `Canonical operation ${operationName} response`
    });
    const payload: unknown = bodyRead.kind === "ok" ? bodyRead.data : undefined;
    const envelope = typeof payload === "object" && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
    if (!response.ok) {
        const operationError = envelope?.error;
        const message =
            typeof operationError === "object" && operationError !== null && "message" in operationError && typeof operationError.message === "string"
                ? operationError.message
                : `Canonical operation ${operationName} failed with HTTP ${response.status}.`;
        throw new ConfigError(message);
    }
    if (!envelope || !Object.hasOwn(envelope, "data")) {
        throw new ConfigError(`Canonical operation ${operationName} returned an invalid response.`);
    }
    return outputSchema.parse(envelope.data);
}

async function importWorkspaceCatalog(entries: readonly unknown[]): Promise<void> {
    const operations = createAutoDevelopmentCli(createOperationsCliContext(process.env, repositoryRoot));
    const catalog = await callCanonicalOperation(
        operations,
        CONTROL_API_WORKSPACES_OPERATION_NAME,
        "GET",
        undefined,
        controlApiWorkspacesResponseSchema
    );
    if (catalog.catalogStatus !== "valid") {
        throw new ConfigError(`Cannot import workspaces while the current catalog is ${catalog.catalogStatus}.`);
    }

    const parsedEntries = entries.map((entry) => workspaceCatalogUpsertInputSchema.parse({ expectedRevision: null, entry }).entry);
    let expectedRevision = catalog.revision;
    const removeCatalogWorkspaces = async (index: number, revision: string | null): Promise<string | null> => {
        if (index >= catalog.workspaces.length) return revision;
        if (revision === null) throw new ConfigError("The workspace catalog revision is unavailable.");
        const workspace = catalog.workspaces[index]!;
        const input = workspaceCatalogRemoveInputSchema.parse({ workspaceId: workspace.id, expectedRevision: revision });
        const removed = await callCanonicalOperation(
            operations,
            CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
            "DELETE",
            input,
            controlApiWorkspaceCatalogRemoveResponseSchema
        );
        return removeCatalogWorkspaces(index + 1, removed.revision);
    };
    expectedRevision = await removeCatalogWorkspaces(0, expectedRevision);
    const upsertCatalogEntries = async (index: number, revision: string | null): Promise<string | null> => {
        if (index >= parsedEntries.length) return revision;
        const entry = parsedEntries[index]!;
        const input = workspaceCatalogUpsertInputSchema.parse({ expectedRevision: revision, entry });
        const upserted = await callCanonicalOperation(
            operations,
            CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
            "POST",
            input,
            controlApiWorkspaceCatalogUpsertResponseSchema
        );
        return upsertCatalogEntries(index + 1, upserted.revision);
    };
    await upsertCatalogEntries(0, expectedRevision);
}

/**
Import one checked consumer/workspace bundle from disk.
*/
export async function importConfigBundle(filePath: string): Promise<{ readonly file: string }> {
    const resolvedPath = path.resolve(filePath);
    if (!existsSync(resolvedPath)) throw new ConfigError("config import requires an existing file.");
    const bundle = JSON.parse(readFileSync(resolvedPath, "utf8")) as ConsumerBundleDocument;
    if (bundle.consumer) {
        updateConsumerConfig(bundle.consumer);
    } else {
        ensureConsumerConfigFile();
    }
    if (bundle.workspaces) {
        // The import writes the consumer's catalogue, so it is created first:
        // a catalogue that does not exist yet must not send the import to the
        // repository's own catalogue.
        ensureWorkspaceCatalogFile(writableWorkspaceCatalogFilePath());
        await importWorkspaceCatalog(bundle.workspaces);
    }
    if (bundle.weights) {
        const target = writableSchedulerPolicyFilePath();
        mkdirSync(path.dirname(target), { recursive: true });
        atomicWriteSync(target, `${JSON.stringify(bundle.weights, null, 2)}\n`, { mode: 0o644 });
    }
    if (bundle.validationProfiles) {
        const target = writableValidationProfilesFilePath();
        mkdirSync(path.dirname(target), { recursive: true });
        atomicWriteSync(target, `${JSON.stringify(bundle.validationProfiles, null, 2)}\n`, { mode: 0o644 });
    }
    return { file: resolvedPath };
}
