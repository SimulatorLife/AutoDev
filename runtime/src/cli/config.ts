import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
    CONTROL_API_WORKSPACES_OPERATION_NAME,
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    controlApiWorkspacesResponseSchema,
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
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import type { z } from "zod";

import { parseCommandCatalogueText } from "../mcp/commands-catalogue.ts";
import { createAutoDevelopmentCli } from "../operations/autodev.ts";
import { unsupportedChoice } from "./command-choice.ts";
import { createOperationsCliContext } from "./operation-context.ts";

export const CONFIG_SUBCOMMANDS = ["show", "init", "set", "validate", "import"] as const;

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

function takeOptionValue(arguments_: readonly string[], index: number, flag: string): string {
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) {
        throw new ConfigError(`Missing value for ${flag}`);
    }
    return value;
}

function nullableString(value: string): string | null {
    return value === "null" || value === "" ? null : value;
}

function isBooleanTrue(value: string): boolean {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new ConfigError(`Expected "true" or "false", received "${value}".`);
}

function showConfig(arguments_: readonly string[]): number {
    const isAsJson = arguments_.includes("--json");
    const repository = new ConfigRepository(repositoryRoot);
    const consumer = repository.readConsumerConfig();
    const workspaces = repository.readWorkspaceCatalog();
    const payload = {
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
    if (isAsJson) {
        writeLine(JSON.stringify(payload, null, 2));
        return 0;
    }
    writeLine(`Consumer config: ${payload.paths.consumer} (${payload.consumerStatus})`);
    writeLine(`Workspace catalog: ${payload.paths.workspaces} (${payload.workspacesStatus}, ${payload.workspaces.length} workspaces)`);
    writeLine(`Scheduler policy: ${payload.paths.weights}`);
    writeLine(`Validation profiles: ${payload.paths.validationProfiles}`);
    writeLine(`GitHub automation repo: ${payload.consumer.github.automationRepository ?? "(unconfigured)"}`);
    writeLine(`GitHub default owner: ${payload.consumer.github.defaultOwner ?? "(unconfigured)"}`);
    writeLine(`GitHub token secret: ${payload.consumer.github.tokenSecretName}`);
    writeLine(`Discovery roots: ${payload.consumer.discovery.roots.join(", ") || "(defaults only)"}`);
    writeLine(`OpenLIT organisation: ${payload.consumer.openlit.organisationName} (${payload.consumer.openlit.organisationSlug})`);
    writeLine(`Default command profile: ${payload.consumer.commandProfile ?? "(auto-detect per workspace)"}`);
    return 0;
}

interface InitAccumulator {
    readonly roots: string[];
    readonly patchGithub: {
        automationRepository?: string | null;
        defaultOwner?: string | null;
        tokenSecretName?: string;
    };
    readonly patchOpenlit: {
        organisationName?: string;
        organisationSlug?: string;
    };
    commandProfile?: string | null;
    hasPatch: boolean;
}

function applyInitOption(arguments_: readonly string[], index: number, accumulator: InitAccumulator): number {
    const token = arguments_[index]!;
    const value = takeOptionValue(arguments_, index, token);
    accumulator.hasPatch = true;
    switch (token) {
        case "--automation-repo": {
            accumulator.patchGithub.automationRepository = nullableString(value);
            return index + 1;
        }
        case "--default-owner": {
            accumulator.patchGithub.defaultOwner = nullableString(value);
            return index + 1;
        }
        case "--token-secret": {
            accumulator.patchGithub.tokenSecretName = value;
            return index + 1;
        }
        case "--org-name": {
            accumulator.patchOpenlit.organisationName = value;
            return index + 1;
        }
        case "--org-slug": {
            accumulator.patchOpenlit.organisationSlug = value;
            return index + 1;
        }
        case "--command-profile": {
            accumulator.commandProfile = nullableString(value);
            return index + 1;
        }
        case "--root": {
            accumulator.roots.push(path.resolve(value));
            return index + 1;
        }
        default: {
            throw new ConfigError(`Unknown config init option: ${token}`);
        }
    }
}

function initConfig(arguments_: readonly string[]): number {
    const accumulator: InitAccumulator = {
        roots: [],
        patchGithub: {},
        patchOpenlit: {},
        hasPatch: false
    };
    for (let index = 0; index < arguments_.length; index += 1) {
        index = applyInitOption(arguments_, index, accumulator);
    }

    const ensuredConsumer = ensureConsumerConfigFile();
    const ensuredWorkspaces = ensureWorkspaceCatalogFile(writableWorkspaceCatalogFilePath());
    if (accumulator.hasPatch) {
        const current = loadEffectiveConsumerConfig();
        const nextRoots =
            accumulator.roots.length > 0 ? Array.from(new Set([...current.discovery.roots, ...accumulator.roots])) : current.discovery.roots;
        updateConsumerConfig({
            ...(Object.keys(accumulator.patchGithub).length > 0 && { github: accumulator.patchGithub }),
            ...(Object.keys(accumulator.patchOpenlit).length > 0 && { openlit: accumulator.patchOpenlit }),
            ...(accumulator.roots.length > 0 && { discovery: { roots: nextRoots } }),
            ...(accumulator.commandProfile !== undefined && { commandProfile: accumulator.commandProfile })
        });
    }
    writeLine(`Initialized consumer config at ${ensuredConsumer.path} (${ensuredConsumer.created ? "created" : "preserved"})`);
    writeLine(`Initialized workspace catalog at ${ensuredWorkspaces.path} (${ensuredWorkspaces.created ? "created" : "preserved"})`);
    return 0;
}

function setConfig(arguments_: readonly string[]): number {
    const [key, rawValue, ...extra] = arguments_;
    if (!key || rawValue === undefined || extra.length > 0) {
        throw new ConfigError("Usage: autodev config set <key> <value>");
    }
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
            updateConsumerConfig({ discovery: { includeDefaultDirectories: isBooleanTrue(rawValue) } });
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
            throw new ConfigError(
                `Unknown config key "${key}". Supported: github.automationRepository, github.defaultOwner, github.tokenSecretName, github.commitIdentity.name, github.commitIdentity.email, discovery.addRoot, discovery.removeRoot, discovery.includeDefaultDirectories, openlit.organisationName, openlit.organisationSlug, commandProfile.`
            );
        }
    }
    writeLine(`Updated ${key}`);
    return 0;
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

