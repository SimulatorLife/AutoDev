/**
The Claude desktop app's own MCP configuration projection and drift checks.
*/
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync, parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { isRecord } from "../shared/core-contract.ts";
import { compareStrings } from "../shared/sorting.ts";

/**
The Claude desktop app's own MCP configuration. It does not read Claude
Code's `~/.claude.json`: the app owns
`$HOME/Library/Application Support/Claude/claude_desktop_config.json` and
reads the `mcpServers` map from it. The app only starts servers it launches
itself, so an entry with a URL and no command is skipped by the app.
*/
export const CLAUDE_DESKTOP_CONFIG_RELATIVE = path.join("Library", "Application Support", "Claude", "claude_desktop_config.json");

/**
The canonical declaration section that describes the desktop app's
projection. RuleSync has no target for the desktop app, so the installer
renders this section itself from the same `.rulesync/mcp.jsonc` source the
other clients are projected from.
*/
export const CLAUDE_DESKTOP_MCP_TARGET = "claudedesktop";

const MCP_SOURCE_RELATIVE = path.join(".rulesync", "mcp.jsonc");
const AUTODEV_GATEWAY_MCP_LAUNCH_PATTERN = /run-autodev-mcp\.sh["']?\s+[A-Za-z0-9_-]+\s*$/u;

export interface ClaudeDesktopMcpServer {
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
}

export type ClaudeDesktopMcpServers = Readonly<Record<string, ClaudeDesktopMcpServer>>;

type JsonObject = Record<string, unknown>;

export interface ClaudeDesktopMcpDrift {
    /**
    Managed servers that are absent from the file or differ from the projection.
    */
    readonly missing: readonly string[];
    /**
    Retired or excluded AutoDev-managed gateway registrations still present in
    the file that must be removed.
    */
    readonly stale: readonly string[];
    /**
    Servers the operator configured themselves, left in place.
    */
    readonly foreign: readonly string[];
}

export interface ClaudeDesktopMcpWriteResult {
    /**
    The managed servers written into the file.
    */
    readonly written: readonly string[];
    /**
    The operator's own servers, left untouched.
    */
    readonly preserved: readonly string[];
    /**
    Retired or excluded AutoDev-managed gateway servers removed from the file.
    */
    readonly removed: readonly string[];
}

export interface ClaudeDesktopMcpCheck {
    /**
    Whether the desktop app is installed on this machine, and therefore
    enrolled at all.
    */
    readonly checked: boolean;
    /**
    Whether the app's configuration carries the projection.
    */
    readonly ok: boolean;
    /**
    The lines the installer reports: a managed server that is absent or
    differs is drift, and a server the operator configured themselves is
    reported and left in place.
    */
    readonly lines: readonly string[];
}

/**
The desktop app's configuration file inside the given home directory.
*/
export function claudeDesktopConfigPath(home: string): string {
    return path.join(home, CLAUDE_DESKTOP_CONFIG_RELATIVE);
}

/**
Whether the Claude desktop app is installed on this machine. The app bundle
is the authority; a configuration file without the bundle is left alone,
because writing to it would only prepare a client that cannot run.
*/
export function isClaudeDesktopInstalled(home: string, appRoots: readonly string[] = ["/Applications", path.join(home, "Applications")]): boolean {
    return appRoots.some((root) => existsSync(path.join(root, "Claude.app")));
}

function serverEntry(value: unknown): ClaudeDesktopMcpServer | null {
    if (!isRecord(value)) return null;
    const command = value.command;
    if (typeof command !== "string" || command.length === 0) return null;
    const arguments_ = Array.isArray(value.args) ? value.args.filter((entry): entry is string => typeof entry === "string") : [];
    const environment = isRecord(value.env)
        ? (Object.fromEntries(Object.entries(value.env).filter(([, entry]) => typeof entry === "string")) as Record<string, string>)
        : undefined;
    return environment === undefined ? { command, args: arguments_ } : { command, args: arguments_, env: environment };
}

function readConfigObject(configPath: string): JsonObject {
    if (!existsSync(configPath)) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
        throw new Error(`Claude desktop configuration is not readable JSON: ${configPath}`);
    }
    if (!isRecord(parsed)) throw new Error(`Claude desktop configuration is not a JSON object: ${configPath}`);
    return parsed;
}

