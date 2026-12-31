/**
The owner of AutoDev tool names and canonical MCP wire identities.

AutoDev-owned identifiers exposed on the Codex code-mode `tools` global use
`<namespace>__<tool>` with snake_case segments. MCP identities also use the
`mcp__` namespace, while preserving the server and bare tool spelling returned
by each MCP server. The MCP grammar and identity helpers below are the source of
truth for those names.

Bridges, hooks, MCP launchers, the Codex code-mode shim, and tests use these
constants and helpers instead of rebuilding identities. `normalizeToolName`
is for matching provider-native aliases; it does not format or parse MCP names.

CLI-required exceptions are documented at the bottom of this file. They are
PascalCase / lowercase names that the upstream CLI fixes and that the
bridge translates into the canonical names below; do not adopt their
style for a new AutoDev tool.
*/

/**
Normalize provider tool names for policy matching. Trim surrounding whitespace,
lowercase the name, and collapse runs of spaces or hyphens to underscores.
Existing underscores, including namespace separators, are preserved.
*/
export function normalizeToolName(name: string): string {
    return name
        .trim()
        .toLowerCase()
        .replaceAll(/[\s-]+/gu, "_");
}

// Canonical workspace-goals Incur operations expose bare names to direct
// MCP clients; the ordinary ChatGPT gateway mounts them under this prefix.
export const WORKSPACE_GOAL_SERVER = "workspace-goals";
export const WORKSPACE_GOAL_TOOL_PREFIX = normalizeToolName(WORKSPACE_GOAL_SERVER) + "__";
export const GET_GOAL_TOOL = "get_goal";
export const SET_GOAL_TOOL = "set_goal";
export const UPDATE_GOAL_TOOL = "update_goal";
export const CLEAR_GOAL_TOOL = "clear_goal";
export const GOAL_CONTINUE_TOOL = "request_goal_continuation";
export const WORKSPACE_GOAL_TOOL_NAMES = [GET_GOAL_TOOL, SET_GOAL_TOOL, UPDATE_GOAL_TOOL, CLEAR_GOAL_TOOL, GOAL_CONTINUE_TOOL] as const;
export const MOUNTED_GET_GOAL_TOOL = WORKSPACE_GOAL_TOOL_PREFIX + GET_GOAL_TOOL;

// ---------------------------------------------------------------------------
// Codex code-mode meta-tool. The runtime delivers every other tool through
// this one; the model writes raw JavaScript that runs in a V8 isolate where
// the rest of the surface hangs off the `tools` global.
// ---------------------------------------------------------------------------

/**
The Codex code-mode meta-tool. Plain `exec`, no namespace.
*/
export const EXEC_TOOL = "exec" as const;

// ---------------------------------------------------------------------------
// Multi-agent delegation. Hangs off `tools.multi_agent_v1__*` in code mode.
// ---------------------------------------------------------------------------

/**
Namespace prefix for the multi-agent delegation surface. Versioned.
*/
export const MULTI_AGENT_NAMESPACE = "multi_agent_v1" as const;

/**
Build a canonical multi-agent tool name from the suffix.
*/
export function multiAgentToolName(suffix: string): string {
    return `${MULTI_AGENT_NAMESPACE}__${suffix}`;
}

/**
Spawn a child agent.
*/
export const MULTI_AGENT_SPAWN_TOOL = multiAgentToolName("spawn_agent");

/**
Wait for one or more child threads to reach a terminal state.
*/
export const MULTI_AGENT_WAIT_TOOL = multiAgentToolName("wait_agent");

/**
Close a terminal child thread.
*/
export const MULTI_AGENT_CLOSE_TOOL = multiAgentToolName("close_agent");

/**
Resume a suspended child thread.
*/
export const MULTI_AGENT_RESUME_TOOL = multiAgentToolName("resume_agent");

/**
Send a follow-up message into a running child thread.
*/
export const MULTI_AGENT_SEND_INPUT_TOOL = multiAgentToolName("send_input");

// ---------------------------------------------------------------------------
// MCP tools. Codex prefixes every MCP tool with `mcp__<server>__`; the bare
// `<server>__<tool>` form below is what bridges and tests reference before
// the prefix is added.
// ---------------------------------------------------------------------------

/**
Namespace prefix Codex adds to every MCP tool name.
*/
export const MCP_NAMESPACE = "mcp" as const;
export const MCP_NAMESPACE_SEPARATOR = "__" as const;
export const MCP_NAMESPACE_PREFIX = `${MCP_NAMESPACE}${MCP_NAMESPACE_SEPARATOR}` as const;

