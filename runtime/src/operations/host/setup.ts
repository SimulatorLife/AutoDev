import { existsSync } from "node:fs";
import path from "node:path";

import { consumerConfigSchema, workspaceCatalogEntrySchema } from "@simulatorlife/autodev-core";
import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import {
    composeUserConfigDriftMessage,
    composeUserConfigResultSchema,
    composeUserConfigToFile,
    isBridgeMcpCatalogueCurrent,
    isExecutionContractCurrent,
    writeBridgeMcpCatalogueToFile,
    writeExecutionContractToFile
} from "@simulatorlife/autodev-runtime/config";
import { listBundledPlugins } from "@simulatorlife/autodev-runtime/shared/bundled-plugins";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { Cli, z } from "incur";

import { importConfigBundle, initializeConfig, readConfigStatus, updateConfigSetting, validateConfig } from "../../cli/config.ts";
import { runRepositoryBootstrap } from "../../cli/repository.ts";
import { discoverWorkspaces } from "../../cli/workspaces.ts";
import { requireSupportedNodeRuntime } from "../../config/node-runtime.ts";

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(path.resolve(import.meta.dirname, "..")));
const configReadStatusSchema = z.enum(["valid", "invalid", "unavailable"]);

const configStatusOutputSchema = z
    .strictObject({
        paths: z.strictObject({
            consumer: z.string(),
            workspaces: z.string(),
            weights: z.string(),
            validationProfiles: z.string()
        }),
        consumerStatus: configReadStatusSchema,
        consumer: consumerConfigSchema,
        workspacesStatus: configReadStatusSchema,
        workspaces: z.array(workspaceCatalogEntrySchema).readonly()
    })
    .readonly();

const configInitOptionsSchema = z.strictObject({
    automationRepo: z.string().transform(nullableString).optional(),
    defaultOwner: z.string().transform(nullableString).optional(),
    tokenSecret: z.string().optional(),
    orgName: z.string().optional(),
    orgSlug: z.string().optional(),
    commandProfile: z.string().transform(nullableString).optional(),
    root: z.array(z.string()).default([])
});
const configComposeOptionsSchema = z.strictObject({
    portableSource: z.string().min(1).describe("AutoDev-owned portable TOML source."),
    mcpSource: z.string().min(1).describe("RuleSync-projected MCP server configuration."),
    rootRole: z.string().min(1).describe("Orchestrator role that grants the root MCP surface."),
    existingConfig: z.string().min(1).describe("Local Codex config whose unowned settings are preserved."),
    output: z.string().min(1).describe("Path to write or check the composed Codex config."),
    permissionsSource: z.string().min(1).optional().describe("RuleSync-projected Codex permissions TOML."),
    check: z.boolean().default(false).describe("Check whether the composed config matches the output file.")
});

const CONFIG_SET_KEYS = [
    "github.automationRepository",
    "github.defaultOwner",
    "github.tokenSecretName",
    "github.commitIdentity.name",
    "github.commitIdentity.email",
    "discovery.addRoot",
    "discovery.removeRoot",
    "discovery.includeDefaultDirectories",
    "openlit.organisationName",
    "openlit.organisationSlug",
    "commandProfile"
] as const;

const configSetArgumentsSchema = z
    .strictObject({
        key: z.enum(CONFIG_SET_KEYS),
        value: z.string()
    })
    .superRefine(({ key, value }, context) => {
        if (key === "discovery.includeDefaultDirectories" && value !== "true" && value !== "false") {
            context.addIssue({
                code: "custom",
                path: ["value"],
                message: 'Expected "true" or "false".'
            });
        }
    });

const configValidationOutputSchema = z
    .strictObject({
        ok: z.boolean(),
        issues: z.array(z.string()).readonly(),
        consumerStatus: configReadStatusSchema,
        workspacesStatus: configReadStatusSchema,
        workspaceCount: z.number().int().nonnegative()
    })
    .readonly();

const workspaceDiscoveryOutputSchema = z
    .strictObject({
        scanRoots: z.array(z.string()).readonly(),
        workspaces: z.array(workspaceCatalogEntrySchema).readonly()
    })
    .readonly();

const repositoryBootstrapOptionsSchema = z.strictObject({
    check: z.boolean().default(false)
});

