import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { resolveRuntimeSourceRoot } from "./runtime-source-root.ts";
import { tokenize } from "./shell-tokenize.ts";
import { hasMcpNamespacePrefix, MCP_SERVER_FILESYSTEM, parseMcpToolName } from "./tool-names.ts";

/**
Discover the installed skill roots used by read attribution and filesystem grants.
*/
export function resolveSkillRoots(configuredRepositoryRoot?: string): string[] {
    const home = homedir();
    const repositoryRoot = configuredRepositoryRoot?.trim() || resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

    return [
        path.join(home, ".agents", "skills"),
        path.join(home, ".codex", "skills"),
        path.join(home, "AutoDev", ".agents", "skills"),
        path.join(home, "AutoDev", ".rulesync", "skills"),
        path.join(repositoryRoot, ".agents", "skills"),
        path.join(repositoryRoot, ".rulesync", "skills")
    ].filter((p) => existsSync(p));
}

const SKILL_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
    // The `filesystem` MCP server's reading tools: the one file surface.
    "read_text_file",
    "read_multiple_files",
    "read_file",
    "readfile",
    "read",
    "view_file",
    "viewfile",
    "view",
    "cat_file",
    "catfile"
]);

const SKILL_EXEC_TOOL_NAMES: ReadonlySet<string> = new Set([
    "run_command",
    "exec_command",
    "execcommand",
    "execute_command",
    "execute",
    "bash",
    "shell"
]);

const SKILL_READ_COMMANDS: ReadonlySet<string> = new Set(["cat", "head", "tail", "less", "more", "awk", "grep"]);

const SHELL_CONTROL_TOKENS: ReadonlySet<string> = new Set(["|", "&&", "||", ";", "&"]);

const DIRECT_PATH_KEYS = ["file_path", "filePath", "path", "filepath", "AbsolutePath", "absolutePath", "targetFile", "TargetFile", "file"] as const;

const ARRAY_PATH_KEYS = ["files", "paths", "file_paths"] as const;

const LEADING_SEPARATORS = /^[\\/]+/;

const PATH_SEPARATORS = /[\\/]+/g;

