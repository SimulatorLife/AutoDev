import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    ConfigRepository,
    ensureWorkspaceCatalogFile,
    loadEffectiveConsumerConfig,
    readRepositoryWorkspaceId,
    removeWorkspaceCatalogEntry,
    updateWorkspaceCatalogEntry,
    upsertWorkspaceCatalogEntry,
    type WorkspaceCatalogEntry,
    type WorkspaceCatalogKind,
    type WorkspaceCatalogVisibility,
    writableWorkspaceCatalogFilePath
} from "@simulatorlife/autodev-data";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { parseCommandCatalogueText } from "../mcp/commands-catalogue.ts";
import { detectWorkspaceCommandProfile } from "../mcp/commands-main.ts";
import { unsupportedChoice } from "./command-choice.ts";

export const WORKSPACE_SUBCOMMANDS = ["list", "discover", "add", "remove", "enable", "disable"] as const;

const DEFAULT_SCAN_SUBDIRS = ["Desktop", "Developer", "Documents", "Projects", "Code", "GitHub", "src", "workspace", "Workspace"] as const;
const IGNORED_DIRECTORY_NAMES = new Set(["node_modules", "dist", "build", ".next", "target", ".git", "vendor", "Library"]);
const REMOTE_HEAD_PREFIX = /^refs\/remotes\/origin\//u;
const COLLATOR = new Intl.Collator();
const VALID_VISIBILITIES = new Set<string>(["public", "private", "local"]);
const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

function takeOptionValue(arguments_: readonly string[], index: number, flag: string): string {
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) {
        throw new ConfigError(`Missing value for ${flag}`);
    }
    return value;
}

function detectBaseBranch(directory: string): string {
    const remoteHead = runCommandSync("git", ["-C", directory, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], {
        stdio: ["ignore", "pipe", "ignore"]
    });
    if (remoteHead.status === 0 && remoteHead.stdout) {
        const reference = String(remoteHead.stdout).trim();
        const branch = reference.replace(REMOTE_HEAD_PREFIX, "");
        if (branch) return branch;
    }
    const currentBranch = runCommandSync("git", ["-C", directory, "rev-parse", "--abbrev-ref", "HEAD"], {
        stdio: ["ignore", "pipe", "ignore"]
    });
    if (currentBranch.status === 0 && currentBranch.stdout) {
        const branch = String(currentBranch.stdout).trim();
        if (branch && branch !== "HEAD") return branch;
    }
    return "main";
}

