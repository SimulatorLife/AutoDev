/**
Codex-facing RuleSync and user-configuration projections: command rules,
user MCP configuration, user hooks and hook trust hashes, and user instructions.
*/
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    composeUserConfigToFile,
    parseTomlFile,
    serializeToml,
    type TomlTable,
    writeBridgeMcpCatalogueToFile
} from "@simulatorlife/autodev-runtime/config";
import { listBundledPlugins } from "@simulatorlife/autodev-runtime/shared/bundled-plugins";
import { codexProjectedHookCommand } from "@simulatorlife/autodev-runtime/shared/codex-host-argument";

import { createCodexMcpSource } from "./codex-mcp-source.ts";
import { createCodexPermissionsSource } from "./codex-permissions-source.ts";
import { codexHookTrustEntries, type CodexHookTrustEntry } from "./hook-trust.ts";
import { doesFileExist, isSymlink, materializeRuntimeContent, materializeRuntimeFile, runRulesyncGenerate } from "./runtime-files.ts";
import { renderUserInstructions, userInstructionTarget } from "./user-instructions.ts";

export const RULES = ["rulesync.rules"] as const;

const CONFIG_TOML_KEY_PREFIX = "config.toml:";
const HOOKS_JSON = "hooks.json";
const CONFIG_TOML_FILE = "config.toml";

function codexUserHookTrustEntries(codexHome: string): CodexHookTrustEntry[] {
    const hooksPath = path.join(codexHome, HOOKS_JSON);
    if (!doesFileExist(hooksPath)) return [];
    return codexHookTrustEntries(JSON.parse(readFileSync(hooksPath, "utf8")));
}

/**
Compute and persist trust hashes in `config.toml` for the user-level Codex hooks.
*/
export function syncHookTrust(configPath: string, codexHome: string, repositoryRoot: string): void {
    if (!doesFileExist(configPath)) return;
    const config = parseTomlFile(configPath, "config", false);
    const hooksTable = config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks) ? (config.hooks as TomlTable) : {};
    const stateTable =
        hooksTable.state && typeof hooksTable.state === "object" && !Array.isArray(hooksTable.state) ? (hooksTable.state as TomlTable) : {};

    for (const key of Object.keys(stateTable)) {
        if (key.includes(CONFIG_TOML_KEY_PREFIX)) delete stateTable[key];
    }

    const userHooksJson = path.join(codexHome, HOOKS_JSON);
    const projectHooksJson = path.join(repositoryRoot, ".codex", HOOKS_JSON);
    const entries = codexUserHookTrustEntries(codexHome);

    for (const key of Object.keys(stateTable)) {
        if (key.startsWith(`${projectHooksJson}:`)) delete stateTable[key];
        // A position the installed hooks file no longer has is a hook that is
        // gone; its trust entry is stale state about a hook Codex will not run.
        if (key.startsWith(`${userHooksJson}:`) && entries.every((entry) => key !== `${userHooksJson}:${entry.key}`)) delete stateTable[key];
    }
    for (const entry of entries) stateTable[`${userHooksJson}:${entry.key}`] = { trusted_hash: entry.hash };

    hooksTable.state = stateTable;
    config.hooks = hooksTable;
    atomicWriteSync(configPath, serializeToml(config), {
        mode: 0o644,
        skipUnchanged: true
    });
}

/**
Verify whether `config.toml` carries matching trust hashes for every user-level hook.
*/
export function isHookTrustValid(configPath: string, codexHome: string, repositoryRoot: string): boolean {
    if (!doesFileExist(configPath)) return false;
    try {
        const config = parseTomlFile(configPath, "config", false);
        const hooksTable = config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks) ? (config.hooks as TomlTable) : null;
        if (!hooksTable) return false;
        const stateTable =
            hooksTable.state && typeof hooksTable.state === "object" && !Array.isArray(hooksTable.state) ? (hooksTable.state as TomlTable) : null;
        if (!stateTable) return false;

        for (const key of Object.keys(stateTable)) {
            if (key.includes(CONFIG_TOML_KEY_PREFIX)) return false;
        }

        const userHooksJson = path.join(codexHome, HOOKS_JSON);
        const projectHooksJson = path.join(repositoryRoot, ".codex", HOOKS_JSON);
        const entries = codexUserHookTrustEntries(codexHome);
        if (entries.length === 0) return false;

        for (const entry of entries) {
            const userEntry = stateTable[`${userHooksJson}:${entry.key}`] as { trusted_hash?: string } | undefined;
            if (userEntry?.trusted_hash !== entry.hash) return false;
        }
        return Object.keys(stateTable).every((key) => !key.startsWith(`${projectHooksJson}:`));
    } catch {
        return false;
    }
}