function validateConfig(arguments_: readonly string[]): number {
    const isAsJson = arguments_.includes("--json");
    const repository = new ConfigRepository(repositoryRoot);
    const issues: string[] = [];

    const consumerRead = readConsumerConfig();
    if (consumerRead.status === "invalid") {
        issues.push(consumerRead.reason);
    }

    const workspacesRead = repository.readWorkspaceCatalog();
    if (workspacesRead.status === "invalid") {
        issues.push(`Workspace catalog is invalid: ${repository.workspaceCatalogPath()}`);
    }

    validateCommandCatalogue(consumerRead.config?.commandProfile, issues);
    validateValidationProfilesFile(repository.validationProfilesPath(), issues);

    const isOk = issues.length === 0;
    if (isAsJson) {
        writeLine(
            JSON.stringify(
                {
                    ok: isOk,
                    issues,
                    consumerStatus: consumerRead.status,
                    workspacesStatus: workspacesRead.status,
                    workspaceCount: workspacesRead.workspaces.length
                },
                null,
                2
            )
        );
        return isOk ? 0 : 1;
    }
    if (isOk) {
        writeLine(`Configuration valid (${workspacesRead.workspaces.length} registered workspaces, consumer config ${consumerRead.status}).`);
    } else {
        for (const issue of issues) writeErrorLine(`config validation error: ${issue}`);
    }
    return isOk ? 0 : 1;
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
            ...(method === "POST" && input !== undefined && {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input)
            })
        })
    );
    const [payloadOutcome] = await Promise.allSettled([response.json()]);
    const payload: unknown = payloadOutcome.status === "fulfilled" ? payloadOutcome.value : undefined;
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

async function importConfig(arguments_: readonly string[]): Promise<number> {
    let filePath: string | undefined;
    for (let index = 0; index < arguments_.length; index += 1) {
        if (arguments_[index] === "--file") {
            filePath = path.resolve(takeOptionValue(arguments_, index, "--file"));
            index += 1;
        } else {
            throw new ConfigError(`Unknown config import option: ${arguments_[index]}`);
        }
    }
    if (!filePath || !existsSync(filePath)) {
        throw new ConfigError("config import requires an existing --file <path>");
    }
    const bundle = JSON.parse(readFileSync(filePath, "utf8")) as ConsumerBundleDocument;
    if (bundle.consumer) {
        updateConsumerConfig(bundle.consumer);
    } else {
        ensureConsumerConfigFile();
    }
    if (bundle.workspaces) {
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
    writeLine(`Imported consumer configuration from ${filePath}`);
    return 0;
}

export function dispatchConfigCommand(subcommand: string, arguments_: readonly string[] = []): number | Promise<number> {
    switch (subcommand) {
        case "show": {
            return showConfig(arguments_);
        }
        case "init": {
            return initConfig(arguments_);
        }
        case "set": {
            return setConfig(arguments_);
        }
        case "validate": {
            return validateConfig(arguments_);
        }
        case "import": {
            return importConfig(arguments_);
        }
        default: {
            throw unsupportedChoice("config subcommand", subcommand, CONFIG_SUBCOMMANDS);
        }
    }
}

function setExitCode(exitCode: number): void {
    process.exitCode = exitCode;
}

async function runCli(): Promise<void> {
    const [subcommand = "", ...rest] = process.argv.slice(2);
    try {
        setExitCode(await dispatchConfigCommand(subcommand, rest));
    } catch (error: unknown) {
        writeErrorLine(`autodev config: ${errorMessage(error)}`);
        setExitCode(2);
    }
}

if (isEntryPoint(import.meta.url)) {
    void runCli();
}
