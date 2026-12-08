/**
Standing workspace selection policy for authenticated external sessions.
This is not a project registry: projects are discovered from bounded local
development locations, and the same canonical admission checks apply to
registered and previously unknown projects.
*/
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";

import { ConfigRepository, readConsumerConfig, readRepositoryWorkspaceId } from "@simulatorlife/autodev-data";
import { isPathWithin, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { autodevHome } from "../shared/autodev-home.ts";
import { privateRead } from "../shared/private-service-files.ts";
import { admitWorkspace } from "./session-grant.ts";

export interface ExternalProjectPolicyContext {
    readonly home: string;
    readonly codexHome: string;
    readonly repositoryRoot: string;
}

export interface EligibleExternalProject {
    readonly id?: string;
    readonly name: string;
    readonly workspace: string;
}

const DEVELOPMENT_DIRECTORIES = ["Desktop", "Developer", "Documents", "Projects", "Code", "GitHub", "src"] as const;
const MAX_SCAN_ENTRIES = 512;
const MAX_PROJECTS = 128;
const STANDING_ROOTS_FILE = "external-workspace-roots.json";
/**
The order project paths are reported in.
*/
const PATH_COLLATOR = new Intl.Collator();
/**
An owner/repository identifier, as opposed to a bare project name.
*/
const OWNER_REPOSITORY_PATTERN = /^[^/\s\\]+\/[^/\s\\]+$/u;
const rootsSchema = z
    .object({
        version: z.literal(1),
        roots: z.array(z.string().refine(path.isAbsolute)).max(32)
    })
    .strict();

function physicalDirectory(directory: string): string | null {
    try {
        if (!lstatSync(directory).isDirectory()) return null;
        return realpathSync(directory);
    } catch {
        return null;
    }
}

function isVisibleDirectoryName(name: string): boolean {
    return (
        !name.startsWith(".") &&
        !["Library", "Applications", "Downloads", "Movies", "Music", "Pictures", "Public", "node_modules", "vendor"].includes(name)
    );
}

function hasProjectMarker(directory: string): boolean {
    for (const marker of [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod"]) {
        try {
            const stat = lstatSync(path.join(directory, marker));
            if (stat.isFile() || (marker === ".git" && stat.isDirectory())) return true;
        } catch {
            // A missing marker does not establish project eligibility.
        }
    }
    return false;
}

function directories(parent: string, budget: { remaining: number }): string[] {
    if (budget.remaining <= 0) return [];
    const result: string[] = [];
    try {
        const directory = opendirSync(parent);
        try {
            while (budget.remaining > 0) {
                const entry = directory.readSync();
                if (!entry) break;
                budget.remaining -= 1;
                if (entry.isDirectory() && isVisibleDirectoryName(entry.name)) {
                    result.push(path.join(parent, entry.name));
                }
            }
        } finally {
            directory.closeSync();
        }
    } catch {
        // Unreadable locations are not eligible for discovery.
    }
    return result.sort((a, b) => PATH_COLLATOR.compare(a, b));
}

export function createExternalProjectPolicy(context: ExternalProjectPolicyContext) {
    const home = realpathSync(context.home);
    const protectedRoots = {
        home,
        configuration: [
            context.codexHome,
            autodevHome({
                ...process.env,
                HOME: home,
                CODEX_HOME: context.codexHome
            }),
            ...[".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config", "Library"].map((name) => path.join(home, name))
        ]
    };
    const trustedRepository = physicalDirectory(context.repositoryRoot);
    const policyFile = path.join(context.codexHome, "mcp-gateway", STANDING_ROOTS_FILE);

    function admittedDirectory(directory: string): string | null {
        const physical = physicalDirectory(directory);
        if (!physical) return null;
        const admitted = admitWorkspace(physical, protectedRoots);
        return "workspace" in admitted ? admitted.workspace : null;
    }

    function developmentParents(): string[] {
        const consumerEnvironment = {
            ...process.env,
            HOME: home,
            CODEX_HOME: context.codexHome
        };
        const consumerRead = readConsumerConfig({ environment: consumerEnvironment, home });
        const includeDefaults = consumerRead.status === "valid" ? consumerRead.config.discovery.includeDefaultDirectories : true;
        const consumerRoots = consumerRead.status === "valid" ? consumerRead.config.discovery.roots : [];
        const raw = privateRead(policyFile);
        const legacyRoots = raw ? rootsSchema.parse(JSON.parse(raw)).roots : [];
        const defaults = includeDefaults ? DEVELOPMENT_DIRECTORIES.map((name) => path.join(home, name)) : [];
        const candidates = Array.from(new Set([...defaults, ...consumerRoots, ...legacyRoots]));
        return candidates
            .map((configured) => {
                const physical = admittedDirectory(configured);
                return physical && physical === configured ? physical : null;
            })
            .filter((physical): physical is string => physical !== null);
    }

    function isEligible(workspace: string, parents: readonly string[]): boolean {
        if (admittedDirectory(workspace) !== workspace) return false;
        if (workspace === trustedRepository) return true;
        if (!hasProjectMarker(workspace)) return false;
        const isWithinDepth = (parent: string, depth: number): boolean => {
            if (workspace === parent || !isPathWithin(parent, workspace)) return false;
            const segments = path.relative(parent, workspace).split(path.sep);
            return segments.length <= depth && segments.every(isVisibleDirectoryName);
        };
        // A root selected as a container must never be admitted as a project.
        if (parents.includes(workspace)) return false;
        return isWithinDepth(home, 1) || parents.some((parent) => isWithinDepth(parent, 2));
    }

    function discover(): {
        projects: EligibleExternalProject[];
        complete: boolean;
    } {
        const parents = developmentParents();
        const projects = new Set<string>();
        const budget = { remaining: MAX_SCAN_ENTRIES };
        const add = (candidate: string) => {
            if (projects.size >= MAX_PROJECTS) return;
            if (isEligible(candidate, parents)) projects.add(candidate);
        };
        if (trustedRepository) add(trustedRepository);
        for (const candidate of directories(home, budget)) add(candidate);
        // Bound the total work and never recursively crawl the host.
        const scanParent = (parent: string): void => {
            for (const candidate of directories(parent, budget)) {
                add(candidate);
                if (!projects.has(candidate)) {
                    for (const child of directories(candidate, budget)) add(child);
                }
                if (projects.size >= MAX_PROJECTS) return;
            }
        };
        for (const parent of parents) {
            scanParent(parent);
            if (projects.size >= MAX_PROJECTS || budget.remaining <= 0) break;
        }
        const consumerEnvironment = {
            ...process.env,
            HOME: home,
            CODEX_HOME: context.codexHome
        };
        const registeredCatalog = new ConfigRepository(context.repositoryRoot, {
            environment: consumerEnvironment,
            home
        }).readWorkspaceCatalog();
        const registeredByPath = new Map<string, string>();
        if (registeredCatalog.status === "valid") {
            for (const entry of registeredCatalog.workspaces) {
                if (!entry.localPath) continue;
                const physicalEntryPath = physicalDirectory(entry.localPath) ?? path.resolve(entry.localPath);
                registeredByPath.set(physicalEntryPath, entry.id);
            }
        }
        return {
            projects: [...projects]
                .sort((a, b) => PATH_COLLATOR.compare(a, b))
                .map((workspace) => {
                    const id = registeredByPath.get(workspace) ?? readRepositoryWorkspaceId(workspace) ?? undefined;
                    return {
                        ...(id !== undefined && { id }),
                        name: path.basename(workspace),
                        workspace
                    };
                }),
            complete: budget.remaining > 0 && projects.size < MAX_PROJECTS
        };
    }

    function resolveAbsolute(value: string, isContaining: boolean, parents: string[]): string[] {
        let physical: string;
        try {
            physical = resolvePathWithExistingAncestor(value);
        } catch {
            throw new Error("The nominated workspace path could not be resolved.");
        }
        const lexical = path.resolve(value);
        if (lexical !== physical) throw new Error("Workspace selection cannot follow a redirected path.");
        if (!isContaining) return isEligible(lexical, parents) ? [lexical] : [];
        const matches: string[] = [];
        for (let candidate = lexical; ; candidate = path.dirname(candidate)) {
            if (isEligible(candidate, parents)) matches.push(candidate);
            if (candidate === path.dirname(candidate)) break;
        }
        return matches;
    }

    function resolveDiscovered(value: string, isMatchingById: boolean): string[] {
        const discovered = discover();
        if (!discovered.complete) {
            throw new Error("Project discovery reached its bound; use an exact eligible workspace path.");
        }
        if (isMatchingById) {
            return discovered.projects.filter(({ id }) => id?.toLowerCase() === value.toLowerCase()).map(({ workspace }) => workspace);
        }
        return discovered.projects.filter(({ name }) => name.toLowerCase() === value.toLowerCase()).map(({ workspace }) => workspace);
    }

    function resolve(nomination: string, isContaining = false): string {
        const value = nomination.trim();
        if (!value || value.length > 4096) throw new Error("A project name or absolute workspace path is required.");
        let matches: string[] = [];
        if (path.isAbsolute(value)) {
            matches = resolveAbsolute(value, isContaining, developmentParents());
        } else if (!isContaining && OWNER_REPOSITORY_PATTERN.test(value)) {
            matches = resolveDiscovered(value, true);
        } else if (!isContaining && !value.includes("/") && !value.includes("\\")) {
            matches = resolveDiscovered(value, false);
        }
        if (matches.length !== 1) {
            throw new Error(
                matches.length > 1
                    ? "Workspace selection is ambiguous; use an exact eligible project directory or owner/repo identifier."
                    : "Workspace is not eligible under the standing external project policy; call list_workspaces."
            );
        }
        return matches[0]!;
    }

    return {
        list: () => discover().projects,
        resolve,
        isEligible: (workspace: string) => isEligible(workspace, developmentParents())
    };
}

export type ExternalProjectPolicy = ReturnType<typeof createExternalProjectPolicy>;
