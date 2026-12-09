/**
MiniMax Code (`mcode`) profile materialization.

MiniMax Code resolves the profile it reads from `--data-dir`,
`MINIMAX_DATA_DIR`, `MAVIS_DATA_DIR` or `~/.minimax`. It never reads
`MCODE_HOME`, so the profile AutoDev owns has to be handed over through
`MINIMAX_DATA_DIR` (see `runtime/src/acp/provider-profiles.ts`).

This module owns the artifacts MiniMax Code discovers natively inside that
profile. Every artifact is produced by stock RuleSync targets reading the
canonical `.rulesync/` sources; nothing here renders provider syntax by
hand:

- `AGENTS.md` -- the user-level agent instructions every provider receives
  (`user-instructions.ts`).
- `hooks.json` -- the canonical hook projection (`claudecode`), in the
  Claude hook envelope MiniMax Code parses for user hooks. The document
  carries `enabled: true`, because MiniMax Code keeps user hooks off
  unless the document enables them.
- `permission.json` -- the canonical deny list (`claudecode` permissions),
  in MiniMax Code's native v2 rule shape.

The profile deliberately holds no MCP configuration. The role's authorized
MCP servers are injected into the ACP session from the canonical execution
contract, and MiniMax Code merges session servers over profile servers by
name; a profile-level server list would therefore expose servers to roles
that do not hold them.

The profile links the operator's own MiniMax Code `config.yaml`, so a
session runs with the models the operator already configured. It owns a
private `auth` directory of its own, signed in once with
`MINIMAX_DATA_DIR=<profile> mcode login --region global`: MiniMax Code derives its
credential home as `<data dir>/auth`, refuses any path component that is a
link (reporting "The OAuth credential file permissions are not private."),
and keys its Keychain credential by that home, so the operator's credential
can be neither linked nor copied -- a copy would fork a rotating refresh
token. An earlier profile's `auth` link is replaced by the private
directory; the operator's credential it pointed at is never touched.

The same canonical projection also enrolls the operator's standalone
profile (`~/.minimax`, read by the MiniMax Code desktop app and the
standalone `mcode` CLI) -- see {@link enrollMcodeOperatorProfile}. That
profile belongs to the operator, so enrollment merges AutoDev's
contribution (instructions, hooks, deny rules, and gateway-backed MCP
servers for the root orchestrator role) into it instead of replacing it,
and the two profiles must never overlap.
*/