/**
Strict MCP segment grammar:
- Server names allow ASCII alphanumerics, hyphens, and non-consecutive internal
  single underscores (preserving exact wire case, e.g. `cocoindex-code`,
  `codex_app`, `openaiDeveloperDocs`). Double underscores, leading/trailing
  underscores, whitespace, and path/control characters are rejected so the `__`
  namespace delimiter is always unambiguous.
- Bare tool names allow ASCII alphanumerics, hyphens, dots, and non-consecutive
  single underscores (preserving exact wire case, e.g. `lsp_goto_definition`,
  `playtest.run`, `create-issue`). Leading underscores and `__` are rejected.
*/
const MCP_SERVER_SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]|_(?=[A-Za-z0-9-]))*$/u;
const MCP_TOOL_SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]|_(?=[A-Za-z0-9.-]))*$/u;

export interface ParsedMcpToolName {
    readonly server: string;
    readonly tool: string;
    readonly qualifiedName: string;
}

export type ParsedMcpPermissionKey =
    | {
          readonly kind: "server";
          readonly server: string;
          readonly key: string;
      }
    | {
          readonly kind: "tool";
          readonly server: string;
          readonly tool: string;
          readonly key: string;
      };

export function isValidMcpServerName(server: string): boolean {
    return MCP_SERVER_SEGMENT_PATTERN.test(server);
}

export function isValidMcpBareToolName(tool: string): boolean {
    return MCP_TOOL_SEGMENT_PATTERN.test(tool);
}

/**
Build the canonical MCP tool name from untrusted server and bare tool segments,
preserving exact wire spelling. Returns null if either segment is invalid or
ambiguous.
*/
export function tryMcpToolName(server: string, tool: string): string | null {
    if (!isValidMcpServerName(server) || !isValidMcpBareToolName(tool)) return null;
    return `${MCP_NAMESPACE_PREFIX}${server}${MCP_NAMESPACE_SEPARATOR}${tool}`;
}

/**
Build the canonical MCP tool name from server and bare tool name, validating
both segments against the shared strict grammar.
*/
export function mcpToolName(server: string, tool: string): string {
    const qualified = tryMcpToolName(server, tool);
    if (qualified === null) {
        throw new RangeError(`Invalid MCP tool identity: server="${server}", tool="${tool}"`);
    }
    return qualified;
}

/**
Build a server-level MCP permission key (`mcp__<server>`) from untrusted input.
*/
export function tryMcpServerPermissionKey(server: string): string | null {
    return isValidMcpServerName(server) ? `${MCP_NAMESPACE_PREFIX}${server}` : null;
}

/**
Build a validated server-level MCP permission key (`mcp__<server>`).
*/
export function mcpServerPermissionKey(server: string): string {
    const key = tryMcpServerPermissionKey(server);
    if (key === null) {
        throw new RangeError(`Invalid MCP server name: "${server}"`);
    }
    return key;
}

/**
Parse an exact canonical MCP tool name (`mcp__<server>__<tool>`), preserving
exact wire spelling and rejecting leading/trailing whitespace, invalid segments,
or ambiguous `__` delimiters.
*/
export function parseMcpToolName(name: string): ParsedMcpToolName | null {
    if (!name.startsWith(MCP_NAMESPACE_PREFIX)) return null;
    const remainder = name.slice(MCP_NAMESPACE_PREFIX.length);
    const separatorIndex = remainder.indexOf(MCP_NAMESPACE_SEPARATOR);
    if (separatorIndex === -1) return null;
    const server = remainder.slice(0, separatorIndex);
    const tool = remainder.slice(separatorIndex + MCP_NAMESPACE_SEPARATOR.length);
    if (!isValidMcpServerName(server) || !isValidMcpBareToolName(tool)) return null;
    return { server, tool, qualifiedName: name };
}

/**
Parse a canonical MCP permission key from `.rulesync/permissions.jsonc` as
either a server-level key (`mcp__<server>`) or a tool-level key
(`mcp__<server>__<tool>`).
*/
export function parseMcpPermissionKey(key: string): ParsedMcpPermissionKey | null {
    if (!key.startsWith(MCP_NAMESPACE_PREFIX)) return null;
    const remainder = key.slice(MCP_NAMESPACE_PREFIX.length);
    if (!remainder.includes(MCP_NAMESPACE_SEPARATOR)) {
        return isValidMcpServerName(remainder) ? { kind: "server", server: remainder, key } : null;
    }
    const parsed = parseMcpToolName(key);
    return parsed ? { kind: "tool", server: parsed.server, tool: parsed.tool, key } : null;
}