function isSameEntry(actual: unknown, expected: ClaudeDesktopMcpServer): boolean {
    const entry = serverEntry(actual);
    if (
        !entry ||
        entry.command !== expected.command ||
        entry.args.length !== expected.args.length ||
        entry.args.some((value, index) => value !== expected.args[index])
    )
        return false;
    const actualEnvironment = entry.env ?? {};
    const expectedEnvironment = expected.env ?? {};
    const actualKeys = Object.keys(actualEnvironment).sort(compareStrings);
    const expectedKeys = Object.keys(expectedEnvironment).sort(compareStrings);
    if (actualKeys.length !== expectedKeys.length) return false;
    return actualKeys.every((key, index) => key === expectedKeys[index] && actualEnvironment[key] === expectedEnvironment[key]);
}

/**
Whether a desktop app MCP entry is an AutoDev-managed gateway launcher
(`run-autodev-mcp.sh <server>`) rather than an operator-configured server.
*/
function isManagedGatewayMcpEntry(value: unknown): boolean {
    const entry = serverEntry(value);
    return (
        entry !== null &&
        entry.command === "bash" &&
        entry.args.length === 2 &&
        entry.args[0] === "-lc" &&
        AUTODEV_GATEWAY_MCP_LAUNCH_PATTERN.test(entry.args[1] ?? "")
    );
}

/**
The gateway-facing registrations the desktop app is enrolled with, rendered
from the canonical declaration: the shared `mcpServers` map with this
target's overrides applied (a `null` override removes a server). Only
servers the app can launch itself are projected, because the app skips a
server that has a URL and no command.
*/
export function renderClaudeDesktopMcpServers(repositoryRoot: string): ClaudeDesktopMcpServers {
    const sourcePath = path.join(repositoryRoot, MCP_SOURCE_RELATIVE);
    if (!existsSync(sourcePath)) throw new Error(`Missing canonical MCP declaration: ${sourcePath}`);
    const parsed = parseJsoncObject(readFileSync(sourcePath, "utf8"), sourcePath);
    const shared = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
    const target = isRecord(parsed[CLAUDE_DESKTOP_MCP_TARGET]) ? parsed[CLAUDE_DESKTOP_MCP_TARGET] : undefined;
    const overrides = target && isRecord(target.mcpServers) ? target.mcpServers : {};
    const merged: Record<string, unknown> = { ...shared };
    for (const [name, override] of Object.entries(overrides)) {
        if (override === null) delete merged[name];
        else merged[name] = override;
    }
    const servers: Record<string, ClaudeDesktopMcpServer> = {};
    for (const name of Object.keys(merged).sort(compareStrings)) {
        const entry = serverEntry(merged[name]);
        if (entry) servers[name] = entry;
    }
    return servers;
}

/**
The drift between the desktop app's configuration file and the projection.
*/
export function claudeDesktopMcpDrift(configPath: string, expected: ClaudeDesktopMcpServers): ClaudeDesktopMcpDrift {
    const config = readConfigObject(configPath);
    const servers = isRecord(config.mcpServers) ? config.mcpServers : {};
    const missing = Object.keys(expected)
        .sort(compareStrings)
        .filter((name) => {
            const expectedServer = expected[name];
            return !expectedServer || !isSameEntry(servers[name], expectedServer);
        });
    const stale: string[] = [];
    const foreign: string[] = [];
    for (const name of Object.keys(servers).sort(compareStrings)) {
        if (Object.hasOwn(expected, name)) continue;
        if (isManagedGatewayMcpEntry(servers[name])) stale.push(name);
        else foreign.push(name);
    }
    return { missing, stale, foreign };
}

