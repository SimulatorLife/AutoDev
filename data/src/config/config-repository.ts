import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { WorkspaceEntry } from "@simulatorlife/autodev-core";

import { type ConsumerConfigRead, readConsumerConfig } from "./consumer-config.ts";
import {
    consumerConfigFilePath,
    resolveSchedulerPolicyFilePath,
    resolveValidationProfilesFilePath,
    resolveWorkspaceCatalogFilePath
} from "./consumer-paths.ts";
import { readWorkspaceCatalogFile } from "./workspace-catalog.ts";

const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export interface WorkspaceCatalogRead {
    readonly status: "valid" | "invalid" | "unavailable";
    readonly workspaces: readonly WorkspaceEntry[];
    /**
  The revision of the catalog file: the sha256 of its exact bytes, or null
  when the file could not be read.
  
  Optional because a stand-in catalog -- a fixture that names the workspaces
  it admits -- has no file behind it and no revision to publish.
  */
    readonly revision?: string | null;
}

export interface ConfigRepositoryOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly home?: string;
}

export class ConfigRepository {
    readonly repositoryRoot: string;
    readonly environment: NodeJS.ProcessEnv | undefined;
    readonly home: string | undefined;

    constructor(repositoryRoot: string = DEFAULT_REPO_ROOT, options?: ConfigRepositoryOptions) {
        this.repositoryRoot = repositoryRoot;
        this.environment = options?.environment;
        this.home = options?.home;
    }

    loadAgentRoles(): string[] {
        const contractPath = path.join(this.repositoryRoot, "config", "execution-contract.json");
        if (!existsSync(contractPath)) return [];
        try {
            const contract = JSON.parse(readFileSync(contractPath, "utf8")) as {
                roles?: unknown;
            };
            return contract.roles !== null && typeof contract.roles === "object" && !Array.isArray(contract.roles) ? Object.keys(contract.roles) : [];
        } catch {
            return [];
        }
    }

    consumerConfigPath(): string {
        return consumerConfigFilePath(this.environment, this.home);
    }

    readConsumerConfig(): ConsumerConfigRead {
        return readConsumerConfig({ environment: this.environment, home: this.home });
    }

    /**
  Where the canonical workspace catalog lives (consumer config directory when present, else repository fallback).
  */
    workspaceCatalogPath(): string {
        return resolveWorkspaceCatalogFilePath(this.repositoryRoot, this.environment, this.home);
    }

    schedulerPolicyPath(): string {
        return resolveSchedulerPolicyFilePath(this.repositoryRoot, this.environment, this.home);
    }

    validationProfilesPath(): string {
        return resolveValidationProfilesFilePath(this.repositoryRoot, this.environment, this.home);
    }

    /**
  Where the canonical permission policy lives under this repository root.
  
  The policy lives in `.rulesync/permissions.jsonc` (`codexcli` section)
  and is composed into `$CODEX_HOME/config.toml` via RuleSync.
  */
    permissionPolicyPath(): string {
        return path.join(this.repositoryRoot, ".rulesync", "permissions.jsonc");
    }

    readWorkspaceCatalog(): WorkspaceCatalogRead {
        const catalogPath = this.workspaceCatalogPath();
        // The catalog's schema is decided once, in the module that owns it. The
        // reader here decides nothing about what the file means: it says where
        // the file is and what came back.
        const read = readWorkspaceCatalogFile(catalogPath);
        if (read.status !== "valid") {
            return { status: read.status, workspaces: [], revision: read.revision };
        }
        return {
            status: "valid",
            workspaces: read.workspaces.map((workspace) => ({
                id: workspace.id,
                baseBranch: workspace.baseBranch,
                enabled: workspace.enabled,
                agentRoles: workspace.agentRoles,
                ...(workspace.kind !== undefined && { kind: workspace.kind }),
                ...(workspace.localPath !== undefined && { localPath: workspace.localPath }),
                ...(workspace.commandProfile !== undefined && { commandProfile: workspace.commandProfile }),
                ...(workspace.validationProfile !== undefined && { validationProfile: workspace.validationProfile }),
                ...(workspace.visibility !== undefined && { visibility: workspace.visibility }),
                ...(workspace.delivery !== undefined && { delivery: workspace.delivery })
            })),
            revision: read.revision
        };
    }
}
