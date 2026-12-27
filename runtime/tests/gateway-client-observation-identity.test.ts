import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { identifyProject, physicalProjectDirectoryIdentity, readObservedProjectCatalog } from "@simulatorlife/autodev-data/workspaces";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { localAdmissionPaths, readLocalAdmission } from "../src/shared/local-admission.ts";

function git(home: string, checkout: string, ...arguments_: string[]): void {
    execFileSync("git", ["-C", checkout, ...arguments_], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "no-global-git-config"), GIT_TERMINAL_PROMPT: "0" }
    });
}

function initializeCheckout(home: string, checkout: string): void {
    git(home, checkout, "init", "--quiet", "--initial-branch=main");
    git(home, checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
}

for (const scenario of [
    "git-metadata-replaced",
    "ambiguous-roots-collapse",
    "same-project-linked-roots",
    "admission-secret-rotated",
    "foreign-config-root"
] as const) {
    test(`local observation freezes the original canonical project identity: ${scenario}`, { timeout: 15_000 }, async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-identity-"));
        const home = realpathSync(root.path);
        const codexHome = path.join(home, ".codex");
        const runtimeHome = path.join(home, ".autodev");
        const first = path.join(home, "first");
        const second = path.join(home, "second");
        mkdirSync(first);
        mkdirSync(second);
        mkdirSync(path.join(runtimeHome, "config"), { recursive: true, mode: 0o700 });
        initializeCheckout(home, first);
        if (scenario === "same-project-linked-roots") git(home, first, "worktree", "add", "--quiet", "--detach", second);
        else initializeCheckout(home, second);

        const initialFirst = identifyProject(first);
        const initialSecond = identifyProject(second);
        const firstDirectory = physicalProjectDirectoryIdentity(first);
        const secondDirectory = physicalProjectDirectoryIdentity(second);
        assert.equal(initialFirst.projectId === initialSecond.projectId, scenario === "same-project-linked-roots");

        ensureLocalAdmission(codexHome);
        const secret = readLocalAdmission(codexHome)!.secret;
        const held = Promise.withResolvers<() => void>();
        const server = createServer((request, response) => {
            if (request.method !== "POST") {
                response.writeHead(request.method === "DELETE" ? 204 : 405).end();
                return;
            }
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
            });
            request.on("end", () => {
                const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const reply = (result: unknown) => {
                    response
                        .writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-session" })
                        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
                };
                if (message.method === "initialize") {
                    reply({
                        protocolVersion: message.params.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name: "fixture", version: "1" }
                    });
                } else if (message.id === undefined) {
                    response.writeHead(202).end();
                } else {
                    const claims = verifySessionGrant(secret, message.params?._meta?.[SESSION_GRANT_META_KEY]);
                    assert.equal(claims?.workspace, first, "ordinary tool selection remains first-admitted");
                    held.resolve(() => {
                        reply({ content: [{ type: "text", text: claims?.workspace }] });
                    });
                }
            });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        writeFileSync(path.join(codexHome, "mcp-gateway", "gateway.json"), JSON.stringify({ mcpPort: address.port }), { mode: 0o600 });
        const foreignConfig = path.join(home, "foreign-config");
        mkdirSync(foreignConfig, { mode: 0o700 });
        const environment = {
            HOME: home,
            CODEX_HOME: codexHome,
            AUTODEV_HOME: runtimeHome,
            ...(scenario === "foreign-config-root" && { AUTODEV_CONFIG_DIR: foreignConfig })
        };
        const options = { environment, home };
        const client = new Client({ name: "fixture", version: "1" }, { capabilities: { roots: { listChanged: true } } });
        const roots = scenario === "ambiguous-roots-collapse" || scenario === "same-project-linked-roots" ? [first, second] : [first];
        client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots.map((directory) => ({ uri: pathToFileURL(directory).href })) }));
        try {
            await client.connect(
                new StdioClientTransport({
                    command: process.execPath,
                    args: [path.resolve(import.meta.dirname, "../src/mcp/gateway-client.ts"), "autodev"],
                    cwd: first,
                    env: environment,
                    stderr: "pipe"
                }),
                { timeout: 10_000 }
            );
            const call = client.callTool({ name: "hold_scope", arguments: {} });
            const outcome = (async () => {
                try {
                    return { result: await call };
                } catch (error) {
                    return { error };
                }
            })();
            const release = await held.promise;
            try {
                assert.deepEqual(readObservedProjectCatalog(options).projects, [], "no observation before forwarding completes");
                if (scenario === "git-metadata-replaced") {
                    renameSync(path.join(first, ".git"), path.join(home, "old-first-git"));
                    initializeCheckout(home, first);
                    assert.notEqual(identifyProject(first).projectId, initialFirst.projectId);
                    assert.deepEqual(physicalProjectDirectoryIdentity(first), firstDirectory);
                } else if (scenario === "ambiguous-roots-collapse") {
                    renameSync(path.join(second, ".git"), path.join(home, "old-second-git"));
                    git(home, first, "worktree", "add", "--quiet", "--detach", second);
                    assert.equal(identifyProject(second).projectId, initialFirst.projectId);
                    assert.deepEqual(physicalProjectDirectoryIdentity(second), secondDirectory);
                } else if (scenario === "admission-secret-rotated") {
                    // Change only the fixture signing key, not the bearer.
                    // The old in-flight request already passed admission; it
                    // cannot authorize a new deferred write after rotation.
                    writeFileSync(localAdmissionPaths(codexHome).secretFile, `${"a".repeat(64)}\n`, { mode: 0o600 });
                }
            } finally {
                release();
            }
            assert.ok("result" in (await outcome));
            if (scenario === "same-project-linked-roots") {
                for (let attempt = 0; attempt < 40 && readObservedProjectCatalog(options).projects.length === 0; attempt += 1) await delay(25);
                assert.deepEqual(
                    readObservedProjectCatalog(options).projects.map((project) => project.projectId),
                    [initialFirst.projectId]
                );
            } else {
                await delay(75);
                assert.deepEqual(readObservedProjectCatalog(options).projects, []);
            }
        } finally {
            try {
                await client.close();
            } catch {
                // Best effort cleanup.
            }
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await closed;
        }
    });
}
