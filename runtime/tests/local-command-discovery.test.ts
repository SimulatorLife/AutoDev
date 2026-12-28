import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

test(
    "[host] a local Commands listing is the admitted workspace's own, not the gateway catalogue workspace's",
    { skip: process.platform !== "darwin", timeout: 120_000 },
    async () => {
        const temporaryDirectory = path.join(tmpdir(), "autodev-local-command-discovery-");
        const root = realpathSync(mkdtempSync(temporaryDirectory));
        const codexHome = path.join(root, ".codex");
        mkdirSync(codexHome, { mode: 0o700 });
        const workspace = path.join(root, "consumer");
        mkdirSync(workspace);
        writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
        writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "consumer", private: true, scripts: { test: "true" } }));
        execFileSync("/usr/bin/git", ["init", "--quiet"], { cwd: workspace });
        // The unscoped list uses a host-authorized catalogue profile. Project
        // markers describe a checkout, but do not grant its command profile.
        const catalogueWorkspace = path.join(root, "autodev-shaped");
        mkdirSync(path.join(catalogueWorkspace, "scripts"), { recursive: true });
        mkdirSync(path.join(catalogueWorkspace, "console"));
        writeFileSync(path.join(catalogueWorkspace, "scripts", "run-scoped-check.ts"), "");
        writeFileSync(path.join(catalogueWorkspace, "knip.jsonc"), "{}");
        writeFileSync(path.join(catalogueWorkspace, "console", "package.json"), "{}");
        writeFileSync(path.join(catalogueWorkspace, "package.json"), JSON.stringify({ name: "autodev-shaped", private: true }));
        execFileSync("/usr/bin/git", ["init", "--quiet"], { cwd: catalogueWorkspace });
        const catalogueConfig = path.join(root, "config", "workspaces.json");
        mkdirSync(path.dirname(catalogueConfig));
        writeFileSync(
            catalogueConfig,
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    {
                        id: "local/autodev-shaped",
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: null,
                        kind: "local",
                        localPath: catalogueWorkspace,
                        commandProfile: "autodev"
                    }
                ]
            })
        );
        ensureLocalAdmission(codexHome);
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home: homedir(),
            codexHome,
            catalogueWorkspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });
        const pool = await startChatgptBackendPool(
            { version: 1, servers: { [ROUTE]: { kind: "admitted", role: "orchestrator", server: "commands", tools: ["test", "knip"] } } },
            {
                gatewayEnv: {
                    HOME: homedir(),
                    CODEX_HOME: codexHome,
                    PATH: process.env.PATH ?? "/usr/bin:/bin",
                    AUTODEV_WORKSPACES_FILE: catalogueConfig,
                    ...(process.env.PNPM_HOME && { PNPM_HOME: process.env.PNPM_HOME })
                },
                commandsScheduler: new CommandScheduler(),
                admission
            }
        );
        const client = new Client({ name: "local-command-discovery", version: "1" });
        try {
            await client.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${ROUTE}`), {
                    requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
                })
            );
            const secret = readLocalAdmission(codexHome)!.secret;
            const grant = issueSessionGrant(secret, { workspace, role: "orchestrator", session: newGrantSession() });
            const listing = async (meta?: Record<string, unknown>) =>
                new Map((await client.listTools(meta ? { _meta: meta } : undefined)).tools.map((tool) => [tool.name, tool]));

            const admitted = await listing({ [SESSION_GRANT_META_KEY]: grant });
            assert.equal(admitted.has("knip"), false, "the consumer's profile has no knip");
            const consumerTest = admitted.get("test");
            assert.ok(consumerTest, "the pnpm-node profile's test command is not listed; is pnpm installed in $PNPM_HOME?");
            assert.equal("workspaces" in (consumerTest.inputSchema.properties ?? {}), false, JSON.stringify(consumerTest.inputSchema));

            // Before any workspace is bound, discovery is the catalogue's.
            const unscoped = await listing();
            assert.ok(unscoped.has("knip"));

            // A refused grant is refused, never answered with the catalogue.
            const forged = issueSessionGrant("not-the-admission-secret", { workspace, role: "orchestrator", session: newGrantSession() });
            await assert.rejects(listing({ [SESSION_GRANT_META_KEY]: forged }), /session grant/u);
        } finally {
            await client.close();
            await pool.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);
