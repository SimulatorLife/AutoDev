import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createChatgptConversationAliasStore } from "../src/mcp/chatgpt-conversation-aliases.ts";
import { executeAutoDevelopmentSearch, renderAutoDevelopmentSearch } from "../src/operations/search.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function withEmptyCodexHome<T>(run: (environment: NodeJS.ProcessEnv) => T): T {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-search-"));
    try {
        return run({ CODEX_HOME: path.join(home, ".codex"), HOME: home });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

function search(query: string, environment: NodeJS.ProcessEnv, repositoryRoot = REPOSITORY_ROOT) {
    return executeAutoDevelopmentSearch({ query, limit: 25, repositoryRoot, environment });
}

test("a role name is inferred from the words alone and its exact match is offered first", () => {
    withEmptyCodexHome((environment) => {
        const response = search("orchestrator", environment);
        assert.equal(response.schema, "autodev-control-search-v1");
        assert.deepEqual(response.results[0], {
            kind: "role",
            id: "orchestrator",
            title: "orchestrator",
            detail: "Agent role",
            consolePath: "/agents/orchestrator",
            matchType: "exact"
        });
    });
});

test("an unmatched task or session id still opens its own Usage page, never a catalog text match", () => {
    withEmptyCodexHome((environment) => {
        const task = search("task-fc1d24ba-803", environment);
        assert.deepEqual(
            task.results.map(({ kind, consolePath, matchType }) => ({ kind, consolePath, matchType })),
            [{ kind: "task", consolePath: "/usage?taskId=task-fc1d24ba-803", matchType: "exact" }]
        );

        for (const sessionId of [
            "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511",
            "child-explorer-4ce742ca",
            "local:orchestrator:01a0ba14-d54c-78f2-9367-3f80e9a8f75f"
        ]) {
            const session = search(sessionId, environment);
            assert.deepEqual(
                session.results.map(({ kind, id, consolePath }) => ({ kind, id, consolePath })),
                [{ kind: "session", id: sessionId, consolePath: `/usage?${new URLSearchParams({ sessionId }).toString()}` }],
                sessionId
            );
        }
    });
});

test("a bare UUID is one goal-or-session destination, not two competing options", () => {
    withEmptyCodexHome((environment) => {
        const uuid = "03a18eb6-7f30-451d-9495-124c7495185c";
        const response = search(uuid, environment);
        assert.equal(response.results.length, 1);
        assert.equal(response.results[0]?.consolePath, `/usage?sessionId=${uuid}&lookup=1`);
    });
});

test("ChatGPT conversation links resolve to the canonical link, and foreign links resolve to nothing", () => {
    withEmptyCodexHome((environment) => {
        const uuid = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
        const canonical = search(`https://chatgpt.com/c/${uuid}`, environment);
        assert.equal(canonical.results.length, 1);
        assert.equal(canonical.results[0]?.title, `https://chatgpt.com/c/${uuid}`);
        assert.equal(canonical.results[0]?.consolePath, `/usage?${new URLSearchParams({ sessionId: `https://chatgpt.com/c/${uuid}` }).toString()}`);

        assert.deepEqual(search(`https://chat.openai.com/c/${uuid}`, environment).results, []);
    });
});

test("explicit ChatGPT search exposes a live pending verification without selecting a session", () => {
    withEmptyCodexHome((environment) => {
        const uuid = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
        assert.ok(environment.CODEX_HOME);
        createChatgptConversationAliasStore(mcpGatewayDirectory(environment.CODEX_HOME)).beginVerification(uuid);
        const url = `https://chatgpt.com/c/${uuid}`;
        const result = search(url, environment).results[0];
        assert.equal(result?.detail, "ChatGPT conversation · verification pending");
        assert.equal(result?.consolePath, `/usage?${new URLSearchParams({ sessionId: url })}`);
        assert.equal(
            search(uuid, environment).results[0]?.consolePath,
            `/usage?sessionId=${uuid}&lookup=1`,
            "bare UUID retains the shared goal/session lookup"
        );
    });
});

test("unreadable sources are reported, and the CLI rendering names them even when nothing matched", () => {
    withEmptyCodexHome((environment) => {
        const emptyRepository = mkdtempSync(path.join(tmpdir(), "autodev-search-repo-"));
        try {
            const response = search("zzzz-nothing", environment, emptyRepository);
            assert.deepEqual(response.results, []);
            assert.equal(response.unavailableSources.length > 0, true);
            const rendered = renderAutoDevelopmentSearch(response);
            assert.match(rendered, /^No AutoDev resource matched "zzzz-nothing"\./u);
            assert.match(rendered, /\nUnavailable sources: /u);
        } finally {
            rmSync(emptyRepository, { recursive: true, force: true });
        }
    });
});

test("tool search formats valid server-bound tools canonically and skips invalid server-bound identities without promoting bare names", () => {
    withEmptyCodexHome((environment) => {
        const repository = mkdtempSync(path.join(tmpdir(), "autodev-search-tools-"));
        try {
            mkdirSync(path.join(repository, ".rulesync"), { recursive: true });
            writeFileSync(
                path.join(repository, ".rulesync", "mcp.jsonc"),
                JSON.stringify({
                    mcpServers: {
                        "code-graph": {
                            command: "node",
                            args: ["server.js"]
                        }
                    },
                    codexcli: {
                        mcpServers: {
                            "code-graph": {
                                command: "node",
                                args: ["server.js"],
                                enabled_tools: ["query-docs", "bad__tool", "bad tool"]
                            }
                        }
                    }
                })
            );

            const valid = search("query-docs", environment, repository);
            assert.ok(
                valid.results.some((entry) => entry.kind === "tool" && entry.id === "mcp__code-graph__query-docs"),
                `expected canonical mcp__code-graph__query-docs in ${JSON.stringify(valid.results)}`
            );

            const badTool = search("bad__tool", environment, repository);
            assert.equal(
                badTool.results.some((entry) => entry.kind === "tool"),
                false
            );

            const badSpaceTool = search("bad tool", environment, repository);
            assert.equal(
                badSpaceTool.results.some((entry) => entry.kind === "tool"),
                false
            );
        } finally {
            rmSync(repository, { recursive: true, force: true });
        }
    });
});