import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { arePathsOverlapping, atomicWriteSync, parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { MCODE_MANAGED_REGION } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { CANONICAL_TO_MCODE_TOOL_NAMES } from "@simulatorlife/autodev-runtime/shared/tool-names";
import { parseDocument } from "yaml";

import { isRecord } from "../shared/core-contract.ts";
import { runRulesyncGenerate } from "./runtime-files.ts";
import { renderUserAgentsMd } from "./user-instructions.ts";

const PROFILE_INSTRUCTIONS_FILE = "AGENTS.md";
const PROFILE_HOOKS_FILE = "hooks.json";
const PROFILE_PERMISSION_FILE = "permission.json";
const PROFILE_MCP_FILE = "mcp.json";
const PROFILE_CONFIG_FILE = "config.yaml";
const OBSOLETE_PROFILE_FILES = ["permissions.json", "mcp.json"] as const;
const MCODE_AUTH_DIRECTORY = "auth";
const EXECUTION_CONTRACT_RELATIVE = path.join("config", "execution-contract.json");
const RUN_SCOPED_MCP_SERVERS = new Set(["playtest"]);
const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/u;

const CLAUDE_SETTINGS_RELATIVE = path.join(".claude", "settings.json");

/**
The operator's own MiniMax Code profile directory.
*/
const OPERATOR_PROFILE_DIRECTORY = ".minimax";

const CANONICAL_MATCHER_INLINE_FLAGS = /\(\?[a-zA-Z]+\)/gu;

const FILE_NAME_COLLATOR = new Intl.Collator();

const MCODE_MATCHER_PART_PATTERN = /^[A-Za-z0-9_.:/-]+$/u;

/**
The shared lifecycle hook commands that carry a fixed client identity.
*/
const LIFECYCLE_HOOK_COMMAND_PATTERN = /\/hooks\/(?:session-start\.ts|native-session\.ts (?:prompt|stop|end))$/u;

/**
Claude permission categories and the MiniMax Code tools they name. A
category MiniMax Code does not know (an MCP server selector, for example)
stays with the canonical role contract and the gateway, because MiniMax
Code matches a rule by exact tool name and cannot express "every tool of
one MCP server".
*/
const MCODE_TOOL_NAMES: Readonly<Record<string, string>> = {
    Bash: "bash",
    Read: "read",
    Edit: "edit",
    Write: "write",
    Glob: "glob",
    Grep: "grep",
    WebFetch: "web_fetch",
    WebSearch: "web_search"
};

const MCODE_PATH_ACTIONS: Readonly<Record<string, readonly string[]>> = {
    read: ["read"],
    edit: ["write"],
    write: ["write"],
    glob: ["read"],
    grep: ["read"]
};

export interface McodeGatewayMcpEntry {
    readonly type: "stdio";
    readonly enabled: true;
    readonly configured: true;
    readonly builtin: false;
    readonly command: "bash";
    readonly args: readonly ["-lc", string];
}

/**
The MiniMax Code custom provider id AutoDev enrolls Lattice under.
*/
const LATTICE_PROVIDER_ID = "lattice";

/**
One Lattice model, as the MiniMax Code executor is told about it.
*/
export interface McodeLatticeModel {
    readonly id: string;
    readonly displayName: string;
    /**
  Whether the model takes a thinking control. Lattice's chat API documents no
  reasoning-effort parameter, so a model that offers no effort level beyond
  "none" is declared without thinking.
  */
    readonly reasoning: boolean;
}

/**
The Lattice provider the MiniMax Code executor runs Lattice models through.

Lattice serves an OpenAI-compatible chat API, so the executor runs it as a
custom provider: the endpoint, the models AutoDev routes to it, and the name of
the environment variable that carries the key. The key itself is never written
here: the configuration holds the `${NAME}` reference and the executor resolves
it from its own environment when a Lattice model is selected.
*/
export interface McodeLatticeProvider {
    readonly providerId: string;
    readonly name: string;
    readonly api: "openai-completions";
    readonly baseUrl: string;
    readonly apiKeyEnvironment: string;
    readonly models: readonly McodeLatticeModel[];
}

export interface McodeProfileArtifacts {
    readonly agentsMd: string;
    /**
  The canonical hooks, keyed by MiniMax Code hook event.
  */
    readonly hooks: Readonly<Record<string, unknown>>;
    /**
  The canonical deny rules in MiniMax Code's native v2 shape.
  */
    readonly deny: readonly McodePermissionEntry[];
    /**
  Gateway-backed MCP entries for the standalone operator profile, derived from
  the canonical orchestrator execution contract. Never written to the managed
  ACP profile.
  */
    readonly mcpServers: Readonly<Record<string, McodeGatewayMcpEntry>>;
    /**
  The Lattice provider to enroll into the operator's model configuration, or
  null when the routing configuration declares no Lattice route.
  */
    readonly latticeProvider: McodeLatticeProvider | null;
    readonly hooksJson: string;
    readonly permissionJson: string;
}

export interface McodeProfileResult {
    readonly profileDirectory: string;
    readonly written: readonly string[];
    readonly drifted: readonly string[];
    readonly removed: readonly string[];
}

interface McodePermissionEntry {
    readonly tool_name: string;
    readonly matcher: {
        readonly kind: "tool" | "command" | "path";
        readonly pattern?: string;
        readonly actions?: readonly string[];
    };
}

function expandHome(pattern: string, home: string): string {
    if (pattern === "~") return home;
    return pattern.startsWith("~/") ? path.join(home, pattern.slice(2)) : pattern;
}

/**
Split a Claude permission rule into its tool name and its optional
pattern: `Bash`, `Bash(rm -rf *)`.
*/
function parseClaudePermissionRule(rule: string): { readonly tool: string; readonly pattern?: string } | null {
    const trimmed = rule.trim();
    const open = trimmed.indexOf("(");
    if (open === -1) return trimmed ? { tool: trimmed } : null;
    if (!trimmed.endsWith(")")) return null;
    return {
        tool: trimmed.slice(0, open),
        pattern: trimmed.slice(open + 1, -1)
    };
}

/**
Translate one RuleSync/Claude permission rule into MiniMax Code's native
v2 rule. Returns `null` for a rule MiniMax Code cannot express, which is
reported rather than silently dropped.
*/
export function toMcodePermissionEntry(rule: string, home: string): McodePermissionEntry | null {
    const parsed = parseClaudePermissionRule(rule);
    if (!parsed) return null;
    const { tool: claudeTool, pattern } = parsed;
    if (!Object.hasOwn(MCODE_TOOL_NAMES, claudeTool)) return null;
    const toolName = MCODE_TOOL_NAMES[claudeTool]!;
    if (pattern === undefined) {
        return { tool_name: toolName, matcher: { kind: "tool" } };
    }
    if (toolName === "bash") {
        return { tool_name: "bash", matcher: { kind: "command", pattern } };
    }
    const actions = MCODE_PATH_ACTIONS[toolName];
    if (!actions) {
        return { tool_name: toolName, matcher: { kind: "tool" } };
    }
    return {
        tool_name: toolName,
        matcher: {
            kind: "path",
            pattern: expandHome(pattern, home),
            actions: [...actions]
        }
    };
}

/**
Project a canonical hook matcher onto the tool names MiniMax Code offers.

The canonical hook declarations are written in the Codex/Claude dialect:
inline case-insensitive flags and separator-tolerant names
(`apply[_ -]?patch`). MiniMax Code matches a hook against the names of the
tools it offers and rejects a matcher that carries an inline flag, so the
matcher is resolved against the canonical tool vocabulary and re-emitted in
MiniMax Code's dialect.

Returns `null` for a matcher that names no canonical tool, which means the
canonical dialect and MiniMax Code's dialect have drifted apart and the
matcher cannot be projected.
*/
export function toMcodeHookMatcher(matcher: string): string | null {
    const stripped = matcher.replaceAll(CANONICAL_MATCHER_INLINE_FLAGS, "").trim();
    if (["", ".*", "^.*$"].includes(stripped)) return ".*";
    let canonical: RegExp;
    try {
        canonical = new RegExp(stripped, "iu");
    } catch {
        return null;
    }
    const names = new Set<string>();
    for (const [toolName, mcodeName] of Object.entries(CANONICAL_TO_MCODE_TOOL_NAMES)) {
        if (canonical.test(toolName)) names.add(mcodeName);
    }
    if (names.size === 0) return null;
    const parts = [...names].sort(FILE_NAME_COLLATOR.compare);
    if (parts.every((part) => MCODE_MATCHER_PART_PATTERN.test(part))) {
        return parts.join("|");
    }
    return `^(${parts.join("|")})$`;
}

/**
The canonical hook declarations in MiniMax Code's dialect.

Every matcher is projected onto the tool names MiniMax Code offers, so the
hooks fire there instead of being rejected by MiniMax Code's matcher
validation. A matcher that cannot be projected is an error: a hook that
never fires would leave the role boundary unenforced while the profile
claimed it was configured.
*/
export function renderMcodeHooks(hooks: Record<string, unknown>): Record<string, unknown> {
    const rendered: Record<string, unknown> = {};
    for (const [event, groups] of Object.entries(hooks)) {
        if (!Array.isArray(groups)) {
            rendered[event] = groups;
            continue;
        }
        rendered[event] = groups.map((group) => {
            if (!isRecord(group)) return group;
            // The standalone host does not inherit Runtime's AUTODEV_PROVIDER.
            // Add a fixed client identity only to the shared lifecycle handlers.
            const handlers = Array.isArray(group.hooks)
                ? group.hooks.map((handler: unknown) => {
                      if (!isRecord(handler) || typeof handler.command !== "string") return handler;
                      const command = handler.command;
                      if (!LIFECYCLE_HOOK_COMMAND_PATTERN.test(command)) return handler;
                      return { ...handler, command: command + " --client=mcode" };
                  })
                : group.hooks;
            const projectedGroup = { ...group, hooks: handlers };
            const matcher = group.matcher;
            if (typeof matcher !== "string") return projectedGroup;
            const projected = toMcodeHookMatcher(matcher);
            if (projected === null) {
                throw new Error(
                    `The canonical hook matcher for ${event} ("${matcher}") names no AutoDev tool, so it cannot be projected onto MiniMax Code's tool names`
                );
            }
            return { ...projectedGroup, matcher: projected };
        });
    }
    return rendered;
}

/**
The canonical permission document in MiniMax Code's native v2 shape.

Only the deny rules are projected. An allow rule in MiniMax Code's engine
answers a tool call without asking the ACP client, which would take the
role contract out of the decision; the canonical allows therefore stay with
the execution contract and the ACP permission boundary, exactly like the
per-role capability enforcement the canonical source documents.
*/
export function renderMcodeDenyEntries(claudePermissions: unknown, home: string): McodePermissionEntry[] {
    const deny =
        isRecord(claudePermissions) && Array.isArray(claudePermissions.deny)
            ? claudePermissions.deny.filter((entry): entry is string => typeof entry === "string")
            : [];
    return deny.map((rule) => toMcodePermissionEntry(rule, home)).filter((entry): entry is McodePermissionEntry => entry !== null);
}

function renderPermissionDocument(deny: readonly McodePermissionEntry[]): string {
    return `${JSON.stringify({ version: 2, allow: [], deny, ask: [] }, null, 2)}\n`;
}

function generateInto(repositoryRoot: string, outputRoot: string, targets: readonly string[], features: readonly string[]): void {
    mkdirSync(outputRoot);
    runRulesyncGenerate(repositoryRoot, {
        inputRoots: [path.join(repositoryRoot, ".rulesync")],
        targets: [...targets],
        features: [...features],
        outputRoots: [outputRoot],
        silent: true
    });
}

function renderOperatorGatewayMcpServers(repositoryRoot: string): Readonly<Record<string, McodeGatewayMcpEntry>> {
    const contractPath = path.join(repositoryRoot, EXECUTION_CONTRACT_RELATIVE);
    if (!existsSync(contractPath)) {
        throw new Error(`Missing canonical execution contract for MiniMax Code MCP enrollment: ${contractPath}`);
    }
    const parsed = JSON.parse(readFileSync(contractPath, "utf8")) as unknown;
    const roles = isRecord(parsed) ? parsed.roles : undefined;
    const orchestrator = isRecord(roles) ? roles.orchestrator : undefined;
    const declared = isRecord(orchestrator) && Array.isArray(orchestrator.mcp) ? orchestrator.mcp : null;
    if (declared === null) {
        throw new Error(`Canonical execution contract has no orchestrator MCP list: ${contractPath}`);
    }
    const names = declared
        .filter((entry): entry is string => typeof entry === "string" && MCP_SERVER_NAME_PATTERN.test(entry) && !RUN_SCOPED_MCP_SERVERS.has(entry))
        .sort((left, right) => FILE_NAME_COLLATOR.compare(left, right));
    const entries: Record<string, McodeGatewayMcpEntry> = {};
    for (const name of names) {
        entries[name] = {
            type: "stdio",
            enabled: true,
            configured: true,
            builtin: false,
            command: "bash",
            args: ["-lc", `exec "\${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh" ${name}`]
        };
    }
    return entries;
}

/**
Read one canonical JSON document from the repository, or null when it is
absent or unreadable.
*/
function readCanonicalJson(repositoryRoot: string, relativePath: string): unknown {
    const filePath = path.join(repositoryRoot, relativePath);
    if (!existsSync(filePath)) return null;
    try {
        return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    } catch {
        return null;
    }
}

/**
Whether a catalogued model takes a thinking control.

Lattice's API documents no reasoning-effort control, so a model is treated as
taking one only when its catalogue entry names an effort level other than
`none`.
*/
function hasReasoningControl(model: Record<string, unknown>): boolean {
    const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
    return levels.some(
        (level) => isRecord(level) && typeof level.effort === "string" && level.effort.trim() !== "" && level.effort.trim() !== "none"
    );
}

/**
The Lattice models the catalogue owns, rendered for the MiniMax Code custom
provider block.
*/
function renderLatticeModels(catalog: unknown): McodeLatticeModel[] {
    const catalogModels = isRecord(catalog) && Array.isArray(catalog.models) ? catalog.models : [];
    const models: McodeLatticeModel[] = [];
    for (const model of catalogModels) {
        if (!isRecord(model)) continue;
        const id = typeof model.slug === "string" ? model.slug.trim() : "";
        if (!id) continue;
        const displayName = typeof model.display_name === "string" ? model.display_name.trim() : "";
        models.push({ id, displayName: displayName || id, reasoning: hasReasoningControl(model) });
    }
    return models;
}

/**
The Lattice provider AutoDev offers, rendered from the canonical sources.

The routing configuration owns the endpoint and the name of the environment
variable that carries the key; the model catalogue owns the models, their
display names and whether they take a thinking control. Nothing here repeats a
model name or an endpoint that another document already owns.
*/
export function renderLatticeProvider(repositoryRoot: string): McodeLatticeProvider | null {
    const providersPath = path.join(repositoryRoot, "config", "providers.jsonc");
    if (!existsSync(providersPath)) return null;
    let registry: Record<string, unknown>;
    try {
        registry = parseJsoncObject(readFileSync(providersPath, "utf8"), providersPath);
    } catch {
        return null;
    }
    const providers = isRecord(registry.providers) ? registry.providers : null;
    const entry = providers && isRecord(providers.lattice) ? providers.lattice : null;
    if (!entry) return null;
    const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl.trim() : "";
    const apiKeyEnvironment = typeof entry.envKey === "string" ? entry.envKey.trim() : "";
    if (!baseUrl || !apiKeyEnvironment) return null;

    const catalog = readCanonicalJson(repositoryRoot, path.join("config", "catalogs", "lattice-model-catalog.json"));
    const models = renderLatticeModels(catalog);
    if (models.length === 0) return null;
    return {
        providerId: LATTICE_PROVIDER_ID,
        name: "Lattice",
        api: "openai-completions",
        baseUrl,
        apiKeyEnvironment,
        models
    };
}

/**
Render the MiniMax Code profile artifacts from the canonical `.rulesync/`
sources through stock RuleSync targets.
*/
export function renderMcodeProfileArtifacts(options: { readonly repositoryRoot: string; readonly home?: string }): McodeProfileArtifacts {
    const repositoryRoot = path.resolve(options.repositoryRoot);
    const home = options.home ?? process.env.HOME?.trim() ?? homedir();
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-mcode-rulesync-"));
    try {
        const claudeRoot = path.join(temporary.path, "claude");
        generateInto(repositoryRoot, claudeRoot, ["claudecode"], ["hooks", "permissions"]);
        const settingsPath = path.join(claudeRoot, CLAUDE_SETTINGS_RELATIVE);
        if (!existsSync(settingsPath)) {
            throw new Error(`RuleSync did not generate the MiniMax Code hook projection: ${settingsPath}`);
        }
        const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
        const hooks = isRecord(settings) ? settings.hooks : undefined;
        if (!isRecord(hooks)) {
            throw new Error(`RuleSync generated no hooks for MiniMax Code: ${settingsPath}`);
        }
        const permissions = isRecord(settings) ? settings.permissions : undefined;
        const mcodeHooks = renderMcodeHooks(hooks);
        const deny = renderMcodeDenyEntries(permissions, home);
        const mcpServers = renderOperatorGatewayMcpServers(repositoryRoot);
        return {
            agentsMd: renderUserAgentsMd(repositoryRoot),
            hooks: mcodeHooks,
            deny,
            mcpServers,
            latticeProvider: renderLatticeProvider(repositoryRoot),
            hooksJson: `${JSON.stringify({ enabled: true, hooks: mcodeHooks }, null, 2)}\n`,
            permissionJson: renderPermissionDocument(deny)
        };
    } finally {
        temporary.remove();
    }
}

/**
Whether `linkPath` is already a link to `target`.
*/
function isLinkTo(linkPath: string, target: string): boolean {
    try {
        return lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === target;
    } catch {
        return false;
    }
}

/**
Make `linkPath` a link to `target`, replacing whatever it holds. The
profile directory belongs to AutoDev, so an entry that is not a link is
replaced rather than left behind.
*/
function writeLink(linkPath: string, target: string): void {
    try {
        if (lstatSync(linkPath).isSymbolicLink()) unlinkSync(linkPath);
        else rmSync(linkPath, { recursive: true, force: true });
    } catch {
        // Nothing to replace.
    }
    mkdirSync(path.dirname(linkPath), { recursive: true, mode: 0o700 });
    symlinkSync(target, linkPath);
}

function writeProfileFiles(
    files: ReadonlyArray<readonly [string, string]>,
    options: { readonly check?: boolean }
): { readonly written: string[]; readonly drifted: string[] } {
    const written: string[] = [];
    const drifted: string[] = [];
    for (const [filePath, expected] of files) {
        const current = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
        if (current === expected) continue;
        if (options.check) {
            drifted.push(filePath);
            continue;
        }
        mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        atomicWriteSync(filePath, expected, { mode: 0o600 });
        written.push(filePath);
    }
    return { written, drifted };
}

/**
The operator's own model configuration and credentials stay in the
operator's profile; the AutoDev profile links them so a session runs with
the models the operator configured.
*/
function reconcileProfileLinks(links: ReadonlyArray<readonly [string, string]>, options: { readonly check?: boolean }): string[] {
    const drifted: string[] = [];
    for (const [linkPath, target] of links) {
        if (!existsSync(target)) {
            if (existsSync(linkPath) && !options.check) {
                rmSync(linkPath, { force: true });
            }
            continue;
        }
        if (isLinkTo(linkPath, target)) continue;
        if (options.check) {
            drifted.push(linkPath);
            continue;
        }
        writeLink(linkPath, target);
    }
    return drifted;
}

/**
Keep the managed profile's credential home a real, owner-only directory.
A link (an earlier profile linked the operator's `auth`) is removed --
`unlinkSync` never follows it, so the operator's credential is untouched --
and a directory that already holds the managed sign-in is kept, only its
mode is narrowed.
*/
function reconcilePrivateAuthHome(authHome: string, options: { readonly check?: boolean }): string[] {
    let current: ReturnType<typeof lstatSync> | undefined;
    try {
        current = lstatSync(authHome);
    } catch {
        current = undefined;
    }
    const isPrivateDirectory = current?.isDirectory() === true && (current.mode & 0o777) === 0o700;
    if (isPrivateDirectory) return [];
    if (options.check) return [authHome];
    if (current?.isSymbolicLink() === true) unlinkSync(authHome);
    else if (current !== undefined && !current.isDirectory()) rmSync(authHome, { force: true });
    mkdirSync(authHome, { recursive: true, mode: 0o700 });
    chmodSync(authHome, 0o700);
    return [];
}

/**
MiniMax Code's OAuth states that carry a usable credential. Every other
state (`anonymous`, `authorizing`, `expired`, `error`, ...) needs a sign-in
before an ACP `session/new` can succeed.
*/
const MCODE_SIGNED_IN_STATES: ReadonlySet<string> = new Set(["authenticated", "refreshing"]);

/**
Read sign-in evidence for the managed ACP region from MiniMax Code's
non-secret `auth-state.json`. A different region is not readiness evidence.
The ACP `auth_required` verdict at `session/new` stays authoritative.
*/
export function isMcodeManagedRegionSignedIn(profileDirectory: string): boolean {
    const statePath = path.join(profileDirectory, MCODE_AUTH_DIRECTORY, "prod", MCODE_MANAGED_REGION.native, "mcode-public", "auth-state.json");
    try {
        const state: unknown = JSON.parse(readFileSync(statePath, "utf8"));
        return isRecord(state) && typeof state.status === "string" && MCODE_SIGNED_IN_STATES.has(state.status);
    } catch {
        return false;
    }
}

function removeObsoleteProfileFiles(
    profileDirectory: string,
    options: { readonly check?: boolean }
): { readonly removed: string[]; readonly drifted: string[] } {
    const removed: string[] = [];
    const drifted: string[] = [];
    for (const obsolete of OBSOLETE_PROFILE_FILES) {
        const obsoletePath = path.join(profileDirectory, obsolete);
        if (!existsSync(obsoletePath)) continue;
        if (options.check) {
            drifted.push(obsoletePath);
            continue;
        }
        rmSync(obsoletePath, { force: true });
        removed.push(obsoletePath);
    }
    return { removed, drifted };
}

/**
Resolve existing ancestors even when the final profile is not created yet.
In particular, a symlinked parent must not turn managed-profile cleanup
into writes inside the operator's standalone profile.
*/
function resolvedProfilePath(value: string): string {
    const absolute = path.resolve(value);
    try {
        return realpathSync(absolute);
    } catch (error) {
        if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
        const parent = path.dirname(absolute);
        if (parent === absolute) throw error;
        return path.join(resolvedProfilePath(parent), path.basename(absolute));
    }
}

/**
The operator's standalone MiniMax Code profile for `home`.
*/
export function operatorMcodeProfileDirectory(home: string): string {
    return path.join(home, OPERATOR_PROFILE_DIRECTORY);
}

/**
Refuse any lexical or resolved-path overlap between the managed profile and
the operator profile. The managed profile's reconciliation replaces and
removes files, and the operator enrollment merges into what it finds, so
neither may ever act on the other's tree.
*/
function assertProfilesDisjoint(managedProfile: string, operatorProfile: string): void {
    if (
        arePathsOverlapping(path.resolve(managedProfile), path.resolve(operatorProfile)) ||
        arePathsOverlapping(resolvedProfilePath(managedProfile), resolvedProfilePath(operatorProfile))
    ) {
        throw new Error("Managed MiniMax Code profile overlaps the operator profile.");
    }
}

/**
Materialize (or verify, with `check: true`) the AutoDev-managed MiniMax
Code profile. Never apply its destructive reconciliation rules to the
operator's standalone profile.
*/
export function materializeMcodeProfile(options: {
    readonly repositoryRoot: string;
    readonly profileDirectory: string;
    readonly home?: string;
    readonly check?: boolean;
    readonly artifacts?: McodeProfileArtifacts;
}): McodeProfileResult {
    const home = options.home ?? process.env.HOME?.trim() ?? homedir();
    const operatorProfile = operatorMcodeProfileDirectory(home);
    const profileDirectory = path.resolve(options.profileDirectory);
    assertProfilesDisjoint(profileDirectory, operatorProfile);
    const artifacts =
        options.artifacts ??
        renderMcodeProfileArtifacts({
            repositoryRoot: options.repositoryRoot,
            home
        });
    const isCheck = options.check === true;

    const files = writeProfileFiles(
        [
            [path.join(profileDirectory, PROFILE_INSTRUCTIONS_FILE), artifacts.agentsMd],
            [path.join(profileDirectory, PROFILE_HOOKS_FILE), artifacts.hooksJson],
            [path.join(profileDirectory, PROFILE_PERMISSION_FILE), artifacts.permissionJson]
        ],
        { check: isCheck }
    );
    const links = reconcileProfileLinks([[path.join(profileDirectory, "config.yaml"), path.join(operatorProfile, "config.yaml")]], {
        check: isCheck
    });
    const authHome = reconcilePrivateAuthHome(path.join(profileDirectory, MCODE_AUTH_DIRECTORY), { check: isCheck });
    const obsolete = removeObsoleteProfileFiles(profileDirectory, {
        check: isCheck
    });

    return {
        profileDirectory,
        written: files.written,
        drifted: [...files.drifted, ...links, ...authHome, ...obsolete.drifted],
        removed: obsolete.removed
    };
}

// ---------------------------------------------------------------------------
// Operator profile enrollment
// ---------------------------------------------------------------------------

/**
Delimits AutoDev's canonical rules inside the operator's own `AGENTS.md`.
Everything outside the block is the operator's and is preserved verbatim.
*/
const OPERATOR_RULES_BEGIN =
    "<!-- BEGIN AutoDev canonical rules: generated from .rulesync/rules by the AutoDev installer; edit the canonical source, not this block -->";
const OPERATOR_RULES_END = "<!-- END AutoDev canonical rules -->";

/**
MiniMax Code reads at most this many bytes of the global `AGENTS.md`
(`GLOBAL_INSTRUCTIONS_MAX_BYTES` in MiniMax Code 3.1). A longer document is
truncated silently, which would drop canonical rules while the profile
claimed to carry them.
*/
export const MCODE_GLOBAL_INSTRUCTIONS_MAX_BYTES = 32 * 1024;

/**
Where the installer records which hook groups and deny rules it merged
into the operator profile. It lives in the AutoDev home, never in the
operator profile, so a later reconciliation can retire exactly AutoDev's
own former contributions and nothing the operator wrote.
*/
export const OPERATOR_ENROLLMENT_RECORD = path.join("providers", "mcode-operator-enrollment.json");

interface OperatorEnrollmentRecord {
    readonly version: 1;
    readonly hooks: Readonly<Record<string, readonly string[]>>;
    readonly deny: readonly string[];
    readonly mcpServers: Readonly<Record<string, string>>;
    /**
    The MiniMax Code custom provider blocks AutoDev wrote into the operator's
    model configuration, keyed by provider id, each as the stable JSON AutoDev
    wrote. A block that still matches its record is AutoDev's own and may be
    updated or retired; one that does not is the operator's.
    */
    readonly providers: Readonly<Record<string, string>>;
}

export interface McodeOperatorEnrollmentResult {
    /**
  `null` when the operator profile does not exist, so nothing is enrolled.
  */
    readonly profileDirectory: string | null;
    readonly written: readonly string[];
    readonly drifted: readonly string[];
    /**
  Operator state enrollment will not override; each entry names the file
  and the operator choice that blocks it.
  */
    readonly conflicts: readonly string[];
}

/**
JSON with sorted object keys, so equal values compare equal.
*/
function stableJson(value: unknown): string {
    return JSON.stringify(value, (_key, inner: unknown) =>
        isRecord(inner) ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => FILE_NAME_COLLATOR.compare(left, right))) : inner
    );
}

