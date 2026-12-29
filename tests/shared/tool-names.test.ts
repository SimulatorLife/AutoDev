import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import {
    ALL_DOCUMENTED_EXCEPTIONS,
    ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS,
    auditToolNames,
    CANONICAL_TOOL_NAME_PATTERN,
    CLAUDE_NATIVE_TOOL_EXCEPTIONS,
    CODEX_APP_REQUEST_USER_INPUT_TOOL,
    COPILOT_NATIVE_TOOL_EXCEPTIONS,
    EXEC_TOOL,
    hasMcpNamespacePrefix,
    isCanonicalToolName,
    isDisabledNativeDelegationTool,
    isDisabledNativeWebTool,
    isMalformedMcpToolName,
    isValidMcpBareToolName,
    isValidMcpServerName,
    MCP_NAMESPACE,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_CODEX_APP,
    MCP_SERVER_CONTEXT7,
    MCP_SERVER_EXA,
    MCP_SERVER_GOOGLE_DEVELOPER_KNOWLEDGE,
    MCP_SERVER_LSP,
    MCP_SERVER_OPENAI_DEVELOPER_DOCS,
    MCP_SERVER_PLAYTEST,
    MCP_SERVER_PLAYWRIGHT,
    mcpServerPermissionKey,
    mcpToolName,
    MULTI_AGENT_CLOSE_TOOL,
    MULTI_AGENT_RESUME_TOOL,
    MULTI_AGENT_SEND_INPUT_TOOL,
    MULTI_AGENT_SPAWN_TOOL,
    MULTI_AGENT_WAIT_TOOL,
    multiAgentToolName,
    parseMcpPermissionKey,
    parseMcpToolName,
    tryMcpServerPermissionKey,
    tryMcpToolName,
    WEB_FETCH_TOOL,
    WEB_SEARCH_TOOL
} from "@simulatorlife/autodev-runtime/shared/tool-names";

test("canonical Codex code-mode tool names are pinned", () => {
    assert.equal(EXEC_TOOL, "exec");
    assert.equal(MULTI_AGENT_SPAWN_TOOL, "multi_agent_v1__spawn_agent");
    assert.equal(MULTI_AGENT_WAIT_TOOL, "multi_agent_v1__wait_agent");
    assert.equal(MULTI_AGENT_CLOSE_TOOL, "multi_agent_v1__close_agent");
    assert.equal(MULTI_AGENT_RESUME_TOOL, "multi_agent_v1__resume_agent");
    assert.equal(MULTI_AGENT_SEND_INPUT_TOOL, "multi_agent_v1__send_input");
    assert.equal(WEB_SEARCH_TOOL, "web_search");
    assert.equal(WEB_FETCH_TOOL, "web_fetch");
    assert.equal(CODEX_APP_REQUEST_USER_INPUT_TOOL, "request_user_input");
});

test("MCP server names are pinned", () => {
    assert.equal(MCP_NAMESPACE, "mcp");
    assert.equal(MCP_SERVER_LSP, "lsp");
    assert.equal(MCP_SERVER_COCOINDEX, "cocoindex-code");
    assert.equal(MCP_SERVER_CODE_GRAPH, "code-graph");
    assert.equal(MCP_SERVER_PLAYWRIGHT, "playwright");
    assert.equal(MCP_SERVER_PLAYTEST, "playtest");
    assert.equal(MCP_SERVER_OPENAI_DEVELOPER_DOCS, "openaiDeveloperDocs");
    assert.equal(MCP_SERVER_CONTEXT7, "context7");
    assert.equal(MCP_SERVER_GOOGLE_DEVELOPER_KNOWLEDGE, "googleDeveloperKnowledge");
    assert.equal(MCP_SERVER_EXA, "exa");
    assert.equal(MCP_SERVER_CODEX_APP, "codex_app");
});

