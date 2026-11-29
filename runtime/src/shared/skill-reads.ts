import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { resolveRuntimeSourceRoot } from "./runtime-source-root.ts";
import { tokenize } from "./shell-tokenize.ts";

export function resolveSkillRoots(configuredRepositoryRoot?: string): string[] {
  const home = homedir();
  const repositoryRoot =
    configuredRepositoryRoot?.trim() ||
    resolveRuntimeSourceRoot(
      import.meta.dirname,
      process.env.AUTODEV_REPO_ROOT
    );

  return [
    path.join(home, ".agents", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, "AutoDev", ".agents", "skills"),
    path.join(home, "AutoDev", ".rulesync", "skills"),
    path.join(repositoryRoot, ".agents", "skills"),
    path.join(repositoryRoot, ".rulesync", "skills")
  ].filter((p) => existsSync(p));
}

export const SKILL_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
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

export const SKILL_EXEC_TOOL_NAMES: ReadonlySet<string> = new Set([
  "run_command",
  "exec_command",
  "execcommand",
  "execute_command",
  "execute",
  "bash",
  "shell"
]);

export const SKILL_READ_COMMANDS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "awk",
  "grep"
]);

export const SHELL_CONTROL_TOKENS: ReadonlySet<string> = new Set([
  "|",
  "&&",
  "||",
  ";",
  "&"
]);

const DIRECT_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "filepath",
  "AbsolutePath",
  "absolutePath",
  "targetFile",
  "TargetFile",
  "file"
] as const;

const ARRAY_PATH_KEYS = ["files", "paths", "file_paths"] as const;

const LEADING_SEPARATORS = /^[\\/]+/;

export function normaliseSkillReadPath(
  raw: unknown,
  cwd: string | null = null
): string | null {
  const home = homedir();
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replaceAll(/^['"]|['"]$/g, "");
  if (!trimmed) return null;
  let result = trimmed;
  if (result === "~" || result.startsWith("~/")) {
    result = path.join(home, result.slice(1));
  } else if (result.startsWith("~")) {
    // A named user's shell expansion is not known to the hook.
    return null;
  }
  return path.resolve(
    cwd && path.isAbsolute(cwd) ? cwd : process.cwd(),
    result
  );
}

/**
Reuses the canonical shell tokenizer owned by `read-only-policy.ts`.
*/
export function tokenizeShellWords(command: string): string[] {
  return tokenize(command);
}

export function isPathLikeToken(token: unknown): string | null {
  if (typeof token !== "string" || !token || token.startsWith("-")) return null;
  if (token.startsWith("/") || token.startsWith("~")) return token;
  return null;
}

export function flattenCommandValue(raw: unknown): string {
  let value: unknown = raw;
  while (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const next =
      record.cmd ?? record.command ?? record.script ?? record.value ?? null;
    if (next === undefined || next === null || next === value) break;
    value = next;
  }
  if (Array.isArray(value)) {
    return value.filter((entry) => typeof entry === "string").join(" ");
  }
  return typeof value === "string" ? value : "";
}

export function matchExecReadPaths(raw: unknown): string[] {
  const command = flattenCommandValue(raw);
  if (!command || command.length > 4096) return [];
  const tokens = tokenizeShellWords(command);
  const candidates: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const word = tokens[index] ?? "";
    const isSedPrint = word === "sed" && tokens[index + 1] === "-n";
    if (!SKILL_READ_COMMANDS.has(word) && !isSedPrint) continue;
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
    const candidate = isPathLikeToken(next);
    if (candidate) paths.push(candidate);
  }
  return paths;
}

function isSkillMarkdownPath(candidate: string): boolean {
  return (
    candidate.endsWith(path.sep + "SKILL.md") ||
    candidate.endsWith("/SKILL.md") ||
    candidate === "SKILL.md"
  );
}

function skillFromSegments(segments: readonly string[]): string | null {
  const skill =
    segments[0] === ".curated"
      ? segments.length === 3
        ? segments[1]
        : undefined
      : segments.length <= 2
        ? segments[0]
        : undefined;
  if (!skill || skill === "." || skill === ".curated" || skill.includes("..")) {
    return null;
  }
  return skill;
}

export function matchSkillReadTarget(
  filePath: string | null,
  customRoots?: readonly string[]
): { skill: string; root: string } | null {
  if (!filePath) return null;
  const normalised = path.normalize(filePath.replaceAll(/[\\/]+/g, path.sep));
  if (!isSkillMarkdownPath(normalised)) return null;
  const roots = customRoots ?? resolveSkillRoots();
  for (const rootRaw of roots) {
    const root = rootRaw.replaceAll(/[\\/]+/g, path.sep);
    const rootWithSeparator = root.endsWith(path.sep) ? root : root + path.sep;
    if (!normalised.startsWith(rootWithSeparator)) continue;
    const relative = normalised
      .slice(root.length)
      .replace(LEADING_SEPARATORS, "");
    if (!isSkillMarkdownPath(relative)) continue;
    const skill = skillFromSegments(relative.split(path.sep).filter(Boolean));
    if (skill) return { skill, root };
  }
  return null;
}

export function matchSkillReadPath(
  filePath: string | null,
  customRoots?: readonly string[]
): string | null {
  return matchSkillReadTarget(filePath, customRoots)?.skill ?? null;
}

/**
The path a direct file-read tool names in its arguments, if it names one.
*/
function directReadPath(arguments_: Record<string, unknown>): string | null {
  for (const key of DIRECT_PATH_KEYS) {
    const value = arguments_[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of ARRAY_PATH_KEYS) {
    const value = arguments_[key];
    if (!Array.isArray(value)) continue;
    const first = value.find(
      (entry) => typeof entry === "string" && entry.trim()
    );
    if (typeof first === "string") return first.trim();
  }
  return null;
}

/**
The path a shell command reads, preferring one that is a skill's SKILL.md.
*/
function execReadPath(
  argumentsObject: unknown,
  arguments_: Record<string, unknown>
): string | null {
  const command =
    typeof argumentsObject === "string"
      ? argumentsObject
      : (arguments_.command ?? arguments_.cmd ?? argumentsObject);
  const candidates = matchExecReadPaths(command);
  const skillRead = candidates.find((candidate) =>
    matchSkillReadPath(normaliseSkillReadPath(candidate))
  );
  return skillRead ?? candidates[0] ?? null;
}

const FILESYSTEM_TOOL_PREFIX = /^(?:mcp__)?filesystem(?:__|[-/.])/u;

export function extractSkillReadPath(
  toolName: unknown,
  argumentsObject: unknown
): string | null {
  // A `filesystem` tool arrives under its MCP name (`mcp__filesystem__…` from
  // Codex, `filesystem__…`, `filesystem-…` or `filesystem/…` from a bridge);
  // the bare tool name is what says whether it reads.
  const name = String(toolName ?? "")
    .trim()
    .toLowerCase()
    .replace(FILESYSTEM_TOOL_PREFIX, "");

  const isObject =
    argumentsObject &&
    typeof argumentsObject === "object" &&
    !Array.isArray(argumentsObject);
  const arguments_ = isObject
    ? (argumentsObject as Record<string, unknown>)
    : {};

  if (SKILL_READ_TOOL_NAMES.has(name)) return directReadPath(arguments_);
  if (SKILL_EXEC_TOOL_NAMES.has(name))
    return execReadPath(argumentsObject, arguments_);
  return null;
}