const contractRenderOptionsSchema = z.strictObject({
    output: z.string().min(1),
    subagentsDir: z.string().optional(),
    rootConfig: z.string().optional(),
    contract: z.string().optional(),
    check: z.boolean().default(false)
});

const mcpRenderOptionsSchema = z.strictObject({
    mcpSource: z.string().min(1),
    output: z.string().min(1),
    check: z.boolean().default(false)
});

const renderOutputSchema = z
    .strictObject({
        target: z.enum(["contract", "mcp"]),
        output: z.string(),
        checked: z.boolean()
    })
    .readonly();

/**
Create the Incur command group for local consumer configuration.
*/
function renderComposeUserConfig(result: z.infer<typeof composeUserConfigResultSchema>): string {
    switch (result.status) {
        case "written": {
            return `composed user-level config into ${result.outputPath}`;
        }
        case "matches": {
            return `ok composed config matches ${result.outputPath}`;
        }
        case "would-create": {
            return `ok bootstrap target absent: ${result.outputPath} (would be created with ${result.bytes} bytes)`;
        }
        case "drift": {
            return composeUserConfigDriftMessage(result);
        }
        default: {
            return composeUserConfigDriftMessage(result);
        }
    }
}

export function createConfigCli(isMcpVisible = false) {
    return Cli.create("config", {
        description: "Read and update local consumer settings and workspace configuration.",
        ...(!isMcpVisible && { mcp: false })
    })
        .command("show", {
            description: "Read the local consumer configuration and registered workspace catalog.",
            options: z.strictObject({}),
            output: configStatusOutputSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: () => readConfigStatus(),
            render: renderConfigStatus
        })
        .command("init", {
            description: "Create local consumer and workspace configuration files, preserving existing files.",
            options: configInitOptionsSchema,
            output: z
                .strictObject({
                    consumerPath: z.string(),
                    consumerCreated: z.boolean(),
                    workspacePath: z.string(),
                    workspaceCreated: z.boolean()
                })
                .readonly(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options }) =>
                initializeConfig({
                    ...(options.automationRepo !== undefined && { automationRepository: options.automationRepo }),
                    ...(options.defaultOwner !== undefined && { defaultOwner: options.defaultOwner }),
                    ...(options.tokenSecret !== undefined && { tokenSecretName: options.tokenSecret }),
                    ...(options.orgName !== undefined && { organisationName: options.orgName }),
                    ...(options.orgSlug !== undefined && { organisationSlug: options.orgSlug }),
                    ...(options.commandProfile !== undefined && { commandProfile: options.commandProfile }),
                    roots: options.root
                }),
            render: (result) =>
                [
                    `Initialized consumer config at ${result.consumerPath} (${result.consumerCreated ? "created" : "preserved"})`,
                    `Initialized workspace catalog at ${result.workspacePath} (${result.workspaceCreated ? "created" : "preserved"})`
                ].join("\n")
        })
        .command("set", {
            description: "Update one supported local consumer setting.",
            args: configSetArgumentsSchema,
            output: z.strictObject({ key: z.string() }).readonly(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ args }) => updateConfigSetting(args.key, args.value),
            render: ({ key }) => `Updated ${key}`
        })
        .command("validate", {
            description: "Validate consumer settings, workspace entries, command profiles, and validation profiles.",
            options: z.strictObject({}),
            output: configValidationOutputSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: ({ error }) => {
                const result = validateConfig();
                if (!result.ok) {
                    return error({
                        code: "invalid_configuration",
                        message: result.issues.join("\n"),
                        exitCode: 1
                    });
                }
                return result;
            },
            render: (result) => `Configuration valid (${result.workspaceCount} registered workspaces, consumer config ${result.consumerStatus}).`
        })
        .command("import", {
            description: "Import a local consumer and workspace configuration bundle from a JSON file.",
            options: z.strictObject({ file: z.string().min(1) }),
            output: z.strictObject({ file: z.string() }).readonly(),
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options }) => importConfigBundle(options.file),
            render: ({ file }) => `Imported consumer configuration from ${file}`
        })
        .command("compose", {
            description: "Compose the local Codex config from AutoDev's portable source and machine-local state.",
            options: configComposeOptionsSchema,
            output: composeUserConfigResultSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options, error }) => {
                const result = composeUserConfigToFile(
                    options.portableSource,
                    options.mcpSource,
                    options.rootRole,
                    options.existingConfig,
                    options.output,
                    options.check,
                    {
                        bundledPlugins: listBundledPlugins(path.dirname(options.existingConfig)),
                        ...(options.permissionsSource !== undefined && { permissionsSource: options.permissionsSource })
                    }
                );
                if (result.status === "drift") {
                    return error({
                        code: "configuration_drift",
                        message: composeUserConfigDriftMessage(result),
                        exitCode: 1
                    });
                }
                return result;
            },
            render: renderComposeUserConfig
        });
}