test("isDisabledNativeWebTool catches provider-native web search and fetch tools", () => {
    for (const name of ["web_search", "web_fetch", "WebSearch", "WebFetch", "search_web", "read_url_content", "fetch_url", "google_web_search"]) {
        assert.equal(isDisabledNativeWebTool(name), true, name);
    }
    for (const allowed of ["mcp__exa__web_search_exa", "mcp__exa__web_fetch_exa", "mcp__context7__query-docs", "exec"]) {
        assert.equal(isDisabledNativeWebTool(allowed), false, allowed);
    }
});

test("native-tool checks normalize case and separators while preserving MCP namespaces", () => {
    assert.equal(isDisabledNativeWebTool("  WEB- Search\t"), true);
    assert.equal(isDisabledNativeDelegationTool("  SPAWN- Agent\t"), true);
    assert.equal(isDisabledNativeDelegationTool(" MULTI_AGENT_V1__SPAWN- Agent "), true);
    assert.equal(isDisabledNativeWebTool(" mcp__exa__WEB- Search "), false);
    assert.equal(isDisabledNativeDelegationTool(" mcp__xacpx__SPAWN- Agent "), false);
});

test("multiAgentToolName and mcpToolName produce the documented form", () => {
    assert.equal(multiAgentToolName("spawn_agent"), "multi_agent_v1__spawn_agent");
    assert.equal(mcpToolName("lsp", "lsp_goto_definition"), "mcp__lsp__lsp_goto_definition");
});

test("every canonical name passes the membership check", () => {
    for (const name of [
        EXEC_TOOL,
        MULTI_AGENT_SPAWN_TOOL,
        MULTI_AGENT_WAIT_TOOL,
        MULTI_AGENT_CLOSE_TOOL,
        MULTI_AGENT_RESUME_TOOL,
        MULTI_AGENT_SEND_INPUT_TOOL,
        WEB_SEARCH_TOOL,
        WEB_FETCH_TOOL,
        CODEX_APP_REQUEST_USER_INPUT_TOOL,
        "mcp__lsp__lsp_goto_definition",
        "mcp__cocoindex-code__search",
        "mcp__playwright__browser_navigate",
        "mcp__openaiDeveloperDocs__search_docs",
        "mcp__context7__resolve_library",
        "mcp__googleDeveloperKnowledge__search_documents"
    ]) {
        assert.ok(isCanonicalToolName(name), `${name} should be a canonical tool name`);
    }
});

test("the regex matches every multi-segment canonical name", () => {
    for (const name of [
        MULTI_AGENT_SPAWN_TOOL,
        MULTI_AGENT_WAIT_TOOL,
        MULTI_AGENT_CLOSE_TOOL,
        MULTI_AGENT_RESUME_TOOL,
        MULTI_AGENT_SEND_INPUT_TOOL,
        "mcp__lsp__lsp_goto_definition",
        "mcp__cocoindex-code__search",
        "mcp__playwright__browser_navigate",
        "mcp__openaiDeveloperDocs__search_docs",
        "mcp__context7__resolve_library",
        "mcp__googleDeveloperKnowledge__search_documents"
    ]) {
        assert.match(name, CANONICAL_TOOL_NAME_PATTERN);
    }
});

test("the regex rejects PascalCase, lowercase, and mixed case", () => {
    for (const bad of [
        "WebSearch",
        "WebFetch",
        "Agent",
        "Bash",
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "MultiAgent",
        "spawnAgent",
        "MULTI_AGENT_SPAWN_AGENT",
        "multi_agent_v1",
        "mcp__LSP__lsp_goto_definition",
        "Mcp__lsp__lsp_goto_definition",
        "mcp__lsp__LspGotoDefinition"
    ]) {
        assert.ok(!isCanonicalToolName(bad), `${bad} must not match the canonical pattern`);
    }
});