function detectProfiles(directory: string): { readonly commandProfile: string; readonly validationProfile: string } {
    const commandsPath = path.join(repositoryRoot, "config", "commands.json");
    if (existsSync(commandsPath)) {
        try {
            const catalogue = parseCommandCatalogueText(readFileSync(commandsPath, "utf8"));
            const commandProfile = detectWorkspaceCommandProfile(directory, catalogue) ?? "none";
            return {
                commandProfile,
                validationProfile: commandProfile === "autodev" ? "pnpm-monorepo" : commandProfile
            };
        } catch {
            // Fall through to simple heuristics.
        }
    }
    if (existsSync(path.join(directory, "pnpm-lock.yaml"))) return { commandProfile: "pnpm-node", validationProfile: "pnpm-node" };
    if (existsSync(path.join(directory, "package.json"))) return { commandProfile: "npm-node", validationProfile: "npm-node" };
    if (existsSync(path.join(directory, "pyproject.toml"))) return { commandProfile: "python-uv", validationProfile: "python-uv" };
    if (existsSync(path.join(directory, "Cargo.toml"))) return { commandProfile: "rust-cargo", validationProfile: "rust-cargo" };
    if (existsSync(path.join(directory, "go.mod"))) return { commandProfile: "go", validationProfile: "go" };
    return { commandProfile: "none", validationProfile: "none" };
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

function listWorkspaces(arguments_: readonly string[]): number {
    const isAsJson = arguments_.includes("--json");
    const repository = new ConfigRepository(repositoryRoot);
    const catalogPath = repository.workspaceCatalogPath();
    const read = repository.readWorkspaceCatalog();
    if (isAsJson) {
        writeLine(JSON.stringify({ path: catalogPath, status: read.status, workspaces: read.workspaces }, null, 2));
        return read.status === "invalid" ? 1 : 0;
    }
    writeLine(`Workspace catalog (${read.status}): ${catalogPath}`);
    if (read.workspaces.length === 0) {
        writeLine("No workspaces registered. Run `pnpm autodev -- workspaces discover --register` or `autodev workspaces add <owner/repo>`.");
        return read.status === "invalid" ? 1 : 0;
    }
    for (const workspace of read.workspaces) {
        const kind = workspace.kind ?? "github";
        const state = workspace.enabled ? "enabled" : "disabled";
        const profile = workspace.commandProfile ? ` profile=${workspace.commandProfile}` : "";
        const local = workspace.localPath ? ` path=${workspace.localPath}` : "";
        writeLine(`  ${workspace.id} [${kind}, ${state}, branch=${workspace.baseBranch}${profile}${local}]`);
    }
    return 0;
}

interface DiscoverOptions {
    readonly customRoots: string[];
    readonly isRegister: boolean;
    readonly isAsJson: boolean;
}

function parseDiscoverOptions(arguments_: readonly string[]): DiscoverOptions {
    const customRoots: string[] = [];
    let isRegister = false;
    let isAsJson = false;
    for (let index = 0; index < arguments_.length; index += 1) {
        const token = arguments_[index]!;
        if (token === "--root") {
            customRoots.push(path.resolve(takeOptionValue(arguments_, index, token)));
            index += 1;
        } else if (token === "--register") {
            isRegister = true;
        } else if (token === "--json") {
            isAsJson = true;
        } else {
            throw new ConfigError(`Unknown workspaces discover option: ${token}`);
        }
    }
    return { customRoots, isRegister, isAsJson };
}

function buildDiscoveredWorkspaceEntry(directory: string, seenIds: Set<string>): WorkspaceCatalogEntry {
    const remoteId = readRepositoryWorkspaceId(directory);
    const kind: WorkspaceCatalogKind = remoteId ? "github" : "local";
    let id = remoteId ?? `local/${slugFromDirectoryName(path.basename(directory))}`;
    if (seenIds.has(id)) {
        id = `local/${slugFromDirectoryName(path.basename(directory))}-${Buffer.from(directory).toString("hex").slice(0, 6)}`;
    }
    seenIds.add(id);
    const profiles = detectProfiles(directory);
    return {
        id,
        baseBranch: detectBaseBranch(directory),
        enabled: true,
        agentRoles: null,
        kind,
        localPath: directory,
        commandProfile: profiles.commandProfile,
        validationProfile: profiles.validationProfile,
        ...(kind === "local" && { visibility: "local" as const })
    };
}

function discoverWorkspaces(arguments_: readonly string[]): number {
    const { customRoots, isRegister, isAsJson } = parseDiscoverOptions(arguments_);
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

    if (isRegister) {
        const target = writableWorkspaceCatalogFilePath();
        ensureWorkspaceCatalogFile(target);
        for (const entry of discovered) {
            upsertWorkspaceCatalogEntry(target, entry);
        }
    }

    if (isAsJson) {
        writeLine(JSON.stringify({ registered: isRegister, scanRoots, workspaces: discovered }, null, 2));
        return 0;
    }
    writeLine(`Discovered ${discovered.length} workspace(s)${isRegister ? " and registered them" : ""}:`);
    for (const entry of discovered) {
        writeLine(`  ${entry.id} (${entry.kind}, branch=${entry.baseBranch}, profile=${entry.commandProfile}) -> ${entry.localPath}`);
    }
    return 0;
}

interface AddWorkspaceOptions {
    kind?: WorkspaceCatalogKind;
    baseBranch?: string;
    isEnabled: boolean;
    localPath?: string;
    commandProfile?: string;
    validationProfile?: string;
    visibility?: WorkspaceCatalogVisibility;
    agentRoles: readonly string[] | null;
}

function applyAddWorkspaceOption(arguments_: readonly string[], index: number, options: AddWorkspaceOptions): number {
    const token = arguments_[index]!;
    if (token === "--disabled") {
        options.isEnabled = false;
        return index;
    }
    const value = takeOptionValue(arguments_, index, token);
    switch (token) {
        case "--kind": {
            if (value !== "github" && value !== "local") throw new ConfigError(`Invalid workspace kind: ${value}`);
            options.kind = value;
            return index + 1;
        }
        case "--base-branch": {
            options.baseBranch = value;
            return index + 1;
        }
        case "--local-path": {
            options.localPath = path.resolve(value);
            return index + 1;
        }
        case "--command-profile": {
            options.commandProfile = value;
            return index + 1;
        }
        case "--validation-profile": {
            options.validationProfile = value;
            return index + 1;
        }
        case "--visibility": {
            if (!VALID_VISIBILITIES.has(value)) throw new ConfigError(`Invalid workspace visibility: ${value}`);
            options.visibility = value as WorkspaceCatalogVisibility;
            return index + 1;
        }
        case "--roles": {
            options.agentRoles =
                value === "null"
                    ? null
                    : value
                          .split(",")
                          .map((role) => role.trim())
                          .filter(Boolean);
            return index + 1;
        }
        default: {
            throw new ConfigError(`Unknown workspaces add option: ${token}`);
        }
    }
}

function addWorkspace(arguments_: readonly string[]): number {
    const rawId = arguments_[0];
    if (!rawId || rawId.startsWith("--")) {
        throw new ConfigError(
            "Usage: autodev workspaces add <owner/repo|local/slug> [--base-branch <branch>] [--disabled] [--kind github|local] [--local-path <abs-path>] [--command-profile <profile>] [--validation-profile <profile>] [--visibility public|private|local]"
        );
    }
    const options: AddWorkspaceOptions = { isEnabled: true, agentRoles: null };
    for (let index = 1; index < arguments_.length; index += 1) {
        index = applyAddWorkspaceOption(arguments_, index, options);
    }

    const id = options.kind === "local" && !rawId.includes("/") ? `local/${rawId}` : rawId;
    const effectiveKind = options.kind ?? (id.startsWith("local/") ? "local" : "github");
    const inferredBranch = options.baseBranch ?? (options.localPath ? detectBaseBranch(options.localPath) : "main");
    const detected = options.localPath ? detectProfiles(options.localPath) : undefined;
    const resolvedCommandProfile = options.commandProfile ?? detected?.commandProfile;
    const resolvedValidationProfile = options.validationProfile ?? detected?.validationProfile;
    const resolvedVisibility = options.visibility ?? (effectiveKind === "local" ? "local" : undefined);
    const entry: WorkspaceCatalogEntry = {
        id,
        baseBranch: inferredBranch,
        enabled: options.isEnabled,
        agentRoles: options.agentRoles,
        kind: effectiveKind,
        ...(options.localPath && { localPath: options.localPath }),
        ...(resolvedCommandProfile && { commandProfile: resolvedCommandProfile }),
        ...(resolvedValidationProfile && { validationProfile: resolvedValidationProfile }),
        ...(resolvedVisibility && { visibility: resolvedVisibility })
    };
    const result = upsertWorkspaceCatalogEntry(writableWorkspaceCatalogFilePath(), entry);
    writeLine(`${result.created ? "Registered" : "Updated"} workspace ${result.workspace.id} in ${result.path}`);
    return 0;
}

function removeWorkspace(arguments_: readonly string[]): number {
    const [workspaceId, ...extra] = arguments_;
    if (!workspaceId || extra.length > 0) {
        throw new ConfigError("Usage: autodev workspaces remove <owner/repo|local/slug>");
    }
    const catalogPath = new ConfigRepository(repositoryRoot).workspaceCatalogPath();
    const result = removeWorkspaceCatalogEntry(catalogPath, workspaceId);
    writeLine(result.removed ? `Removed workspace ${workspaceId} from ${result.path}` : `Workspace ${workspaceId} not found in ${result.path}`);
    return result.removed ? 0 : 1;
}

function toggleWorkspace(workspaceId: string | undefined, extra: readonly string[], isEnabled: boolean): number {
    if (!workspaceId || extra.length > 0) {
        throw new ConfigError(`Usage: autodev workspaces ${isEnabled ? "enable" : "disable"} <owner/repo|local/slug>`);
    }
    const repository = new ConfigRepository(repositoryRoot);
    const catalogPath = repository.workspaceCatalogPath();
    const read = repository.readWorkspaceCatalog();
    if (read.status !== "valid" || !read.revision) {
        throw new ConfigError(`Workspace catalog is ${read.status}: ${catalogPath}`);
    }
    updateWorkspaceCatalogEntry(catalogPath, workspaceId, read.revision, { enabled: isEnabled });
    writeLine(`${isEnabled ? "Enabled" : "Disabled"} workspace ${workspaceId} in ${catalogPath}`);
    return 0;
}

export function dispatchWorkspacesCommand(subcommand: string, arguments_: readonly string[] = []): number {
    switch (subcommand) {
        case "list": {
            return listWorkspaces(arguments_);
        }
        case "discover": {
            return discoverWorkspaces(arguments_);
        }
        case "add": {
            return addWorkspace(arguments_);
        }
        case "remove": {
            return removeWorkspace(arguments_);
        }
        case "enable": {
            return toggleWorkspace(arguments_[0], arguments_.slice(1), true);
        }
        case "disable": {
            return toggleWorkspace(arguments_[0], arguments_.slice(1), false);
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
