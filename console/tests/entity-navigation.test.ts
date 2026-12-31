import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentsView } from "../src/features/agents/AgentsView.ts";
import { HooksView } from "../src/features/hooks/HooksView.ts";
import { McpsView } from "../src/features/mcps/McpsView.ts";
import { PermissionsView } from "../src/features/permissions/PermissionsView.ts";
import {
    agentDetailHref,
    AGENTS_PATH,
    hookEventPath,
    HOOKS_PATH,
    isAgentsReturnPath,
    mcpDetailHref,
    mcpToolPath,
    modelPath,
    PERMISSIONS_PATH,
    providerPath,
    qualifiedMcpToolName,
    skillDetailHref,
    workspacePath
} from "../src/lib/routes.ts";

/**
Everything the Console can name has an address, and every name the Console
prints about it opens that address.

The Console holds more named things than it has pages: a provider, a model,
an agent role, an MCP server, a tool, a skill, a workspace, a hook event, a
session. Each of the first eight has a detail page, so each of them is one
link away from any view that names it. The session has none -- it is scoped
through the Usage page's own query -- so it opens that page instead.

Two rules make this hold as the Console grows.

The first is one owner for the addresses. Every detail address is built by
the shared route contract, so a view that spells `/mcps/<name>` by hand is a
second answer to "where does this live", and the two answers drift. That is
what the source scan below checks.

The second is the whole of the target state's navigation rule: link a named
resource wherever it appears in another view *when the source identifies one
exact resource*, and leave an ambiguous identity as text rather than
guessing a target. A model without a provider has no exact page -- the page
is `/providers/<provider>/models/<model>` -- so it stays text. A role whose
id is not a role name is not a page either.
*/
const CONSOLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROUTE_OWNER = "src/lib/routes.ts";

/**
The detail resources that have a page of their own.
*/
const DETAIL_SEGMENTS = ["agents", "mcps", "skills", "tools", "providers", "workspaces", "hooks"] as const;

function sourceFiles(directory: string, found: string[] = []): string[] {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        const full = join(directory, entry.name);
        if (entry.isDirectory()) sourceFiles(full, found);
        else if (/\.tsx?$/u.test(entry.name)) found.push(full);
    }
    return found;
}

test("every named resource has one canonical address", () => {
    assert.equal(AGENTS_PATH, "/agents");
    assert.equal(HOOKS_PATH, "/hooks");
    assert.equal(PERMISSIONS_PATH, "/permissions");

    assert.equal(agentDetailHref("orchestrator"), "/agents/orchestrator");
    assert.equal(mcpDetailHref("filesystem server"), "/mcps/filesystem%20server");
    assert.equal(skillDetailHref("code review"), "/skills/code%20review");
    assert.equal(hookEventPath("PreToolUse"), "/hooks/PreToolUse");
    assert.equal(providerPath("acme"), "/providers/acme");
    assert.equal(modelPath("acme", "model/variant"), "/providers/acme/models/model%2Fvariant");
    assert.equal(workspacePath("Acme/Fixture"), "/workspaces/Acme/Fixture");
    assert.equal(qualifiedMcpToolName("filesystem server", "read_file"), "mcp__filesystem server__read_file");
    assert.equal(mcpToolPath("filesystem server", "read_file"), "/tools/mcp__filesystem%20server__read_file");
});

test("only an Agents page may be a toggle's return destination", () => {
    assert.ok(isAgentsReturnPath("/agents"));
    assert.ok(isAgentsReturnPath(agentDetailHref("orchestrator")));
    assert.ok(!isAgentsReturnPath("/providers"));
    assert.ok(!isAgentsReturnPath("https://example.test/agents"));
    assert.ok(!isAgentsReturnPath(null));
});