function readOptionalText(filePath: string): string | null {
    return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
}

function readEnrollmentRecord(recordPath: string): OperatorEnrollmentRecord {
    const empty: OperatorEnrollmentRecord = {
        version: 1,
        hooks: {},
        deny: [],
        mcpServers: {},
        providers: {}
    };
    const text = readOptionalText(recordPath);
    if (text === null) return empty;
    const parsed = JSON.parse(text) as unknown;
    if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        !isRecord(parsed.hooks) ||
        !Array.isArray(parsed.deny) ||
        (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) ||
        (parsed.providers !== undefined && !isRecord(parsed.providers))
    ) {
        throw new Error(`The MiniMax Code operator enrollment record is not in the expected shape: ${recordPath}`);
    }
    const hooks: Record<string, string[]> = {};
    for (const [event, groups] of Object.entries(parsed.hooks)) {
        if (Array.isArray(groups)) {
            hooks[event] = groups.filter((group) => typeof group === "string");
        }
    }
    const mcpServers: Record<string, string> = {};
    if (isRecord(parsed.mcpServers)) {
        for (const [server, entry] of Object.entries(parsed.mcpServers)) {
            if (typeof entry === "string") mcpServers[server] = entry;
        }
    }
    const providers: Record<string, string> = {};
    if (isRecord(parsed.providers)) {
        for (const [provider, entry] of Object.entries(parsed.providers)) {
            if (typeof entry === "string") providers[provider] = entry;
        }
    }
    return {
        version: 1,
        hooks,
        deny: parsed.deny.filter((entry) => typeof entry === "string"),
        mcpServers,
        providers
    };
}