function normaliseSkillReadPath(raw: unknown, cwd: string | null = null): string | null {
    if (typeof raw !== "string") return null;
    const home = homedir();
    const trimmed = raw.trim().replaceAll(/^['"]|['"]$/g, "");
    if (!trimmed) return null;
    let result = trimmed;
    if (result === "~" || result.startsWith("~/")) {
        result = path.join(home, result.slice(1));
    } else if (result.startsWith("~")) {
        // A named user's shell expansion is not known to the hook.
        return null;
    }
    return path.resolve(cwd && path.isAbsolute(cwd) ? cwd : process.cwd(), result);
}

function pathLikeToken(token: unknown): string | null {
    if (typeof token !== "string" || !token || token.startsWith("-")) return null;
    if (token.startsWith("/") || token.startsWith("~")) return token;
    return null;
}

function flattenCommandValue(raw: unknown): string {
    let value: unknown = raw;
    while (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const next = record.cmd ?? record.command ?? record.script ?? record.value ?? null;
        const stopValues: readonly unknown[] = [undefined, null, value];
        if (stopValues.includes(next)) break;
        value = next;
    }
    if (Array.isArray(value)) {
        return value.filter((entry) => typeof entry === "string").join(" ");
    }
    return typeof value === "string" ? value : "";
}

function matchExecReadPaths(raw: unknown): string[] {
    const command = flattenCommandValue(raw);
    if (!command || command.length > 4096) return [];
    const tokens = tokenize(command);
    const candidates: string[] = [];
    for (let index = 0; index < tokens.length; index++) {
        const word = tokens[index] ?? "";
        const isSedPrint = word === "sed" && tokens[index + 1] === "-n";
        if (!isSedPrint && !SKILL_READ_COMMANDS.has(word)) continue;
        candidates.push(...pathArguments(tokens, index + (isSedPrint ? 2 : 1)));
    }
    return candidates;
}

/**
The path-like arguments of a command, up to the next shell control token.
*/
function pathArguments(tokens: readonly string[], start: number): string[] {
    const paths: string[] = [];
    for (let index = start; index < tokens.length && index < start + 8; index++) {
        const next = tokens[index] ?? "";
        if (SHELL_CONTROL_TOKENS.has(next)) break;
        const candidate = pathLikeToken(next);
        if (candidate) paths.push(candidate);
    }
    return paths;
}

function isSkillMarkdownPath(candidate: string): boolean {
    return candidate.endsWith(path.sep + "SKILL.md") || candidate.endsWith("/SKILL.md") || candidate === "SKILL.md";
}

function skillFromSegments(segments: readonly string[]): string | null {
    const skill = segments[0] === ".curated" ? (segments.length === 3 ? segments[1] : undefined) : segments.length <= 2 ? segments[0] : undefined;
    if (!skill || skill === "." || skill === ".curated" || skill.includes("..")) {
        return null;
    }
    return skill;
}

function matchSkillReadTarget(
    rawPath: string | null,
    cwd: string | null,
    customRoots: readonly string[] | undefined
): { skill: string; root: string } | null {
    const filePath = normaliseSkillReadPath(rawPath, cwd);
    if (!filePath) return null;
    const normalised = path.normalize(filePath.replaceAll(PATH_SEPARATORS, () => path.sep));
    if (!isSkillMarkdownPath(normalised)) return null;
    const roots = customRoots ?? resolveSkillRoots();
    for (const rootRaw of roots) {
        const root = rootRaw.replaceAll(PATH_SEPARATORS, () => path.sep);
        const rootWithSeparator = root.endsWith(path.sep) ? root : root + path.sep;
        if (!normalised.startsWith(rootWithSeparator)) continue;
        const relative = normalised.slice(root.length).replace(LEADING_SEPARATORS, "");
        if (!isSkillMarkdownPath(relative)) continue;
        const skill = skillFromSegments(relative.split(path.sep).filter(Boolean));
        if (skill) return { skill, root };
    }
    return null;
}

/**
Every path a direct file-read tool names in its arguments: the single path
key it carries, or each entry of a multi-file read.
*/
function directReadPaths(arguments_: Record<string, unknown>): string[] {
    for (const key of DIRECT_PATH_KEYS) {
        const value = arguments_[key];
        if (typeof value === "string" && value.trim()) return [value.trim()];
    }
    for (const key of ARRAY_PATH_KEYS) {
        const value = arguments_[key];
        if (!Array.isArray(value)) continue;
        return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim());
    }
    return [];
}

const NATIVE_FILESYSTEM_TOOL_PREFIX = /^filesystem(?:__|[-/.])/u;

/**
The bare `filesystem` tool a host-reported name calls, or `null` for any
other tool. Canonical `mcp__...` names are parsed through the shared MCP
identity owner; non-canonical provider-native `filesystem` aliases retain
their prefix matching.
*/
export function filesystemMcpBareToolName(toolName: unknown): string | null {
    const raw = String(toolName ?? "").trim();
    if (hasMcpNamespacePrefix(raw)) {
        const parsed = parseMcpToolName(raw);
        return parsed && parsed.server === MCP_SERVER_FILESYSTEM ? parsed.tool.toLowerCase() : null;
    }
    const lowered = raw.toLowerCase();
    const prefix = NATIVE_FILESYSTEM_TOOL_PREFIX.exec(lowered);
    return prefix ? lowered.slice(prefix[0].length) : null;
}

/**
Every distinct skill a `filesystem` read call asks for, in argument order.

The gateway calls this with the bare tool name of an admitted `filesystem`
call, and an enrolled root's hook with the one its host reported. A
multi-file read that names several skills' `SKILL.md` is a read of each of
them; one that names the same skill twice is one read.
*/
export function identifyFilesystemSkillReads(
    toolName: string,
    toolInput: unknown,
    { cwd = null, roots }: { readonly cwd?: string | null; readonly roots?: readonly string[] } = {}
): { skill: string; root: string }[] {
    if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput) || !SKILL_READ_TOOL_NAMES.has(toolName.trim().toLowerCase()))
        return [];
    const resolvedRoots = roots ?? resolveSkillRoots();
    const reads = new Map<string, { skill: string; root: string }>();
    for (const candidate of directReadPaths(toolInput as Record<string, unknown>)) {
        const match = matchSkillReadTarget(candidate, cwd, resolvedRoots);
        if (match && !reads.has(match.skill)) reads.set(match.skill, match);
    }
    return reads.values().toArray();
}

/**
Identify a canonical skill read requested through a native file-read or shell tool.
Resolve direct file paths against the hook's working directory and use the
first recognized skill among shell read candidates. The result identifies the
request for attribution. The caller owns reporting and event identity.
*/
export function identifySkillRead(
    toolName: unknown,
    toolInput: unknown,
    { cwd = null, roots }: { readonly cwd?: string | null; readonly roots?: readonly string[] } = {}
): { skill: string; root: string } | null {
    // A `filesystem` MCP call is the gateway's observation
    // (`identifyFilesystemSkillReads`); this reads native tools only.
    if (filesystemMcpBareToolName(toolName) !== null) return null;
    const name = String(toolName ?? "")
        .trim()
        .toLowerCase();

    const arguments_ = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput) ? (toolInput as Record<string, unknown>) : {};
    if (SKILL_READ_TOOL_NAMES.has(name)) {
        return matchSkillReadTarget(directReadPaths(arguments_)[0] ?? null, cwd, roots);
    }
    if (!SKILL_EXEC_TOOL_NAMES.has(name)) return null;

    const command = typeof toolInput === "string" ? toolInput : (arguments_.command ?? arguments_.cmd ?? toolInput);
    for (const candidate of matchExecReadPaths(command)) {
        const match = matchSkillReadTarget(candidate, cwd, roots);
        if (match) return match;
    }
    return null;
}
