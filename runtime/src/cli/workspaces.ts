import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    loadEffectiveConsumerConfig,
    readRepositoryWorkspaceId,
    type WorkspaceCatalogEntry,
    type WorkspaceCatalogKind
} from "@simulatorlife/autodev-data";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { resolveWorkspaceCatalogEntryDefaults } from "../operations/workspace-catalog.ts";

const DEFAULT_SCAN_SUBDIRS = ["Desktop", "Developer", "Documents", "Projects", "Code", "GitHub", "src", "workspace", "Workspace"] as const;
const IGNORED_DIRECTORY_NAMES = new Set(["node_modules", "dist", "build", ".next", "target", ".git", "vendor", "Library"]);
const COLLATOR = new Intl.Collator();
const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

function isGitOrProjectDirectory(directory: string): boolean {
    if (existsSync(path.join(directory, ".git"))) return true;
    return ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"].some((marker) => existsSync(path.join(directory, marker)));
}

function scanDirectory(rootDirectory: string, depth: number, results: Set<string>): void {
    if (!existsSync(rootDirectory)) return;
    try {
        if (!statSync(rootDirectory).isDirectory()) return;
    } catch {
        return;
    }
    if (isGitOrProjectDirectory(rootDirectory)) {
        results.add(path.resolve(rootDirectory));
        return;
    }
    if (depth <= 0) return;
    try {
        const entries = readdirSync(rootDirectory, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
            scanDirectory(path.join(rootDirectory, entry.name), depth - 1, results);
        }
    } catch {
        // Skip unreadable directories.
    }
}

function slugFromDirectoryName(name: string): string {
    const cleaned = name
        .toLowerCase()
        .replaceAll(/[^a-z0-9._-]+/gu, "-")
        .replaceAll(/^-+|-+$/gu, "");
    return cleaned || "workspace";
}

function buildDiscoveredWorkspaceEntry(directory: string, seenIds: Set<string>): WorkspaceCatalogEntry {
    const remoteId = readRepositoryWorkspaceId(directory);
    const kind: WorkspaceCatalogKind = remoteId ? "github" : "local";
    let id = remoteId ?? `local/${slugFromDirectoryName(path.basename(directory))}`;
    if (seenIds.has(id)) {
        id = `local/${slugFromDirectoryName(path.basename(directory))}-${Buffer.from(directory).toString("hex").slice(0, 6)}`;
    }
    seenIds.add(id);
    return resolveWorkspaceCatalogEntryDefaults(repositoryRoot, {
        id,
        enabled: true,
        agentRoles: null,
        kind,
        localPath: directory,
        ...(kind === "local" && { visibility: "local" as const })
    });
}

export interface WorkspaceDiscoveryResult {
    readonly scanRoots: readonly string[];
    readonly workspaces: readonly WorkspaceCatalogEntry[];
}

/**
Scan configured home-directory roots and return candidate checkout records.
*/
export function discoverWorkspaces(customRoots: readonly string[] = []): WorkspaceDiscoveryResult {
    const consumer = loadEffectiveConsumerConfig();
    const home = process.env.HOME?.trim() || homedir();
    const scanRoots =
        customRoots.length > 0
            ? [...customRoots.map((root) => path.resolve(root))]
            : Array.from(
                  new Set([
                      ...consumer.discovery.roots,
                      ...(consumer.discovery.includeDefaultDirectories ? DEFAULT_SCAN_SUBDIRS.map((name) => path.join(home, name)) : [])
                  ])
              );

    const projectDirectories = new Set<string>();
    for (const root of scanRoots) scanDirectory(root, 2, projectDirectories);

    const workspaces: WorkspaceCatalogEntry[] = [];
    const seenIds = new Set<string>();
    for (const directory of [...projectDirectories].sort(COLLATOR.compare)) {
        workspaces.push(buildDiscoveredWorkspaceEntry(directory, seenIds));
    }
    return { scanRoots, workspaces };
}