const workspaceDiscoveryOptionsSchema = z.strictObject({
    root: z
        .array(z.string())
        .default([])
        .describe("One-off root directory to scan; repeat to scan multiple roots, replacing configured and default roots for this run.")
});

/**
Create the Incur command group for local workspace discovery.
*/
export function createWorkspacesCli(isMcpVisible = false) {
    return Cli.create("workspaces", {
        description: "Discover local workspace checkout candidates.",
        ...(!isMcpVisible && { mcp: false })
    }).command("discover", {
        description: "Scan configured roots for local Git repositories and project directories.",
        options: workspaceDiscoveryOptionsSchema,
        output: workspaceDiscoveryOutputSchema,
        ...(!isMcpVisible && { mcp: false }),
        run: ({ options }) => discoverWorkspaces(options.root),
        render: ({ workspaces }) =>
            [
                `Discovered ${workspaces.length} workspace(s):`,
                ...workspaces.map(
                    (entry) => `  ${entry.id} (${entry.kind}, branch=${entry.baseBranch}, profile=${entry.commandProfile}) -> ${entry.localPath}`
                )
            ].join("\n")
    });
}

/**
Create the Incur command group for repository bootstrap.
*/
export function createRepositoryCli(isMcpVisible = false) {
    return Cli.create("repo", {
        description: "Reconcile local repository tooling configuration.",
        ...(!isMcpVisible && { mcp: false })
    }).command("bootstrap", {
        description: "Apply or check repository-local exclusions for development tools.",
        args: z.strictObject({
            repoRoot: z.string().min(1).optional()
        }),
        options: repositoryBootstrapOptionsSchema,
        output: z.strictObject({ exitCode: z.number().int() }).readonly(),
        ...(!isMcpVisible && { mcp: false }),
        run: ({ args, options, error }) => {
            const result = runRepositoryBootstrap({
                check: options.check,
                ...(args.repoRoot !== undefined && { repoRoot: args.repoRoot })
            });
            if (result.exitCode !== 0) {
                return error({
                    code: "repository_bootstrap_failed",
                    message: result.error ?? `Repository bootstrap exited with code ${result.exitCode}.`,
                    exitCode: result.exitCode
                });
            }
            return result;
        },
        render: () => "Repository bootstrap completed."
    });
}

const checkOutputSchema = z
    .strictObject({
        nodeVersion: z.string(),
        checked: z.array(z.string()).readonly()
    })
    .readonly();

/**
Create the Incur root command for the repository readiness check.
*/
export function createCheckCli(isMcpVisible = false) {
    return Cli.create("check", {
        description: "Check the local AutoDev checkout and supported Node runtime.",
        options: z.strictObject({}),
        output: checkOutputSchema,
        ...(!isMcpVisible && { mcp: false }),
        run: ({ error }) => {
            try {
                requireSupportedNodeRuntime(repositoryRoot);
            } catch (error_) {
                return error({
                    code: "unsupported_node_runtime",
                    message: errorMessage(error_),
                    exitCode: 2
                });
            }

            const expectedFiles = [
                ["role subagents", path.join(repositoryRoot, SUBAGENTS_SOURCE)],
                ["execution contract", path.join(repositoryRoot, "config/execution-contract.json")],
                ["portable configuration", path.join(repositoryRoot, ".rulesync/mcp.jsonc")]
            ] as const;
            const missingFile = expectedFiles.find(([, filePath]) => !existsSync(filePath));
            if (missingFile) {
                return error({
                    code: "repository_check_failed",
                    message: `${missingFile[0]} is missing: ${missingFile[1]}`,
                    exitCode: 2
                });
            }

            const diffCheck = runCommandSync("git", ["diff", "--check"], {
                cwd: repositoryRoot,
                stdio: "ignore"
            });
            if (diffCheck.status !== 0) {
                return error({
                    code: "repository_check_failed",
                    message: diffCheck.error?.message ?? "git diff --check failed",
                    exitCode: 1
                });
            }
            return {
                nodeVersion: process.versions.node,
                checked: expectedFiles.map(([, filePath]) => path.relative(repositoryRoot, filePath))
            };
        },
        render: ({ nodeVersion }) => `AutoDev check passed on Node ${nodeVersion}`
    });
}