/**
Whether `name` attempts to address the `mcp__` namespace (including leading
whitespace or case variants such as `MCP__...`).
*/
export function hasMcpNamespacePrefix(name: string): boolean {
    return name.trimStart().toLowerCase().startsWith(MCP_NAMESPACE_PREFIX);
}

/**
Whether `name` targets the `mcp__` namespace without forming a valid canonical
`mcp__<server>__<tool>` identity.
*/
export function isMalformedMcpToolName(name: string): boolean {
    return hasMcpNamespacePrefix(name) && parseMcpToolName(name) === null;
}

// ---------------------------------------------------------------------------
// AutoDev-owned MCP servers. Each entry is the server's bare name; tools
// living under it are referenced as `mcp__<server>__<tool>`.
// ---------------------------------------------------------------------------

export const MCP_SERVER_LSP = "lsp" as const;
export const MCP_SERVER_COCOINDEX = "cocoindex-code" as const;
/**
AutoDev's structural code graph: transitive callers/callees and file
dependencies, served by the Runtime's shared code-graph service.
*/
export const MCP_SERVER_CODE_GRAPH = "code-graph" as const;
export const MCP_SERVER_PLAYWRIGHT = "playwright" as const;
export const MCP_SERVER_OPENAI_DEVELOPER_DOCS = "openaiDeveloperDocs" as const;
export const MCP_SERVER_CONTEXT7 = "context7" as const;
export const MCP_SERVER_GOOGLE_DEVELOPER_KNOWLEDGE = "googleDeveloperKnowledge" as const;
export const MCP_SERVER_EXA = "exa" as const;
export const MCP_SERVER_PLAYTEST = "playtest" as const;
export const MCP_SERVER_GITHUB = "github" as const;
export const MCP_SERVER_XACPX = "xacpx" as const;
/**
How a workspace that delivers through pull requests opens, reviews and merges
them.
*/
export const MCP_SERVER_DELIVERY = "delivery" as const;
export const MCP_SERVER_AUTODEV = "autodev" as const;
/**
AutoDev's declarative command surface: operator-approved, fixed executable and
argument definitions exposed as individually discoverable MCP tools.
*/
export const MCP_SERVER_COMMANDS = "commands" as const;
/**
AutoDev's one file-interaction surface:
`@modelcontextprotocol/server-filesystem`, confined to the turn's workspace.
Every provider-native file tool is disabled in its favour.
*/
export const MCP_SERVER_FILESYSTEM = "filesystem" as const;
/**
Set to "1" in a read-only role's MCP environment to start it `--read-only`.
*/
export const MCP_FILESYSTEM_READ_ONLY_ENV = "AUTODEV_MCP_READ_ONLY" as const;
export const MCP_FILESYSTEM_WORKSPACE_ONLY_ENV = "AUTODEV_MCP_WORKSPACE_ONLY" as const;

/**
Codex App tools live behind the codex-app-tools plugin and are surfaced to
the model as a plugin-provided MCP server, not through the rulesync catalog.
The orchestrator role gates this server to a single tool.
*/
export const MCP_SERVER_CODEX_APP = "codex_app" as const;
export const CODEX_APP_REQUEST_USER_INPUT_TOOL = "request_user_input" as const;

// ---------------------------------------------------------------------------
// Codex-native web research tools. These reach the Codex Responses catalog,
// not an MCP server.
// ---------------------------------------------------------------------------

/**
Codex's hosted web search.
*/
export const WEB_SEARCH_TOOL = "web_search" as const;

/**
Codex's hosted web fetch.
*/
export const WEB_FETCH_TOOL = "web_fetch" as const;

const DISABLED_NATIVE_WEB_TOOLS: ReadonlySet<string> = new Set([
    "web_search",
    "web_fetch",
    "websearch",
    "webfetch",
    "search_web",
    "read_url_content",
    "fetch_url",
    "google_web_search"
]);

/**
Whether `toolName` is a provider-native web search or web fetch tool disabled
in favor of the Exa MCP server (`exa`).
*/
export function isDisabledNativeWebTool(toolName: string): boolean {
    return DISABLED_NATIVE_WEB_TOOLS.has(normalizeToolName(toolName));
}