const OPERATOR_RULES_BLOCK = new RegExp(String.raw`${RegExp.escape(OPERATOR_RULES_BEGIN)}[\s\S]*?${RegExp.escape(OPERATOR_RULES_END)}\n?`, "u");

/**
The operator's `AGENTS.md` with AutoDev's canonical block reconciled. The
operator's own text is kept; the block replaces a previous block in place
or is appended after the operator's text.
*/
export function mergeOperatorInstructions(current: string | null, canonicalRules: string): string {
    const block = `${OPERATOR_RULES_BEGIN}\n${canonicalRules.trimEnd()}\n${OPERATOR_RULES_END}\n`;
    if (current === null || current.trim() === "") return block;
    if (OPERATOR_RULES_BLOCK.test(current)) {
        return current.replace(OPERATOR_RULES_BLOCK, () => block);
    }
    return `${current.trimEnd()}\n\n${block}`;
}

/**
Enroll the canonical hooks into the operator's hook configuration.

The canonical hooks are enrolled only when the operator's configuration can
carry them: a document that disables user hooks, or one that holds operator
hooks that are not enabled, is reported as a conflict and left alone. The
recorded hooks are returned when the enrollment happened and null when it did
not, so a part that was not enrolled keeps its previous record and AutoDev's
former contribution can still be retired once the conflict is resolved.
*/
function mergeOperatorHooksFile(options: {
    readonly hooksPath: string;
    readonly hooksDocument: Record<string, unknown> | null;
    readonly artifacts: McodeProfileArtifacts;
    readonly record: OperatorEnrollmentRecord;
    readonly conflicts: string[];
    readonly files: Array<readonly [string, string]>;
}): Readonly<Record<string, readonly string[]>> | null {
    const { hooksDocument, hooksPath, artifacts, record, conflicts, files } = options;
    if (hooksDocument === null) return null;
    const hasOperatorGroups =
        isRecord(hooksDocument.hooks) && Object.values(hooksDocument.hooks).some((groups) => Array.isArray(groups) && groups.length > 0);
    if (hooksDocument.enabled === false) {
        conflicts.push(`${hooksPath} disables user hooks ("enabled": false); the canonical hooks were not enrolled`);
        return null;
    }
    if (hasOperatorGroups && hooksDocument.enabled !== true) {
        conflicts.push(
            `${hooksPath} holds operator hooks that are not enabled; enabling user hooks for the canonical hooks would also enable them, so it was left unchanged`
        );
        return null;
    }
    files.push([hooksPath, formatJson(mergeOperatorHooks(hooksDocument, artifacts.hooks, record))]);
    return Object.fromEntries(Object.entries(artifacts.hooks).map(([event, groups]) => [event, Array.isArray(groups) ? groups.map(stableJson) : []]));
}