/**
Project the gateway-facing registrations into the desktop app's own
configuration file. Every other key in the file -- the app's preferences,
its workspace paths -- is preserved, and so is any MCP server the operator
configured themselves; stale AutoDev-managed gateway entries are removed.
*/
export function writeClaudeDesktopMcpServers(configPath: string, servers: ClaudeDesktopMcpServers): ClaudeDesktopMcpWriteResult {
    const config = readConfigObject(configPath);
    const existing = isRecord(config.mcpServers) ? config.mcpServers : {};
    const projected: JsonObject = {};
    const preserved: string[] = [];
    const removed: string[] = [];
    for (const [name, value] of Object.entries(existing)) {
        if (Object.hasOwn(servers, name)) projected[name] = servers[name];
        else if (isManagedGatewayMcpEntry(value)) removed.push(name);
        else {
            projected[name] = value;
            preserved.push(name);
        }
    }
    for (const name of Object.keys(servers).sort(compareStrings)) {
        if (!Object.hasOwn(projected, name)) projected[name] = servers[name];
    }
    config.mcpServers = projected;
    atomicWriteSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    return {
        written: Object.keys(servers).sort(compareStrings),
        preserved: preserved.sort(compareStrings),
        removed: removed.sort(compareStrings)
    };
}

/**
The read-only drift check for the desktop app's MCP registrations.
*/
export function claudeDesktopMcpCheck(options: {
    readonly home: string;
    readonly repositoryRoot: string;
    readonly appRoots?: readonly string[];
}): ClaudeDesktopMcpCheck {
    if (!isClaudeDesktopInstalled(options.home, options.appRoots)) return { checked: false, ok: true, lines: [] };
    const configPath = claudeDesktopConfigPath(options.home);
    let expected: ClaudeDesktopMcpServers;
    try {
        expected = renderClaudeDesktopMcpServers(options.repositoryRoot);
    } catch (error) {
        return { checked: true, ok: false, lines: [`unreadable Claude desktop MCP projection: ${errorMessage(error)}`] };
    }
    let drift: ClaudeDesktopMcpDrift;
    try {
        drift = claudeDesktopMcpDrift(configPath, expected);
    } catch (error) {
        return { checked: true, ok: false, lines: [`unreadable Claude desktop configuration ${configPath}: ${errorMessage(error)}`] };
    }
    const lines: string[] = drift.foreign.map((name) => `Claude desktop MCP server left as the operator configured it: ${name}`);
    if (drift.missing.length > 0) {
        lines.push(`missing-or-drifted Claude desktop MCP servers: ${drift.missing.join(", ")}`);
    }
    if (drift.stale.length > 0) {
        lines.push(`stale Claude desktop MCP servers: ${drift.stale.join(", ")}`);
    }
    if (drift.missing.length > 0 || drift.stale.length > 0) {
        return { checked: true, ok: false, lines };
    }
    lines.push(`ok Claude desktop MCP servers (${configPath})`);
    return { checked: true, ok: true, lines };
}

/**
Project MCP registrations onto the Claude desktop app when installed.
*/
export function applyClaudeDesktopMcpIfInstalled(options: { readonly home: string; readonly repositoryRoot: string }): void {
    // The Claude desktop app reads its own configuration file, not Claude
    // Code's, and it is not a RuleSync target. Its MCP registrations are
    // projected here from the same canonical declaration every other client
    // is projected from, so the desktop app reaches its backends through the
    // shared gateway as well.
    if (!isClaudeDesktopInstalled(options.home)) return;
    const configPath = claudeDesktopConfigPath(options.home);
    const servers = renderClaudeDesktopMcpServers(options.repositoryRoot);
    const result = writeClaudeDesktopMcpServers(configPath, servers);
    for (const name of result.preserved) writeLine(`Claude desktop MCP server left as the operator configured it: ${name}`);
    if (result.removed.length > 0) writeLine(`removed stale AutoDev Claude desktop MCP servers: ${result.removed.join(", ")}`);
    writeLine(`Claude desktop MCP servers projected onto the gateway adapter: ${result.written.join(", ")}`);
    // The app reads its MCP configuration when it starts, so an install that
    // changed it while the app was open is not loaded until the app restarts.
    writeLine("restart the Claude app to load its MCP registrations (it reads them when it starts)");
}