/**
Materialize Codex prefix command rules into the target directory.
*/
export function materializeCommandRules(repositoryRoot: string, rules: string, rulesSource?: string): void {
    if (rulesSource) {
        for (const name of RULES) {
            materializeRuntimeFile(rulesSource, path.join(rules, name), 0o644);
        }
        return;
    }
    const projection = createCodexPermissionsSource(repositoryRoot);
    try {
        for (const name of RULES) {
            materializeRuntimeFile(projection.rulesSource, path.join(rules, name), 0o644);
        }
    } finally {
        rmSync(projection.root, { recursive: true, force: true });
    }
}

/**
Apply the canonical MCP declaration to the runtime's applied state.
*/
export function materializeMcpConfig(options: {
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly codexMcpSource: string;
    readonly codexPermissionsSource?: string;
}): void {
    writeBridgeMcpCatalogueToFile(
        path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"),
        path.join(options.codexHome, "provider-runtime", "mcp-servers.json")
    );
    const configPath = path.join(options.codexHome, CONFIG_TOML_FILE);
    if (isSymlink(configPath)) throw new Error(`refusing-symlinked-user-config ${configPath}`);
    const permissionsProjection = options.codexPermissionsSource ? null : createCodexPermissionsSource(options.repositoryRoot);
    try {
        const permissionsSource = options.codexPermissionsSource ?? permissionsProjection!.configSource;
        composeUserConfigToFile(
            path.join(options.repositoryRoot, "config/config.autodev.toml"),
            options.codexMcpSource,
            path.join(options.repositoryRoot, SUBAGENTS_SOURCE, "orchestrator.md"),
            configPath,
            configPath,
            false,
            {
                bundledPlugins: listBundledPlugins(options.codexHome),
                permissionsSource
            }
        );
    } finally {
        if (permissionsProjection) {
            rmSync(permissionsProjection.root, { recursive: true, force: true });
        }
    }
}

/**
Project both Codex command rules and composed MCP configuration using the canonical permissions projection.
*/
export function materializeCodexRulesAndMcp(options: {
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly rulesDirectory?: string;
    readonly codexMcpSource?: string;
}): void {
    const mcpProjection = options.codexMcpSource ? null : createCodexMcpSource(options.repositoryRoot);
    const permissionsProjection = createCodexPermissionsSource(options.repositoryRoot);
    try {
        materializeCommandRules(
            options.repositoryRoot,
            options.rulesDirectory ?? path.join(options.codexHome, "rules"),
            permissionsProjection.rulesSource
        );
        materializeMcpConfig({
            repositoryRoot: options.repositoryRoot,
            codexHome: options.codexHome,
            codexMcpSource: options.codexMcpSource ?? mcpProjection!.source,
            codexPermissionsSource: permissionsProjection.configSource
        });
    } finally {
        rmSync(permissionsProjection.root, { recursive: true, force: true });
        if (mcpProjection) {
            rmSync(mcpProjection.root, { recursive: true, force: true });
        }
    }
}

/**
Apply the canonical MCP declaration, projected from the declaration as it
is now.
*/
export function materializeCurrentMcpConfig(options: { readonly repositoryRoot: string; readonly codexHome: string }): void {
    materializeCodexRulesAndMcp(options);
}

/**
Mark every projected Codex hook command with the Codex host argument (see
{@link codexProjectedHookCommand}).
*/
function withCodexHostArgument(hooksJson: string): string {
    const projection = JSON.parse(hooksJson) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>>;
    };
    const handlers = Object.values(projection.hooks ?? {})
        .flat()
        .flatMap((group) => group.hooks ?? []);
    for (const handler of handlers) if (typeof handler.command === "string") handler.command = codexProjectedHookCommand(handler.command);
    return `${JSON.stringify(projection, null, 2)}\n`;
}

/**
Render the Codex hooks file Rulesync projects for a user-level install.
*/
export function renderCodexUserHooks(repositoryRoot: string): string {
    const projectedHome = mkdtempSync(path.join(tmpdir(), "autodev-hooks-home-"));
    try {
        runRulesyncGenerate(
            repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(repositoryRoot, ".rulesync")],
                targets: ["codexcli"],
                features: ["hooks"],
                silent: true
            },
            projectedHome
        );
        return withCodexHostArgument(readFileSync(path.join(projectedHome, ".codex", HOOKS_JSON), "utf8"));
    } finally {
        rmSync(projectedHome, { recursive: true, force: true });
    }
}

/**
Write the user-level Codex hooks file and remove the repository projection
an earlier install left, which Codex would otherwise load a second time.
*/
export function writeCodexUserHooks(repositoryRoot: string, codexHome: string): void {
    materializeRuntimeContent(renderCodexUserHooks(repositoryRoot), path.join(codexHome, HOOKS_JSON), 0o644);
    rmSync(path.join(repositoryRoot, ".codex", HOOKS_JSON), { force: true });
}

/**
Install the user-level instruction files. A symlink at a target is replaced
by the file rather than written through.
*/
export function writeUserInstructions(options: { readonly repositoryRoot: string; readonly home: string; readonly codexHome: string }): void {
    for (const [relative, content] of renderUserInstructions(options.repositoryRoot))
        materializeRuntimeContent(content, userInstructionTarget(relative, options.home, options.codexHome), 0o644);
}