/**
The operator's hooks document with AutoDev's canonical groups reconciled.
Groups the record says AutoDev wrote earlier are retired; every other
operator group is kept in its place, ahead of the canonical groups.
*/
function mergeOperatorHooks(
    current: Record<string, unknown>,
    canonical: Readonly<Record<string, unknown>>,
    record: OperatorEnrollmentRecord
): Record<string, unknown> {
    const currentHooks = isRecord(current.hooks) ? current.hooks : {};
    const merged: Record<string, unknown> = {};
    const events = new Set([...Object.keys(currentHooks), ...Object.keys(canonical)]);
    for (const event of events) {
        const operatorGroups = currentHooks[event];
        const canonicalGroups = Array.isArray(canonical[event]) ? (canonical[event] as unknown[]) : [];
        if (operatorGroups !== undefined && !Array.isArray(operatorGroups)) {
            merged[event] = operatorGroups;
            continue;
        }
        const canonicalKeys = new Set(canonicalGroups.map(stableJson));
        const retired = new Set(record.hooks[event]);
        const kept = (operatorGroups ?? []).filter((group) => {
            const key = stableJson(group);
            return !retired.has(key) && !canonicalKeys.has(key);
        });
        const groups = [...kept, ...canonicalGroups];
        if (groups.length > 0) merged[event] = groups;
    }
    return { ...current, enabled: true, hooks: merged };
}