test("every CLI exception is documented and lives in the right family", () => {
    for (const v of Object.values(CLAUDE_NATIVE_TOOL_EXCEPTIONS)) {
        assert.ok(!isCanonicalToolName(v), `${v} should NOT match canonical`);
        assert.ok(ALL_DOCUMENTED_EXCEPTIONS.has(v), `${v} must be documented`);
    }
    for (const v of Object.values(ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS)) {
        assert.ok(!isCanonicalToolName(v), `${v} should NOT match canonical`);
        assert.ok(ALL_DOCUMENTED_EXCEPTIONS.has(v), `${v} must be documented`);
    }
    for (const v of Object.values(COPILOT_NATIVE_TOOL_EXCEPTIONS)) {
        assert.ok(!isCanonicalToolName(v), `${v} should NOT match canonical`);
        assert.ok(ALL_DOCUMENTED_EXCEPTIONS.has(v), `${v} must be documented`);
    }
});

test("Antigravity's lazy MCP dispatcher is a documented native exception", () => {
    assert.equal(ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS.callMcpTool, "call_mcp_tool");
    assert.deepEqual(auditToolNames([ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS.callMcpTool]), {
        canonical: [],
        exceptions: [{ provider: "antigravity:callMcpTool", tool: "call_mcp_tool" }],
        unrecognised: []
    });
});

test("the audit classifier routes names to the right bucket", () => {
    const audit = auditToolNames([
        EXEC_TOOL,
        MULTI_AGENT_SPAWN_TOOL,
        WEB_SEARCH_TOOL,
        CLAUDE_NATIVE_TOOL_EXCEPTIONS.webSearch,
        ANTIGRAVITY_NATIVE_TOOL_EXCEPTIONS.searchWeb,
        COPILOT_NATIVE_TOOL_EXCEPTIONS.bash,
        "NotAToolName"
    ]);
    assert.deepEqual(audit.canonical.sort(compareStrings), [EXEC_TOOL, MULTI_AGENT_SPAWN_TOOL, WEB_SEARCH_TOOL].sort(compareStrings));
    assert.equal(audit.exceptions.length, 3);
    assert.ok(audit.exceptions.some((error) => error.tool === "WebSearch" && error.provider.startsWith("claude")));
    assert.ok(audit.exceptions.some((error) => error.tool === "search_web" && error.provider.startsWith("antigravity")));
    assert.ok(
        audit.exceptions.some((error) => error.tool === "bash" && (error.provider.startsWith("copilot") || error.provider.startsWith("antigravity")))
    );
    assert.deepEqual(audit.unrecognised, ["NotAToolName"]);
});

// Guard rail: runtime source must not hard-code a multi_agent_v1__* literal outside
// the canonical constants module. If someone re-introduces one, this test
// names the offender so the next reader can fix it at the source.
const SOURCE_ROOTS = [
    fileURLToPath(new URL("../../console/src/", import.meta.url)),
    fileURLToPath(new URL("../../core/src/", import.meta.url)),
    fileURLToPath(new URL("../../data/src/", import.meta.url)),
    fileURLToPath(new URL("../../runtime/src/", import.meta.url))
];
const CANONICAL_TOOL_NAMES = fileURLToPath(new URL("../../runtime/src/shared/tool-names.ts", import.meta.url));

function listTypeScriptFiles(directory: string): string[] {
    const out: string[] = [];
    const stack = [directory];
    while (stack.length > 0) {
        const current = stack.pop()!;
        const entries = readdirSync(current, { withFileTypes: true });
        for (const entry of entries) {
            const full = join(current, entry.name);
            if (entry.isDirectory()) stack.push(full);
            else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) out.push(full);
        }
    }
    return out;
}

test("source folders never hard-code a multi_agent_v1__* tool name outside Runtime", () => {
    const forbidden = [
        "multi_agent_v1__spawn_agent",
        "multi_agent_v1__wait_agent",
        "multi_agent_v1__close_agent",
        "multi_agent_v1__resume_agent",
        "multi_agent_v1__send_input"
    ];
    const offenders: { file: string; line: number; literal: string }[] = [];
    for (const file of SOURCE_ROOTS.flatMap(listTypeScriptFiles)) {
        if (file === CANONICAL_TOOL_NAMES) continue;
        const text = readFileSync(file, "utf8");
        for (const literal of forbidden) {
            const re = new RegExp(`["']${literal}["']`, "g");
            let match: RegExpExecArray | null;
            while ((match = re.exec(text)) !== null) {
                const upto = text.slice(0, match.index);
                const line = upto.split("\n").length;
                offenders.push({ file, line, literal });
            }
        }
    }
    assert.deepEqual(
        offenders,
        [],
        `hard-coded multi_agent_v1__* literals must come from @simulatorlife/autodev-runtime/shared/tool-names; offenders:\n${offenders
            .map((o) => `  ${o.file}:${o.line}  ${o.literal}`)
            .join("\n")}`
    );
});