/**
The source without its comments.

A path written in a comment is prose about the Console's shape -- "`/tools`
has twenty-two focusable elements" -- and it is not an address anything
opens. Stripping the comments leaves the code, which is where an address is
actually built.
*/
function withoutComments(source: string): string {
    return source.replaceAll(/\/\*[\s\S]*?\*\//gu, " ").replaceAll(/(^|[^:])\/\/[^\n]*/gu, "$1");
}

test("no view spells a detail address by hand", () => {
    // A hand-written address is the same resource with a second answer. The
    // route contract owns the shape of every one of them, so a view that
    // writes the path itself is a place where the two can drift apart.
    const offenders: string[] = [];
    const consoleSources = [...sourceFiles(join(CONSOLE_ROOT, "src")), ...sourceFiles(join(CONSOLE_ROOT, "app"))];
    for (const file of consoleSources) {
        const relativePath = relative(CONSOLE_ROOT, file);
        if (relativePath === ROUTE_OWNER) continue;
        const source = withoutComments(readFileSync(file, "utf8"));
        for (const segment of DETAIL_SEGMENTS) {
            // A string literal that opens with the resource's own path. The
            // Console's mutation endpoints (`/api/...`) and the RuleSync
            // source paths it quotes in prose do not match: neither opens
            // with the segment.
            const pattern = new RegExp(`["'\`](/${segment}/)`, "u");
            if (pattern.test(source)) {
                offenders.push(`${relativePath}: writes /${segment}/ by hand`);
            }
        }
    }
    assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("the permission matrix opens the role, server, skill and tool it names", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            policy: { approvalPolicy: "on-request", approvalsReviewer: "operator", webSearch: false },
            policyStatus: "valid",
            policyReason: null,
            revision: "b".repeat(64),
            sourceText: "{}",
            applied: null,
            appliedSource: ".rulesync/permissions.jsonc",
            executionContractObserved: true,
            roleMatrices: [
                {
                    role: "orchestrator",
                    readOnly: false,
                    allowedMcpServers: ["filesystem server"],
                    allowedSkills: ["code review"],
                    allowedMcpTools: { "filesystem server": ["read_file"] }
                }
            ]
        })
    );

    // The role opens the agent that holds the grants...
    assert.ok(markup.includes('href="/agents/orchestrator"'), "the role opens its agent page");
    // ...the server opens the server's page...
    assert.ok(markup.includes('href="/mcps/filesystem%20server"'), "the MCP server opens its page");
    // ...the skill opens the skill's page...
    assert.ok(markup.includes('href="/skills/code%20review"'), "the skill opens its page");
    // ...and the granted tool opens the catalogue entry that serves it.
    assert.ok(markup.includes('href="/tools/mcp__filesystem%20server__read_file"'), "the granted tool opens its page");
});

test("a wildcard grant names no tool and stays text", () => {
    // `*` is the contract's way of saying "every tool on this server". It is
    // not a tool, so there is no page to open and the name stays text rather
    // than pointing at a page that does not exist.
    const markup = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            policy: { approvalPolicy: "on-request", approvalsReviewer: "operator", webSearch: false },
            policyStatus: "valid",
            policyReason: null,
            revision: "b".repeat(64),
            sourceText: "{}",
            applied: null,
            appliedSource: ".rulesync/permissions.jsonc",
            executionContractObserved: true,
            roleMatrices: [
                {
                    role: "orchestrator",
                    readOnly: false,
                    allowedMcpServers: ["filesystem server"],
                    allowedSkills: [],
                    allowedMcpTools: { "filesystem server": ["*"] }
                }
            ]
        })
    );

    assert.ok(markup.includes(">All tools<"), "the wildcard grant is shown as what it means");
    assert.ok(!markup.includes('href="/tools/mcp__filesystem%20server__*"'), "the wildcard grant opens no page");
});

test("an MCP server and the roles it is configured for open their own pages", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [
                {
                    name: "filesystem server",
                    enabled: true,
                    transport: "stdio",
                    targetOverrides: [],
                    declared: true,
                    roles: ["orchestrator"]
                }
            ],
            runtime: null,
            sourceValidity: true,
            validationIssues: []
        })
    );

    assert.ok(markup.includes('href="/mcps/filesystem%20server"'), "the server opens its own page");
    assert.ok(markup.includes('href="/agents/orchestrator"'), "a configured role opens the agent's page");
});

test("an agent's skills and servers open their own pages", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            executionContractObserved: true,
            agents: [
                {
                    id: "orchestrator",
                    role: "orchestrator",
                    kind: "orchestrator",
                    readOnly: false,
                    configured: true,
                    valid: true,
                    status: "ready",
                    convergence: "converged",
                    enablement: { kind: "unavailable", enabled: null, mutable: false, reason: "Not observed" },
                    primaryModel: "autodev/orchestrator",
                    models: ["autodev/orchestrator"],
                    providers: ["claude"],
                    tools: [
                        { name: "code review", type: "skill" },
                        { name: "filesystem server", type: "mcp", server: "filesystem server" }
                    ],
                    toolNames: ["code review", "filesystem server"]
                }
            ]
        })
    );

    assert.ok(markup.includes('href="/skills/code%20review"'), "the skill opens its own page");
    assert.ok(markup.includes('href="/mcps/filesystem%20server"'), "the MCP server opens its own page");
    // The row shows the role and the link opens that role's page, so the
    // address carries the identity the page resolves rather than a record id
    // that only happens to spell the same string today.
    assert.ok(markup.includes('href="/agents/orchestrator"'), "the role opens the agent's own page");
});

test("a hook event opens the page that holds it", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [{ event: "preToolUse", origin: "shared", actions: [] }],
            sourceValidity: true,
            validationIssues: [],
            revision: "b".repeat(64),
            sourceText: "{}",
            // The applied projection is a separate read; null says it could
            // not be read, which is different from a projection that holds
            // no hooks.
            applied: null
        })
    );

    assert.ok(markup.includes('href="/hooks/preToolUse"'), "the event opens its own page");
});