/**
The MiniMax Code custom provider block AutoDev writes for one provider, in the
shape MiniMax Code reads.

The credential is written as the `${NAME}` reference MiniMax Code resolves from
its own environment at request time, so no key is ever stored in the operator's
configuration.
*/
function customProviderBlock(provider: McodeLatticeProvider): Record<string, unknown> {
    return {
        name: provider.name,
        kind: "custom",
        enabled: true,
        api: provider.api,
        options: {
            apiKey: `\${${provider.apiKeyEnvironment}}`,
            baseURL: provider.baseUrl,
            authMode: "api-key"
        },
        models: Object.fromEntries(
            provider.models.map((model) => [
                model.id,
                {
                    name: model.displayName,
                    reasoning: model.reasoning,
                    tool_call: true
                }
            ])
        )
    };
}

/**
Reconcile AutoDev's Lattice provider with the operator's MiniMax Code model
configuration.

The operator's file is YAML and belongs to the operator, so the document is
edited in place: every other key, comment and ordering is kept, and only
AutoDev's own provider block is written. A block the operator owns -- one
AutoDev did not write, or one the operator changed after AutoDev wrote it --
is reported as a conflict and left untouched. A block AutoDev wrote and the
routing configuration no longer offers is retired.
*/
function mergeOperatorLatticeProvider(
    configPath: string,
    current: string | null,
    canonical: McodeLatticeProvider | null,
    record: OperatorEnrollmentRecord,
    conflicts: string[]
): {
    readonly text: string | null;
    readonly recorded: string | null;
} {
    const providerId = canonical?.providerId ?? LATTICE_PROVIDER_ID;
    const previous = record.providers[providerId] ?? null;
    let document;
    try {
        document = parseDocument(current ?? "");
    } catch {
        conflicts.push(`${configPath} is not valid YAML; the Lattice provider was not enrolled`);
        return { text: null, recorded: previous };
    }
    if (document.errors.length > 0 || (document.contents !== null && !isRecord(document.toJS()))) {
        conflicts.push(`${configPath} is not a valid YAML mapping; the Lattice provider was not enrolled`);
        return { text: null, recorded: previous };
    }
    const config: unknown = document.toJS();
    const customProviders = isRecord(config) ? config.custom_provider : undefined;
    if (customProviders !== undefined && customProviders !== null && !isRecord(customProviders)) {
        conflicts.push(`${configPath} has a non-object "custom_provider" field; the Lattice provider was not enrolled`);
        return { text: null, recorded: previous };
    }
    const existing = isRecord(customProviders) ? customProviders[providerId] : undefined;
    const canonicalBlock = canonical === null ? null : customProviderBlock(canonical);

    if (canonicalBlock === null) {
        // AutoDev no longer offers the provider: its own block is retired, and
        // a block the operator owns is left alone.
        if (existing === undefined || existing === null || previous === null || stableJson(existing) !== previous) {
            return { text: null, recorded: null };
        }
        document.deleteIn(["custom_provider", providerId]);
        return { text: document.toString(), recorded: null };
    }

    const canonicalKey = stableJson(canonicalBlock);
    if (existing !== undefined && existing !== null) {
        const existingKey = stableJson(existing);
        if (existingKey === canonicalKey) return { text: null, recorded: canonicalKey };
        if (previous !== null && existingKey === previous) {
            document.setIn(["custom_provider", providerId], canonicalBlock);
            return { text: document.toString(), recorded: canonicalKey };
        }
        conflicts.push(
            `${configPath} defines the "${providerId}" model provider outside AutoDev; remove it or reconcile it to enroll AutoDev's Lattice provider`
        );
        return { text: null, recorded: previous };
    }

    document.setIn(["custom_provider", providerId], canonicalBlock);
    return { text: document.toString(), recorded: canonicalKey };
}

/**
The operator's permission document with AutoDev's canonical deny rules
reconciled. The operator's allow and ask rules, and deny rules AutoDev did
not write, are kept unchanged.
*/
function mergeOperatorPermissions(
    current: Record<string, unknown>,
    canonicalDeny: readonly McodePermissionEntry[],
    record: OperatorEnrollmentRecord
): Record<string, unknown> {
    const canonicalKeys = new Set(canonicalDeny.map(stableJson));
    const retired = new Set(record.deny);
    const operatorDeny = Array.isArray(current.deny) ? current.deny : [];
    const kept = operatorDeny.filter((entry) => {
        const key = stableJson(entry);
        return !retired.has(key) && !canonicalKeys.has(key);
    });
    // The operator's key order is kept; a new document gets MiniMax Code's own.
    const merged: Record<string, unknown> = {
        version: 2,
        allow: [],
        ask: [],
        ...current,
        deny: [...kept, ...canonicalDeny]
    };
    return { ...current, ...merged };
}

function isAutoDevelopmentGatewayMcpEntry(serverName: string, entry: unknown): boolean {
    if (!isRecord(entry) || entry.command !== "bash" || !Array.isArray(entry.args) || entry.args.length !== 2 || entry.args[0] !== "-lc")
        return false;
    const script = entry.args[1];
    if (typeof script !== "string") return false;
    return script.includes("run-autodev-mcp.sh") && script.trim().endsWith(` ${serverName}`);
}

