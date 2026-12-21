import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const ROUTE = "local.orchestrator.commands";

interface CommandReply {
    readonly isError?: boolean;
    readonly content?: unknown;
    readonly structuredContent?: { readonly status?: string; readonly executionId?: string };
    readonly _meta?: Record<string, { readonly status?: string; readonly taskId?: string; readonly idempotencyKey?: string } | undefined>;
}

/**
A pnpm workspace whose `test` script records each run and, while `.task-gate`
exists, outlasts the pool's local response budget.
*/
function commandWorkspace(root: string): string {
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(
        path.join(workspace, "package.json"),
        JSON.stringify({ name: "local-deadline-fixture", private: true, scripts: { test: "node fixture.mjs" } })
    );
    writeFileSync(
        path.join(workspace, "fixture.mjs"),
        [
            'import { appendFileSync, existsSync } from "node:fs";',
            'import { setTimeout as delay } from "node:timers/promises";',
            String.raw`appendFileSync("runs.log", "run\n");`,
            'await delay(existsSync(".task-gate") ? 25_000 : 300);',
            'console.log("approved-command-completed");',
            ""
        ].join("\n")
    );
    execFileSync("/usr/bin/git", ["init", "--quiet"], { cwd: workspace });
    return workspace;
}

test(
    "[host] a local call to a command outlasting the client's deadline answers with a keyed receipt that collects the one run",
    { skip: process.platform !== "darwin", timeout: 120_000 },
    async () => {
        const temporaryDirectory = path.join(tmpdir(), "autodev-local-command-deadline-");
        const root = realpathSync(mkdtempSync(temporaryDirectory));
        const codexHome = path.join(root, ".codex");
        mkdirSync(codexHome, { mode: 0o700 });
        const workspace = commandWorkspace(root);
        ensureLocalAdmission(codexHome);
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home: homedir(),
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });
        const pool = await startChatgptBackendPool(
            { version: 1, servers: { [ROUTE]: { kind: "admitted", role: "orchestrator", server: "commands", tools: ["test"] } } },
            {
                gatewayEnv: {
                    HOME: homedir(),
                    CODEX_HOME: codexHome,
                    PATH: process.env.PATH ?? "/usr/bin:/bin",
                    ...(process.env.PNPM_HOME && { PNPM_HOME: process.env.PNPM_HOME })
                },
                commandsScheduler: new CommandScheduler(),
                admission,
                // Stands in for Codex Desktop's 300-second tool deadline.
                localResponseBudgetMs: 10_000
            }
        );
        const client = new Client({ name: "local-command-deadline", version: "1" });
        try {
            await client.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${ROUTE}`), {
                    requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
                })
            );
            const grant = issueSessionGrant(readLocalAdmission(codexHome)!.secret, { workspace, role: "orchestrator", session: newGrantSession() });
            const call = async (arguments_: Record<string, unknown> = {}) =>
                (await client.callTool({ name: "test", arguments: arguments_, _meta: { [SESSION_GRANT_META_KEY]: grant } }, undefined, {
                    timeout: 30_000
                })) as CommandReply;
            const runs = () => readFileSync(path.join(workspace, "runs.log"), "utf8").split("\n").filter(Boolean).length;

            const listed = (await client.listTools({ _meta: { [SESSION_GRANT_META_KEY]: grant } })).tools.find((tool) => tool.name === "test");
            assert.ok(listed, "the pnpm-node profile's test command is not listed; is pnpm installed in $PNPM_HOME?");
            assert.ok(listed.inputSchema.properties && "idempotencyKey" in listed.inputSchema.properties);

            // A run that settles within the budget answers inline, with no key.
            const quick = await call();
            assert.notEqual(quick.isError, true, JSON.stringify(quick));
            assert.match(JSON.stringify(quick), /approved-command-completed/u);
            assert.equal(runs(), 1);

            // A run that outlasts the budget answers with a running receipt that
            // names the key collecting it; the run continues without the call.
            writeFileSync(path.join(workspace, ".task-gate"), "");
            const receipt = await call();
            assert.equal(receipt.isError ?? false, false, JSON.stringify(receipt));
            assert.equal(receipt.structuredContent?.status, "running", JSON.stringify(receipt));
            const hosted = receipt._meta?.["autodev/hosted-command"];
            const key = hosted?.idempotencyKey;
            assert.ok(key?.startsWith("local-"), JSON.stringify(receipt));
            assert.ok(JSON.stringify(receipt.content).includes(String.raw`idempotencyKey \"${key}\"`), JSON.stringify(receipt.content));
            let collected = await call({ idempotencyKey: key });
            while (collected.structuredContent?.status === "running") collected = await call({ idempotencyKey: key });
            assert.notEqual(collected.isError, true, JSON.stringify(collected));
            assert.match(JSON.stringify(collected), /approved-command-completed/u);
            assert.equal(collected.structuredContent?.executionId, hosted?.taskId, "the key collects the run its receipt named");
            // Collecting again returns the same result and never starts another run.
            assert.deepEqual((await call({ idempotencyKey: key })).structuredContent, collected.structuredContent);
            assert.equal(runs(), 2);

            await assert.rejects(call({ idempotencyKey: "not a key" }), /not a key a running result named; no command was started/u);
            assert.equal(runs(), 2);
        } finally {
            await client.close();
            await pool.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);