test("canonical MCP tool and permission-key grammar round-trips valid names and rejects malformed/ambiguous ones", () => {
    const validPairs: readonly (readonly [string, string])[] = [
        ["cocoindex-code", "search"],
        ["code-graph", "find_symbols"],
        ["my_server", "query-docs"],
        ["Server-1", "search.v2"],
        ["filesystem", "Get_File.v1-beta"]
    ];
    for (const [server, tool] of validPairs) {
        assert.equal(isValidMcpServerName(server), true, server);
        assert.equal(isValidMcpBareToolName(tool), true, tool);
        const qualified = mcpToolName(server, tool);
        assert.equal(qualified, `mcp__${server}__${tool}`);
        assert.equal(tryMcpToolName(server, tool), qualified);
        assert.deepEqual(parseMcpToolName(qualified), { server, tool, qualifiedName: qualified });
        assert.deepEqual(parseMcpPermissionKey(qualified), { kind: "tool", server, tool, key: qualified });
        assert.equal(hasMcpNamespacePrefix(qualified), true);
        assert.equal(isMalformedMcpToolName(qualified), false);

        const serverKey = mcpServerPermissionKey(server);
        assert.equal(serverKey, `mcp__${server}`);
        assert.equal(tryMcpServerPermissionKey(server), serverKey);
        assert.deepEqual(parseMcpPermissionKey(serverKey), { kind: "server", server, key: serverKey });
    }

    const invalidServers = ["", " ", "bad__server", "_leading", "trailing_", "-leading", "has space", "a.b", "a/b"];
    for (const server of invalidServers) {
        assert.equal(isValidMcpServerName(server), false, server);
        assert.equal(tryMcpToolName(server, "search"), null, server);
        assert.equal(tryMcpServerPermissionKey(server), null, server);
        assert.throws(() => mcpToolName(server, "search"), RangeError);
        assert.throws(() => mcpServerPermissionKey(server), RangeError);
    }

    const invalidTools = ["", " ", "bad__tool", "_leading", "trailing_", ".leading", "-leading", "has space", "a/b"];
    for (const tool of invalidTools) {
        assert.equal(isValidMcpBareToolName(tool), false, tool);
        assert.equal(tryMcpToolName("code-graph", tool), null, tool);
        assert.throws(() => mcpToolName("code-graph", tool), RangeError);
    }

    const malformedMcpNames = [
        "mcp__",
        "mcp__code-graph",
        "mcp__code-graph__",
        "mcp__code-graph__bad__tool",
        "mcp__bad__server__tool",
        "mcp__code_graph___bad",
        "mcp__code-graph__bad tool",
        "MCP__code-graph__find_symbols",
        "mcp__-bad__search"
    ];
    for (const candidate of malformedMcpNames) {
        assert.equal(parseMcpToolName(candidate), null, candidate);
        assert.equal(hasMcpNamespacePrefix(candidate), true, candidate);
        assert.equal(isMalformedMcpToolName(candidate), true, candidate);
    }

    for (const invalidKey of ["read_file", "mcp__", "mcp__bad__server__tool", "mcp__server_", "mcp__code-graph__bad tool", "MCP__code-graph"]) {
        assert.equal(parseMcpPermissionKey(invalidKey), null, invalidKey);
    }

    for (const nonMcp of ["read_file", "exec", "filesystem__read_text_file", ""]) {
        assert.equal(hasMcpNamespacePrefix(nonMcp), false, nonMcp);
        assert.equal(isMalformedMcpToolName(nonMcp), false, nonMcp);
    }
});