/**
Merge AutoDev's canonical gateway MCP entries into the operator's `mcp.json`.

Unrelated operator servers are preserved verbatim. Previously recorded AutoDev
entries that are no longer canonical are retired only when they still match
AutoDev's recorded entry. A canonical server name that the operator configured
outside AutoDev's gateway wrapper is reported as a conflict and left untouched.
*/
function mergeOperatorMcpServers(
    mcpPath: string,
    current: Record<string, unknown>,
    canonical: Readonly<Record<string, McodeGatewayMcpEntry>>,
    record: OperatorEnrollmentRecord,
    conflicts: string[]
): {
    readonly document: Record<string, unknown>;
    readonly recorded: Readonly<Record<string, string>>;
} | null {
    if (current.mcpServers !== undefined && !isRecord(current.mcpServers)) {
        conflicts.push(`${mcpPath} has a non-object "mcpServers" field; canonical gateway MCPs were not enrolled`);
        return null;
    }
    const existing = isRecord(current.mcpServers) ? current.mcpServers : {};
    const merged: Record<string, unknown> = {};
    const recorded: Record<string, string> = {};

    for (const [name, entry] of Object.entries(existing)) {
        if (Object.hasOwn(canonical, name)) continue;
        const previous = record.mcpServers[name];
        if (previous !== undefined && stableJson(entry) === previous) {
            // Retired AutoDev-managed server whose entry still matches our record.
            continue;
        }
        merged[name] = entry;
    }

    for (const [name, canonicalEntry] of Object.entries(canonical)) {
        const canonicalKey = stableJson(canonicalEntry);
        if (!Object.hasOwn(existing, name)) {
            merged[name] = canonicalEntry;
            recorded[name] = canonicalKey;
            continue;
        }
        const existingEntry = existing[name];
        const existingKey = stableJson(existingEntry);
        const previous = record.mcpServers[name];
        if (
            existingKey === canonicalKey ||
            (previous !== undefined && existingKey === previous) ||
            isAutoDevelopmentGatewayMcpEntry(name, existingEntry)
        ) {
            merged[name] = canonicalEntry;
            recorded[name] = canonicalKey;
            continue;
        }
        conflicts.push(
            `${mcpPath} defines MCP server "${name}" outside AutoDev's shared gateway; remove or migrate it to enroll AutoDev's gateway entry`
        );
        merged[name] = existingEntry;
        if (previous !== undefined) recorded[name] = previous;
    }

    return {
        document: { ...current, mcpServers: merged },
        recorded
    };
}

function parseOperatorJson(filePath: string, conflicts: string[]): Record<string, unknown> | null {
    const text = readOptionalText(filePath);
    if (text === null) return {};
    try {
        const parsed = JSON.parse(text) as unknown;
        if (isRecord(parsed)) return parsed;
    } catch {
        // Reported below.
    }
    conflicts.push(`${filePath} is not a JSON object; it was left unchanged`);
    return null;
}