/**
Create the Incur command group for generated repository configuration files.
*/
export function createRenderCli(isMcpVisible = false) {
    return Cli.create("render", {
        description: "Render generated repository contracts and MCP catalogues.",
        ...(!isMcpVisible && { mcp: false })
    })
        .command("contract", {
            description: "Generate or verify the execution contract from canonical role and MCP configuration.",
            options: contractRenderOptionsSchema,
            output: renderOutputSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options, error }) => {
                const subagentsDirectory = options.subagentsDir ?? path.join(repositoryRoot, SUBAGENTS_SOURCE);
                const rootConfig = options.rootConfig ?? path.join(repositoryRoot, ".rulesync/mcp.jsonc");
                const contract = options.contract ?? path.join(repositoryRoot, "config/execution-contract.json");
                const renderInput = {
                    subagentsDirectory,
                    rootConfigPath: rootConfig,
                    contractPath: contract,
                    outputPath: options.output
                };
                if (options.check) {
                    if (!isExecutionContractCurrent(renderInput)) {
                        return error({
                            code: "execution_contract_drift",
                            message: `execution contract drift detected: ${options.output}`,
                            exitCode: 1
                        });
                    }
                    return { target: "contract" as const, output: options.output, checked: true };
                }
                writeExecutionContractToFile(renderInput);
                return { target: "contract" as const, output: options.output, checked: false };
            },
            render: ({ output, checked }) => (checked ? `execution contract check passed: ${output}` : `rendered execution contract into ${output}`)
        })
        .command("mcp", {
            description: "Generate or verify the bridge MCP catalogue from its RuleSync declaration.",
            options: mcpRenderOptionsSchema,
            output: renderOutputSchema,
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options, error }) => {
                if (options.check) {
                    if (!isBridgeMcpCatalogueCurrent(options.mcpSource, options.output)) {
                        return error({
                            code: "bridge_mcp_catalogue_drift",
                            message: `bridge MCP catalogue is missing or drifted: ${options.output}`,
                            exitCode: 1
                        });
                    }
                    return { target: "mcp" as const, output: options.output, checked: true };
                }
                writeBridgeMcpCatalogueToFile(options.mcpSource, options.output);
                return { target: "mcp" as const, output: options.output, checked: false };
            },
            render: ({ output, checked }) => (checked ? `ok bridge MCP catalogue ${output}` : `rendered bridge MCP catalogue into ${output}`)
        });
}

function nullableString(value: string): string | null {
    return value === "null" || value === "" ? null : value;
}

function renderConfigStatus(payload: ReturnType<typeof readConfigStatus>): string {
    return [
        `Consumer config: ${payload.paths.consumer} (${payload.consumerStatus})`,
        `Workspace catalog: ${payload.paths.workspaces} (${payload.workspacesStatus}, ${payload.workspaces.length} workspaces)`,
        `Scheduler policy: ${payload.paths.weights}`,
        `Validation profiles: ${payload.paths.validationProfiles}`,
        `GitHub automation repo: ${payload.consumer.github.automationRepository ?? "(unconfigured)"}`,
        `GitHub default owner: ${payload.consumer.github.defaultOwner ?? "(unconfigured)"}`,
        `GitHub token secret: ${payload.consumer.github.tokenSecretName}`,
        `Discovery roots: ${payload.consumer.discovery.roots.join(", ") || "(defaults only)"}`,
        `OpenLIT organisation: ${payload.consumer.openlit.organisationName} (${payload.consumer.openlit.organisationSlug})`,
        `Default command profile: ${payload.consumer.commandProfile ?? "(auto-detect per workspace)"}`
    ].join("\n");
}