const DISABLED_NATIVE_DELEGATION_TOOLS: ReadonlySet<string> = new Set([
    "task",
    "agent",
    "subagent",
    "invoke_subagent",
    "define_subagent",
    "manage_subagents",
    "spawn_agent",
    "send_input",
    "wait_agent",
    "close_agent",
    "dispatch_agent",
    "run_subagent",
    "multi_agent_v1__spawn_agent",
    "multi_agent_v1__send_input",
    "multi_agent_v1__wait_agent",
    "multi_agent_v1__close_agent"
]);

/**
Whether `toolName` is a provider-native subagent or task delegation tool
disabled in favor of exclusive XACPX MCP delegation (`mcp__xacpx__*`).
*/
export function isDisabledNativeDelegationTool(toolName: string): boolean {
    return DISABLED_NATIVE_DELEGATION_TOOLS.has(normalizeToolName(toolName));
}

// ---------------------------------------------------------------------------
// Naming convention enforcement.
// ---------------------------------------------------------------------------

/**
The source naming pattern used by the AutoDev tool-name audit for
multi-segment identifiers:

  `multi_agent_v1__<bare>`     -- multi-agent delegation surface
  `mcp__<server>__<bare>`      -- the project's conventional MCP identifiers

This is not the parser for native MCP tool names. Those names preserve the
server's wire spelling and may use the broader MCP segment grammar defined
above; use `parseMcpToolName` for them.

Single-segment canonical names (`exec`, `web_search`, `web_fetch`,
`request_user_input`) are NOT matched by the regex on purpose: a namespace
prefix such as `multi_agent_v1` looks syntactically like a single-segment
snake_case string, and the only way to distinguish a real tool name from a
namespace prefix is membership in `CANONICAL_SINGLE_SEGMENT_NAMES`. The
audit (`auditToolNames`) is the public surface; the regex is the lower-level
check for multi-segment names only.

`<bare>` is `[a-z][a-z0-9_]*`. `<server>` is `[a-z][a-zA-Z0-9_-]*` to allow
the historical `openaiDeveloperDocs` server name. PascalCase, lowercase
bash-style names, and unrelated mixed forms do not match; they belong in
one of the documented CLI exception sets.
*/
export const CANONICAL_TOOL_NAME_PATTERN = /^(?:multi_agent_v1__[a-z][a-z0-9_]*|mcp__[a-z][a-zA-Z0-9_-]*__[a-z][a-z0-9_]*)$/;

// The set of single-segment snake_case names that ARE canonical. A future
// audit may add to this; the CLI exception set stays in the documented
// exception maps so single-segment strings like `bash` and `search_web`
// remain unambiguously exceptions rather than canonical.
const CANONICAL_SINGLE_SEGMENT_NAMES: ReadonlySet<string> = new Set([EXEC_TOOL, WEB_SEARCH_TOOL, WEB_FETCH_TOOL, CODEX_APP_REQUEST_USER_INPUT_TOOL]);

/**
True if `name` matches the canonical AutoDev tool-name convention.

Multi-segment names (e.g. `multi_agent_v1__spawn_agent`,
`mcp__lsp__lsp_goto_definition`) are checked against the canonical regex.
Single-segment names (e.g. `exec`, `web_search`) are checked against the
explicit canonical set; the regex alone would also match namespace prefixes
like `multi_agent_v1`, so the regex is reserved for unambiguous forms.
*/
export function isCanonicalToolName(name: string): boolean {
    return CANONICAL_SINGLE_SEGMENT_NAMES.has(name) || CANONICAL_TOOL_NAME_PATTERN.test(name);
}

// ---------------------------------------------------------------------------
// CLI-required exceptions. These are upstream CLI tool names that the bridge
// translates into canonical AutoDev names; they are documented here so a
// future reader knows they are intentional, not a violation of the convention.
// ---------------------------------------------------------------------------

/**
Claude CLI native tools. PascalCase is fixed by the Claude CLI; renaming
would break every recorded Claude turn. The Claude bridge keeps them and
translates them into the canonical Codex surface on the way out.
*/
export const CLAUDE_NATIVE_TOOL_EXCEPTIONS = {
    webSearch: "WebSearch",
    webFetch: "WebFetch",
    agent: "Agent"
} as const;

