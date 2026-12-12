import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    loadEffectiveConsumerConfig,
    readRepositoryWorkspaceId,
    type WorkspaceCatalogEntry,
    type WorkspaceCatalogKind
} from "@simulatorlife/autodev-data";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { resolveWorkspaceCatalogEntryDefaults } from "../operations/workspace-catalog.ts";
import { unsupportedChoice } from "./command-choice.ts";
import { printWorkspaceScriptsCommand } from "./workspace-scripts.ts";

export const WORKSPACE_SUBCOMMANDS = ["discover", "scripts"] as const;

const DEFAULT_SCAN_SUBDIRS = ["Desktop", "Developer", "Documents", "Projects", "Code", "GitHub", "src", "workspace", "Workspace"] as const;
const IGNORED_DIRECTORY_NAMES = new Set(["node_modules", "dist", "build", ".next", "target", ".git", "vendor", "Library"]);
const COLLATOR = new Intl.Collator();
const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

function takeOptionValue(arguments_: readonly string[], index: number, flag: string): string {
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) {
        throw new ConfigError(`Missing value for ${flag}`);
    }
    return value;
}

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

interface DiscoverOptions {
    readonly customRoots: string[];
    readonly isAsJson: boolean;
}

function parseDiscoverOptions(arguments_: readonly string[]): DiscoverOptions {
    const customRoots: string[] = [];
    let isAsJson = false;
    for (let index = 0; index < arguments_.length; index += 1) {
        const token = arguments_[index]!;
        if (token === "--root") {
            customRoots.push(path.resolve(takeOptionValue(arguments_, index, token)));
            index += 1;
        } else if (token === "--json") {
            isAsJson = true;
        } else {
            throw new ConfigError(`Unknown workspaces discover option: ${token}`);
        }
    }
    return { customRoots, isAsJson };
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

function discoverWorkspaces(arguments_: readonly string[]): number {
    const { customRoots, isAsJson } = parseDiscoverOptions(arguments_);
    const consumer = loadEffectiveConsumerConfig();
    const home = process.env.HOME?.trim() || homedir();
    const scanRoots =
        customRoots.length > 0
            ? customRoots
            : Array.from(
                  new Set([
                      ...consumer.discovery.roots,
                      ...(consumer.discovery.includeDefaultDirectories ? DEFAULT_SCAN_SUBDIRS.map((name) => path.join(home, name)) : [])
                  ])
              );

    const projectDirectories = new Set<string>();
    for (const root of scanRoots) {
        scanDirectory(root, 2, projectDirectories);
    }

    const sortedDirectories = [...projectDirectories].sort(COLLATOR.compare);
    const discovered: WorkspaceCatalogEntry[] = [];
    const seenIds = new Set<string>();
    for (const directory of sortedDirectories) {
        discovered.push(buildDiscoveredWorkspaceEntry(directory, seenIds));
    }

    if (isAsJson) {
        writeLine(JSON.stringify({ scanRoots, workspaces: discovered }, null, 2));
        return 0;
    }
    writeLine(`Discovered ${discovered.length} workspace(s):`);
    for (const entry of discovered) {
        writeLine(`  ${entry.id} (${entry.kind}, branch=${entry.baseBranch}, profile=${entry.commandProfile}) -> ${entry.localPath}`);
    }
    return 0;
}

export function dispatchWorkspacesCommand(subcommand: string, arguments_: readonly string[] = []): number {
    switch (subcommand) {
        case "discover": {
            return discoverWorkspaces(arguments_);
        }
        case "scripts": {
            return printWorkspaceScriptsCommand(arguments_);
        }
        default: {
            throw unsupportedChoice("workspaces subcommand", subcommand, WORKSPACE_SUBCOMMANDS);
        }
    }
}

function runCli(): void {
    try {
        const [subcommand = "", ...rest] = process.argv.slice(2);
        process.exitCode = dispatchWorkspacesCommand(subcommand, rest);
    } catch (error) {
        writeErrorLine(`autodev workspaces: ${errorMessage(error)}`);
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    runCli();
}