function formatJson(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

/**
Enroll (or verify, with `check: true`) the operator's standalone MiniMax
Code profile with the canonical RuleSync projection: the canonical rules
in its global `AGENTS.md`, the canonical hooks (session bootstrap, command
policy, skill-read telemetry, role sandbox) in its `hooks.json`, the
canonical deny rules in its `permission.json`, and gateway-backed MCP
references for the root orchestrator role in its `mcp.json`. Skills need no
write here: MiniMax Code reads the user-level `~/.agents/skills` AutoDev
already materializes.

Enrollment merges and never replaces. The operator's own instructions,
hooks, allow/ask rules, unrelated MCP servers, model configuration,
credentials and history are left as they are; an operator choice enrollment
would have to override (user hooks explicitly disabled, a file that is not
JSON, an unsupported permission schema, a conflicting non-gateway MCP server
with a canonical AutoDev name) is reported as a conflict instead.

An absent operator profile means MiniMax Code has never run as this user,
so nothing is created.
*/
export function enrollMcodeOperatorProfile(options: {
    readonly repositoryRoot: string;
    readonly managedProfileDirectory: string;
    readonly enrollmentRecord: string;
    readonly home?: string;
    readonly check?: boolean;
    readonly artifacts?: McodeProfileArtifacts;
}): McodeOperatorEnrollmentResult {
    const home = options.home ?? process.env.HOME?.trim() ?? homedir();
    const profileDirectory = operatorMcodeProfileDirectory(home);
    assertProfilesDisjoint(options.managedProfileDirectory, profileDirectory);
    if (arePathsOverlapping(resolvedProfilePath(options.enrollmentRecord), resolvedProfilePath(profileDirectory))) {
        throw new Error("The MiniMax Code operator enrollment record must live outside the operator profile.");
    }
    let profileStat;
    try {
        profileStat = lstatSync(profileDirectory);
    } catch {
        return { profileDirectory: null, written: [], drifted: [], conflicts: [] };
    }
    if (!profileStat.isDirectory()) {
        return {
            profileDirectory,
            written: [],
            drifted: [],
            conflicts: [`${profileDirectory} is not a directory; MiniMax Code operator enrollment was skipped`]
        };
    }

    const artifacts =
        options.artifacts ??
        renderMcodeProfileArtifacts({
            repositoryRoot: options.repositoryRoot,
            home
        });
    const record = readEnrollmentRecord(options.enrollmentRecord);
    const conflicts: string[] = [];
    const files: Array<readonly [string, string]> = [];
    // A part that is not enrolled keeps its previous record, so AutoDev's
    // former contribution can still be retired once the conflict is resolved.
    let recordedHooks = record.hooks;
    let recordedDeny = record.deny;
    let recordedMcpServers = record.mcpServers;
    let recordedProviders = record.providers;

    const instructionsPath = path.join(profileDirectory, PROFILE_INSTRUCTIONS_FILE);
    const instructions = mergeOperatorInstructions(readOptionalText(instructionsPath), artifacts.agentsMd);
    if (Buffer.byteLength(instructions) > MCODE_GLOBAL_INSTRUCTIONS_MAX_BYTES) {
        conflicts.push(
            `${instructionsPath} would exceed MiniMax Code's ${MCODE_GLOBAL_INSTRUCTIONS_MAX_BYTES}-byte global instruction limit with the canonical rules; it was left unchanged`
        );
    } else {
        files.push([instructionsPath, instructions]);
    }

    const hooksPath = path.join(profileDirectory, PROFILE_HOOKS_FILE);
    const hooksDocument = parseOperatorJson(hooksPath, conflicts);
    const enrolledHooks = mergeOperatorHooksFile({ hooksPath, hooksDocument, artifacts, record, conflicts, files });
    if (enrolledHooks !== null) recordedHooks = enrolledHooks;

    const permissionPath = path.join(profileDirectory, PROFILE_PERMISSION_FILE);
    const permissionDocument = parseOperatorJson(permissionPath, conflicts);
    if (permissionDocument !== null) {
        if (permissionDocument.version === undefined || permissionDocument.version === 2) {
            files.push([permissionPath, formatJson(mergeOperatorPermissions(permissionDocument, artifacts.deny, record))]);
            recordedDeny = artifacts.deny.map(stableJson);
        } else {
            conflicts.push(
                `${permissionPath} uses permission schema version ${String(permissionDocument.version)}, not 2; the canonical deny rules were not enrolled`
            );
        }
    }

    const mcpPath = path.join(profileDirectory, PROFILE_MCP_FILE);
    const mcpDocument = parseOperatorJson(mcpPath, conflicts);
    if (mcpDocument !== null) {
        const mergedMcp = mergeOperatorMcpServers(mcpPath, mcpDocument, artifacts.mcpServers, record, conflicts);
        if (mergedMcp !== null) {
            files.push([mcpPath, formatJson(mergedMcp.document)]);
            recordedMcpServers = mergedMcp.recorded;
        }
    }

    const configPath = path.join(profileDirectory, PROFILE_CONFIG_FILE);
    // A runtime-confirmed model set must survive subsequent installer runs.
    // The catalogue is only a bootstrap/metadata source, not account availability.
    const latticeProvider = artifacts.latticeProvider;
    const registeredModels = recordedLatticeModels(record);
    const canonicalLattice = latticeProvider && registeredModels !== null ? { ...latticeProvider, models: registeredModels } : latticeProvider;
    const mergedLattice = mergeOperatorLatticeProvider(configPath, readOptionalText(configPath), canonicalLattice, record, conflicts);
    if (mergedLattice.text !== null) files.push([configPath, mergedLattice.text]);
    const otherProviders: Record<string, string> = Object.fromEntries(
        Object.entries(recordedProviders).filter(([providerId]) => providerId !== LATTICE_PROVIDER_ID)
    );
    recordedProviders = mergedLattice.recorded === null ? otherProviders : { ...otherProviders, [LATTICE_PROVIDER_ID]: mergedLattice.recorded };

    const isCheck = options.check === true;
    const written = writeProfileFiles(files, { check: isCheck });
    const nextRecord: OperatorEnrollmentRecord = {
        version: 1,
        hooks: recordedHooks,
        deny: recordedDeny,
        mcpServers: recordedMcpServers,
        providers: recordedProviders
    };
    const recordFiles = writeProfileFiles([[options.enrollmentRecord, formatJson(nextRecord)]], { check: isCheck });
    return {
        profileDirectory,
        written: [...written.written, ...recordFiles.written],
        drifted: [...written.drifted, ...recordFiles.drifted],
        conflicts
    };
}

/**
Reconcile only the owned Lattice contribution after a successful account model
listing. The executor and standalone profile share this model configuration;
never overwrite an operator-owned provider or touch its credentials.
*/
export function reconcileMcodeLatticeModels(options: {
    readonly autodevHome: string;
    readonly home: string;
    readonly baseUrl: string;
    readonly apiKeyEnvironment: string;
    readonly models: readonly { readonly id: string; readonly displayName: string | null }[];
}): void {
    const profile = operatorMcodeProfileDirectory(options.home);
    const managed = path.join(options.autodevHome, "providers", "mcode");
    const recordPath = path.join(options.autodevHome, OPERATOR_ENROLLMENT_RECORD);
    assertProfilesDisjoint(managed, profile);
    if (!existsSync(profile) || !lstatSync(profile).isDirectory()) {
        throw new Error("Lattice executor configuration is unavailable: initialize the MiniMax Code profile and run the AutoDev installer.");
    }
    if (!existsSync(managed) || !lstatSync(managed).isDirectory()) {
        throw new Error("Lattice managed executor profile is unavailable: run the AutoDev installer.");
    }
    const record = readEnrollmentRecord(recordPath);
    const metadata = recordedLatticeModels(record);
    const canonical: McodeLatticeProvider = {
        providerId: LATTICE_PROVIDER_ID,
        name: "Lattice",
        api: "openai-completions",
        baseUrl: options.baseUrl,
        apiKeyEnvironment: options.apiKeyEnvironment,
        models: options.models.map(({ id, displayName }) => ({
            id,
            displayName: displayName ?? metadata?.find((model) => model.id === id)?.displayName ?? id,
            reasoning: metadata?.find((model) => model.id === id)?.reasoning ?? false
        }))
    };
    const configPath = path.join(profile, PROFILE_CONFIG_FILE);
    const conflicts: string[] = [];
    const merged = mergeOperatorLatticeProvider(configPath, readOptionalText(configPath), canonical, record, conflicts);
    if (conflicts.length > 0) throw new Error(conflicts.join("; "));
    if (merged.recorded === null) throw new Error("Lattice executor registration was not confirmed.");
    if (merged.text !== null) writeProfileFiles([[configPath, merged.text]], {});
    writeProfileFiles([[recordPath, formatJson({ ...record, providers: { ...record.providers, [LATTICE_PROVIDER_ID]: merged.recorded } })]], {});
    reconcileProfileLinks([[path.join(managed, PROFILE_CONFIG_FILE), configPath]], {});
}

function recordedLatticeModels(record: OperatorEnrollmentRecord): McodeLatticeModel[] | null {
    const raw = record.providers[LATTICE_PROVIDER_ID];
    if (raw === undefined) return null;
    const block: unknown = JSON.parse(raw);
    if (!isRecord(block) || !isRecord(block.models)) return null;
    return Object.entries(block.models).flatMap(([id, metadata]) =>
        isRecord(metadata) && typeof metadata.name === "string" && typeof metadata.reasoning === "boolean"
            ? [{ id, displayName: metadata.name, reasoning: metadata.reasoning }]
            : []
    );
}

export interface McodeProfilesResult {
    readonly managed: McodeProfileResult;
    readonly operator: McodeOperatorEnrollmentResult;
}

/**
Reconcile (or verify, with `check: true`) both MiniMax Code profiles from
one rendering of the canonical sources: the AutoDev-managed profile that
Runtime-managed `mcode acp` sessions run against, and the operator's
standalone profile.
*/
export function reconcileMcodeProfiles(options: {
    readonly repositoryRoot: string;
    readonly autodevHome: string;
    readonly home?: string;
    readonly check?: boolean;
}): McodeProfilesResult {
    const home = options.home ?? process.env.HOME?.trim() ?? homedir();
    const managedProfileDirectory = path.join(options.autodevHome, "providers", "mcode");
    assertProfilesDisjoint(managedProfileDirectory, operatorMcodeProfileDirectory(home));
    const artifacts = renderMcodeProfileArtifacts({
        repositoryRoot: options.repositoryRoot,
        home
    });
    const operator = enrollMcodeOperatorProfile({
        repositoryRoot: options.repositoryRoot,
        managedProfileDirectory,
        enrollmentRecord: path.join(options.autodevHome, OPERATOR_ENROLLMENT_RECORD),
        home,
        check: options.check === true,
        artifacts
    });
    const managed = materializeMcodeProfile({
        repositoryRoot: options.repositoryRoot,
        profileDirectory: managedProfileDirectory,
        home,
        check: options.check === true,
        artifacts
    });
    return { managed, operator };
}