/**
Antigravity CLI native tools. `search_web` and `read_url_content` are
Antigravity's web-research tool names; the bridge exposes Codex's
`web_search` / `web_fetch` to the model. `bash`, `read_file`, `write_file`,
`edit_file`, `glob`, `grep` and the others are Antigravity's local file
system tools; the bridge translates them into Codex's `exec_command` and
the role's MCP tools. `call_mcp_tool` is the provider-native lazy dispatcher
for servers in Antigravity's MCP manifest; it does not flatten each server
tool into a separate function.
*/
export const ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS = {
    searchWeb: "search_web",
    readUrlContent: "read_url_content",
    bash: "bash",
    readFile: "read_file",
    writeFile: "write_file",
    editFile: "edit_file",
    glob: "glob",
    grep: "grep",
    callMcpTool: "call_mcp_tool",
    invokeSubagent: "invoke_subagent"
} as const;

/**
Copilot CLI native tools. The bridge translates `bash`/`shell`/`execute`
into Codex's `exec_command` and passes through Codex-shaped MCP tools.
*/
export const COPILOT_NATIVE_TOOL_EXCEPTIONS = {
    bash: "bash",
    shell: "shell",
    execute: "execute"
} as const;

/**
MiniMax Code native tool names, in the canonical AutoDev dialect.

MiniMax Code names its own file tools `read`, `write` and `edit`, while the
canonical hook declarations name the Codex dialect (`read_file`,
`write_to_file`, `replace_file_content`). The hook implementations read
the canonical names, so a MiniMax Code payload is translated when the hook
payload is normalized.
*/
export const MCODE_NATIVE_TOOL_NAMES: Readonly<Record<string, string>> = {
    read: "read_file",
    write: "write_to_file",
    edit: "replace_file_content"
};

/**
The canonical AutoDev tool names, in MiniMax Code's dialect.

MiniMax Code matches a hook against the names of the tools it offers, so a
canonical hook matcher is projected onto these names before it is written
into a MiniMax Code profile. The canonical names are the ones the hook
declarations are written against (`write_to_file`, `read_file`, and the other
separator-tolerant spellings); a canonical tool MiniMax Code does not offer
(`view_image`, `write_stdin`, Antigravity's `call_mcp_tool` dispatcher) is
absent here and therefore not projected.
*/
export const CANONICAL_TO_MCODE_TOOL_NAMES: Readonly<Record<string, string>> = {
    apply_patch: "apply_patch",
    bash: "bash",
    exec_command: "bash",
    execute_command: "bash",
    glob: "glob",
    grep: "grep",
    list: "list",
    multi_replace_file_content: "edit",
    read: "read",
    read_file: "read",
    read_multiple_files: "read",
    read_text_file: "read",
    replace_file_content: "edit",
    run_command: "bash",
    sh: "bash",
    shell: "bash",
    unified_exec: "bash",
    view_file: "read",
    write_to_file: "write",
    zsh: "bash"
};

/**
Flat set of every documented CLI exception.
*/
export const ALL_DOCUMENTED_EXCEPTIONS: ReadonlySet<string> = new Set([
    ...Object.values(CLAUDE_NATIVE_TOOL_EXCEPTIONS),
    ...Object.values(ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS),
    ...Object.values(COPILOT_NATIVE_TOOL_EXCEPTIONS)
]);

// ---------------------------------------------------------------------------
// Audit helper used by the consistency test in tests/shared/tool-names.test.ts.
// ---------------------------------------------------------------------------

export interface ToolNameAuditReport {
    canonical: string[];
    exceptions: { provider: string; tool: string }[];
    unrecognised: string[];
}

export function auditToolNames(names: readonly string[]): ToolNameAuditReport {
    const canonical: string[] = [];
    const exceptions: { provider: string; tool: string }[] = [];
    const unrecognised: string[] = [];
    for (const name of names) {
        if (ALL_DOCUMENTED_EXCEPTIONS.has(name))
            exceptions.push({
                provider: exceptionProvider(name),
                tool: name
            });
        else if (CANONICAL_SINGLE_SEGMENT_NAMES.has(name) || CANONICAL_TOOL_NAME_PATTERN.test(name)) canonical.push(name);
        else unrecognised.push(name);
    }
    return { canonical, exceptions, unrecognised };
}

function exceptionProvider(name: string): string {
    for (const [k, v] of Object.entries(CLAUDE_NATIVE_TOOL_EXCEPTIONS)) if (v === name) return `claude:${k}`;
    for (const [k, v] of Object.entries(ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS)) if (v === name) return `antigravity:${k}`;
    for (const [k, v] of Object.entries(COPILOT_NATIVE_TOOL_EXCEPTIONS)) if (v === name) return `copilot:${k}`;
    return "unknown";
}
