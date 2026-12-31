import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { chatgptGoalConversationDigest, delegatedTaskLookupSchema, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { probeSupergateway } from "../src/mcp/chatgpt-supergateway-probe.ts";
import { createGatewayAdmission, ensureLocalAdmission, gatewayXacpxCoordinatorSession, localSurfaceUrl } from "../src/mcp/gateway-admission.ts";
import { withGrant } from "../src/mcp/gateway-client.ts";
import {
    configureExternalMcpTelemetry,
    getFinishedSpans,
    resetTelemetryForTest,
    setTestExporter,
    shutdownTelemetryForTest
} from "../src/mcp/mcp-telemetry.ts";
import {
    admitWorkspace,
    issueSessionGrant,
    newGrantSession,
    SESSION_GRANT_META_KEY,
    verifySessionGrant,
    workspaceAdmissionBoundaries
} from "../src/mcp/session-grant.ts";
import { localAdmissionPaths, mcpGatewayLogsDirectory, readLocalAdmission } from "../src/shared/local-admission.ts";
import { chatgptConversationDigest } from "../src/shared/native-session-observation.ts";
import { readScopedTaskEvidence, SCOPED_TASK_EVIDENCE_ENV } from "../src/shared/scoped-task-evidence.ts";
import { openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";
import { assertJsonRpcError, readJsonRpcReply } from "./support/json-rpc-reply.ts";

const SECRET = "test-admission-secret";

/**
A second eligible project in one fixture home.
*/
function otherProject(home: string): string {
    const project = path.join(home, "other-project");
    mkdirSync(path.join(project, ".git"), { recursive: true });
    return project;
}

test.before(async () => {
    await shutdownTelemetryForTest();
    setTestExporter(new InMemorySpanExporter());
    // The shared gateway is the producer of the tools/call observation; a
    // process that declares no producer exports nothing.
    configureExternalMcpTelemetry("pooled", "http://127.0.0.1:4318/v1/traces", {});
});

test.beforeEach(() => {
    resetTelemetryForTest();
});

test.after(async () => {
    await shutdownTelemetryForTest();
    setTestExporter(null);
});

test("admission keys are stable and invalid existing files are never overwritten", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admission-key-"));
    const codexHome = path.join(root.path, ".codex");
    ensureLocalAdmission(codexHome);
    const initial = readLocalAdmission(codexHome);
    assert.ok(initial);
    assert.match(initial.key, /^[0-9a-f]{64}$/u);
    assert.match(initial.secret, /^[0-9a-f]{64}$/u);
    ensureLocalAdmission(codexHome);
    assert.deepEqual(readLocalAdmission(codexHome), initial);
    const { keyFile, secretFile } = localAdmissionPaths(codexHome);
    chmodSync(keyFile, 0o644);
    assert.equal(readLocalAdmission(codexHome), null);
    assert.throws(() => ensureLocalAdmission(codexHome));
    assert.equal(readFileSync(keyFile, "utf8").trim(), initial.key);
    chmodSync(keyFile, 0o600);
    rmSync(secretFile);
    const other = path.join(root.path, "other");
    writeFileSync(other, initial.secret + "\n", { mode: 0o600 });
    for (const createLink of [symlinkSync, linkSync]) {
        createLink(other, secretFile);
        assert.equal(readLocalAdmission(codexHome), null);
        assert.throws(() => ensureLocalAdmission(codexHome));
        assert.equal(readFileSync(other, "utf8").trim(), initial.secret);
        rmSync(secretFile);
    }
    writeFileSync(secretFile, "", { mode: 0o600 });
    assert.equal(readLocalAdmission(codexHome), null);
    assert.throws(() => ensureLocalAdmission(codexHome));
    assert.equal(readFileSync(secretFile, "utf8"), "");
});

test("gateway logs have a dedicated path inside the private service directory", () => {
    const codexHome = path.join("/home", "user", ".codex");
    assert.equal(mcpGatewayLogsDirectory(codexHome), path.join(codexHome, "mcp-gateway", "logs"));
});

test("local gateway URLs require private state and literal role/server identifiers", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admission-url-"));
    const codexHome = path.join(root.path, ".codex");
    ensureLocalAdmission(codexHome);
    const state = path.join(codexHome, "mcp-gateway", "gateway.json");
    for (const mcpPort of [0, -1, 65_536, "1234", 1.5]) {
        writeFileSync(state, JSON.stringify({ mcpPort }), { mode: 0o600 });
        assert.equal(localSurfaceUrl(codexHome, "worker", "commands"), null);
    }
    writeFileSync(state, JSON.stringify({ mcpPort: 1234 }), { mode: 0o600 });
    assert.equal(localSurfaceUrl(codexHome, "worker", "commands")?.href, "http://127.0.0.1:1234/local/worker/commands/mcp");
    for (const server of ["..", ".", "a/b", "a?b", "a%2fb"]) {
        assert.equal(localSurfaceUrl(codexHome, "worker", server), null);
    }
    assert.equal(localSurfaceUrl(codexHome, "../worker", "commands"), null);
    chmodSync(state, 0o644);
    assert.equal(localSurfaceUrl(codexHome, "worker", "commands"), null);
});

test("catalogue discovery reuses the reviewed workspace, not the gateway secret directory", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-discovery-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    const reviewed = path.join(home, "reviewed");
    const adHoc = path.join(home, "ad-hoc");
    for (const directory of [codexHome, reviewed, adHoc]) mkdirSync(directory);
    execFileSync("git", ["-C", adHoc, "init", "--quiet"]);
    execFileSync("git", ["-C", adHoc, "remote", "add", "origin", "https://github.com/acme/ad-hoc.git"]);
    ensureLocalAdmission(codexHome);
    const provisioned: string[] = [];
    const admission = createGatewayAdmission({
        repositoryRoot: path.resolve(import.meta.dirname, "../.."),
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: reviewed,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: (_server, _repository, workspace) => {
            provisioned.push(workspace);
            return { command: process.execPath, args: [] };
        }
    });
    assert.equal(admission.catalogueWorkspace, reviewed);
    assert.equal(admission.provision("commands", "worker", reviewed).cwd, reviewed);
    const adHocProvision = admission.provision("commands", "worker", adHoc);
    assert.equal(adHocProvision.cwd, adHoc);
    assert.equal(adHocProvision.env?.AUTODEV_MCP_WORKSPACE_ID, undefined);
    assert.equal(admission.workspaceKey(adHoc), identifyProject(adHoc).projectId);
    assert.deepEqual(provisioned, [reviewed, adHoc]);
});

test("Gateway provisions scoped task evidence only for the exact authenticated external binding", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-task-evidence-admission-"));
    const home = realpathSync(temporary.path);
    const repository = path.join(home, "AutoDev");
    const codexHome = path.join(home, ".codex");
    mkdirSync(repository);
    ensureLocalAdmission(codexHome);
    const admission = createGatewayAdmission({
        repositoryRoot: repository,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: repository,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: () => ({ command: process.execPath, args: [] })
    });
    const role = "orchestrator";
    const conversationKey = "a".repeat(24);
    const binding = selectFixtureWorkspace({
        codexHome,
        conversationKey,
        role,
        workspace: repository
    });
    const read = (session: string | undefined, surface: "local" | "external") =>
        readScopedTaskEvidence(admission.provision("autodev", role, repository, session, surface).env ?? {});
    assert.deepEqual(read(binding.session, "external"), {
        coordinatorSession: gatewayXacpxCoordinatorSession("external", role, repository, binding.session),
        workspace: repository,
        conversationDigest: chatgptGoalConversationDigest(conversationKey),
        admittedAt: binding.admittedAt
    });
    assert.equal(read(binding.session, "local"), null);
    assert.equal(read(undefined, "external"), null);
    assert.equal(read(newGrantSession(), "external"), null);
    const environment = admission.provision("autodev", role, repository, binding.session, "external").env;
    assert.ok(environment?.[SCOPED_TASK_EVIDENCE_ENV]);
    assert.equal(readScopedTaskEvidence({ ...environment, AUTODEV_MCP_WORKSPACE: home }), null);
    assert.equal(readScopedTaskEvidence({ ...environment, AUTODEV_XACPX_COORDINATOR_SESSION: "foreign" }), null);
    assert.equal(readScopedTaskEvidence({ ...environment, [SCOPED_TASK_EVIDENCE_ENV]: "{malformed" }), null);
    selectFixtureWorkspace({ codexHome, conversationKey, role, workspace: otherProject(home), change: true });
    assert.equal(read(binding.session, "external"), null);
});

test("every generated session can be observed and attributed", () => {
    for (let count = 0; count < 500; count++) {
        const session = newGrantSession();
        assert.equal(safeAutoDevelopmentSessionId(session), session);
    }
});

test("Gateway routes a real MCP task lookup to its own binding and refuses a scope it left", async () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-task-evidence-gateway-"));
    const home = realpathSync(temporary.path);
    const repository = path.join(home, "AutoDev");
    const codexHome = path.join(home, ".codex");
    const role = "orchestrator";
    const tool = "get-delegated-task-lookup";
    mkdirSync(repository);
    ensureLocalAdmission(codexHome);
    const admission = createGatewayAdmission({
        repositoryRoot: repository,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: repository,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: () => ({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/mcp/autodev-main.ts")] })
    });
    const identities = ["scoped-evidence-a", "scoped-evidence-b"];
    const taskIds = ["task-fc1d24ba-803", "task-fc1d24ba-804"];
    for (const [index, identity] of identities.entries()) {
        const conversationKey = chatgptConversationDigest(identity);
        const binding = selectFixtureWorkspace({
            codexHome,
            conversationKey,
            role,
            workspace: repository
        });
        const session = gatewayXacpxCoordinatorSession("external", role, repository, binding.session);
        const journal = openXacpxCoordinatorJournal(xacpxCoordinatorJournalDirectory(codexHome), session, repository);
        try {
            journal.save({
                version: 1,
                coordinatorSession: session,
                workspaceRoot: repository,
                createdAt: binding.admittedAt,
                mayHaveExecuted: false,
                recoveryTickets: [],
                groups: [],
                peers: [],
                tasks: [
                    {
                        taskId: taskIds[index]!,
                        sourceHandle: session,
                        sourceKind: "coordinator",
                        coordinatorSession: session,
                        workerSession: "shared-worker",
                        workspace: repository,
                        cwd: repository,
                        targetAgent: "codex",
                        role: "worker",
                        task: "PRIVATE PROMPT",
                        status: "running",
                        summary: "PRIVATE SUMMARY",
                        resultText: "PRIVATE OUTPUT",
                        createdAt: binding.admittedAt,
                        updatedAt: binding.admittedAt,
                        eventSeq: 1,
                        events: [],
                        provenance: {
                            operationId: "12345678-1234-4123-8123-123456789abc",
                            operationIndex: index,
                            admittedAt: binding.admittedAt,
                            conversation: chatgptGoalConversationDigest(conversationKey),
                            goal: null
                        }
                    }
                ]
            });
        } finally {
            journal.close();
        }
    }
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: { autodev: { kind: "external-admitted", role, server: "autodev", tools: [tool] } }
        },
        { gatewayEnv: { HOME: home, CODEX_HOME: codexHome }, admission }
    );
    try {
        const url = `http://127.0.0.1:${pool.port}/mcp/autodev`;
        const headers = { authorization: `Bearer ${pool.token}`, "content-type": "application/json" };
        const opened = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } })
        });
        assert.ok((await readJsonRpcReply(opened)).result);
        const session = opened.headers.get("mcp-session-id");
        assert.ok(session);
        let nextId = 1;
        async function lookup(identity: string, taskId: string) {
            const response = await fetch(url, {
                method: "POST",
                headers: { ...headers, "mcp-session-id": session! },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: nextId++,
                    method: "tools/call",
                    params: { name: tool, arguments: { taskId }, _meta: { "openai/session": identity } }
                }),
                signal: AbortSignal.timeout(20_000)
            });
            return readJsonRpcReply(response);
        }
        function parseLookup(reply: Awaited<ReturnType<typeof lookup>>) {
            assert.ok(reply.result && reply.result.isError !== true, JSON.stringify(reply));
            return delegatedTaskLookupSchema.parse(reply.result.structuredContent ?? JSON.parse(reply.result.content[0].text));
        }
        const own = await lookup(identities[0]!, taskIds[0]!);
        assert.partialDeepStrictEqual(parseLookup(own), { status: "resolved", task: { taskId: taskIds[0] } });
        assert.doesNotMatch(JSON.stringify(own), /PRIVATE (PROMPT|SUMMARY|OUTPUT)/u);
        const foreign = await lookup(identities[0]!, taskIds[1]!);
        assert.deepEqual(parseLookup(foreign), { status: "unresolved" });
        assert.doesNotMatch(JSON.stringify(foreign), /shared-worker/u);
        const second = await lookup(identities[1]!, taskIds[1]!);
        assert.partialDeepStrictEqual(parseLookup(second), { status: "resolved", task: { taskId: taskIds[1] } });
        selectFixtureWorkspace({
            codexHome,
            conversationKey: chatgptConversationDigest(identities[0]!),
            role,
            workspace: otherProject(home),
            change: true
        });
        const left = await lookup(identities[0]!, taskIds[0]!);
        assertJsonRpcError(left, /restricted to the AutoDev repository workspace/u);
    } finally {
        await pool.close();
    }
});

test("internal AutoDev workspace refusals preserve hosted JSON-RPC replies without provisioning", async () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-router-scope-"));
    const home = realpathSync(temporary.path);
    const repository = path.resolve(import.meta.dirname, "../..");
    const otherWorkspace = path.join(home, "other-project");
    const codexHome = path.join(home, ".codex");
    mkdirSync(otherWorkspace);
    ensureLocalAdmission(codexHome);
    const script = path.join(home, "router-fixture.mjs");
    writeFileSync(
        script,
        String.raw`import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
    if (request.method === "initialize") {
        reply({ protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: "router-fixture", version: "1" } });
    } else if (request.method === "tools/list") {
        reply({ tools: [{ name: "list-model-providers", inputSchema: { type: "object" } }] });
    } else if (request.method === "tools/call") {
        reply({ content: [{ type: "text", text: "fixture inventory" }] });
    }
});
`
    );
    const provisioned: string[] = [];
    const admission = createGatewayAdmission({
        repositoryRoot: repository,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: repository,
        runtimeSource: path.resolve(import.meta.dirname, "../src"),
        backend: (_server, _repository, workspace) => {
            provisioned.push(workspace);
            return { command: process.execPath, args: [script] };
        }
    });
    const conversation = "router-scope-fixture";
    const role = "orchestrator";
    let workspace = otherWorkspace;
    const bindingSession = newGrantSession();
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                autodev: {
                    kind: "external-admitted",
                    role,
                    server: "autodev",
                    tools: ["list-model-providers", "update-provider-routing"]
                }
            }
        },
        {
            gatewayEnv: {},
            admission: {
                ...admission,
                // Supply the verified binding at the admission seam; exercise
                // the real namespace policy and actual HTTP pool thereafter.
                resolveExternal: (_conversation, requestedRole) =>
                    requestedRole === role ? { workspace, role, session: bindingSession, expiresAt: Date.now() + 60_000 } : null
            }
        }
    );
    try {
        const url = `http://127.0.0.1:${pool.port}/mcp/autodev`;
        const headers = { authorization: `Bearer ${pool.token}`, "content-type": "application/json" };
        const opened = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 0,
                method: "initialize",
                params: { protocolVersion: "2025-03-26", capabilities: {} }
            })
        });
        assert.ok((await readJsonRpcReply(opened)).result);
        const session = opened.headers.get("mcp-session-id");
        assert.ok(session);
        const call = (id: string | number, name = "list-model-providers") => ({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: { role: "worker" }, _meta: { "openai/session": conversation } }
        });
        const post = (message: unknown) =>
            fetch(url, {
                method: "POST",
                headers: { ...headers, "mcp-session-id": session },
                body: JSON.stringify(message),
                signal: AbortSignal.timeout(5000)
            });
        const initialCount = provisioned.length;
        const denied = await post(call("router-inventory"));
        assert.equal(denied.status, 200);
        assert.deepEqual(await readJsonRpcReply(denied), {
            jsonrpc: "2.0",
            id: "router-inventory",
            error: { code: -32_000, message: "The AutoDev MCP is restricted to the AutoDev repository workspace." }
        });
        const batch = await post([call(7), call("second", "update-provider-routing")]);
        assert.equal(batch.status, 200);
        assert.deepEqual(
            await batch.json(),
            [7, "second"].map((id) => ({
                jsonrpc: "2.0",
                id,
                error: { code: -32_000, message: "The AutoDev MCP is restricted to the AutoDev repository workspace." }
            }))
        );
        assert.equal(provisioned.length, initialCount, "refused calls did not provision a backend");
        assert.throws(() => admission.provision("autodev", "worker", repository), /restricted to the orchestrator role/u);
        assert.throws(() => admission.provision("autodev", role, otherWorkspace), /restricted to the AutoDev repository/u);
        workspace = repository;
        const allowed = await post(call(42));
        assert.equal(allowed.status, 200);
        const reply = await readJsonRpcReply(allowed);
        assert.equal(reply.id, 42);
        assert.deepEqual(reply.result.content, [{ type: "text", text: "fixture inventory" }]);
        assert.equal(provisioned.length, initialCount + 1);
        workspace = otherWorkspace;
        const deniedAgain = await post(call("after-allowed", "update-provider-routing"));
        assert.equal(deniedAgain.status, 200);
        assertJsonRpcError(await readJsonRpcReply(deniedAgain), /restricted to the AutoDev repository/u);
        workspace = path.join(home, "missing");
        const unverifiable = await post(call(43));
        assert.equal(unverifiable.status, 200);
        assert.deepEqual(await readJsonRpcReply(unverifiable), {
            jsonrpc: "2.0",
            id: 43,
            error: { code: -32_000, message: "The AutoDev MCP could not verify its repository scope." }
        });
        assert.equal(provisioned.length, initialCount + 1, "warm allowed backend cannot authorize a new scope");
    } finally {
        await pool.close();
    }
});

test("lazy admission remains pinned to its Runtime source generation after installation swaps src", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admission-generation-"));
    const home = realpathSync(root.path);
    const codexHome = path.join(home, ".codex");
    ensureLocalAdmission(codexHome);
    const first = path.join(codexHome, ".src-first");
    const second = path.join(codexHome, ".src-second");
    const current = path.join(codexHome, "src");
    const workspace = path.join(home, "project");
    for (const directory of [first, second, workspace]) mkdirSync(directory);
    symlinkSync(first, current);
    const sources: string[] = [];
    const admission = createGatewayAdmission({
        repositoryRoot: workspace,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: workspace,
        runtimeSource: current,
        backend: (_server, _repository, _workspace, _node, _home, _codexHome, options) => {
            assert.ok(options?.runtimeSource);
            sources.push(options.runtimeSource);
            return { command: process.execPath, args: [] };
        }
    });
    admission.provision("commands", "worker", workspace);
    rmSync(current);
    symlinkSync(second, current);
    admission.provision("commands", "worker", workspace);
    assert.deepEqual(sources, [first, first]);
});

test("preflight exposes a safe phase when staged configuration cannot be read", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-phase-"));
    const phases: string[] = [];
    await assert.rejects(
        probeSupergateway(process.execPath, path.join(root.path, "missing.json"), {}, (phase) => {
            phases.push(phase);
        })
    );
    assert.deepEqual(phases, ["read staged gateway configuration"]);
});

test("a session grant verifies only unaltered, unexpired and correctly signed", () => {
    const claims = {
        workspace: "/work/a",
        role: "worker",
        session: newGrantSession()
    };
    const grant = issueSessionGrant(SECRET, claims, 1000, 500);
    assert.deepEqual(verifySessionGrant(SECRET, grant, 1200), {
        ...claims,
        expiresAt: 1500
    });
    assert.equal(verifySessionGrant(SECRET, grant, 1500), null, "expired");
    assert.equal(verifySessionGrant("other-secret", grant, 1200), null, "wrong key");
    const [version, body, mac] = grant.split(".", 3);
    assert.ok(version && body && mac);
    const widened = Buffer.from(JSON.stringify({ ...claims, role: "orchestrator", expiresAt: 1500 })).toString("base64url");
    assert.equal(verifySessionGrant(SECRET, `${version}.${widened}.${mac}`, 1200), null, "forged role");
    const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIndex = base64UrlAlphabet.indexOf(mac.at(-1) ?? "");
    assert.notEqual(lastIndex, -1);
    const nonCanonicalTrailingBits = `${mac.slice(0, -1)}${base64UrlAlphabet[lastIndex ^ 1]}`;
    assert.deepEqual(
        Buffer.from(nonCanonicalTrailingBits, "base64url"),
        Buffer.from(mac, "base64url"),
        "sanity check: trailing-bit alias decodes to the same MAC bytes"
    );
    for (const [label, aliasMac] of [
        ["single padding", `${mac}=`],
        ["double padding", `${mac}==`],
        ["trailing invalid character", `${mac}!`],
        ["leading whitespace", ` ${mac}`],
        ["embedded invalid character", `${mac.slice(0, 10)}!${mac.slice(10)}`],
        ["noncanonical trailing bits", nonCanonicalTrailingBits]
    ] as const) {
        assert.equal(verifySessionGrant(SECRET, `${version}.${body}.${aliasMac}`, 1200), null, label);
    }
    let urlSafeGrant = grant;
    for (let offset = 0; !/[-_]/u.test(urlSafeGrant.split(".", 3)[2] ?? ""); offset++) {
        urlSafeGrant = issueSessionGrant(SECRET, claims, 1000 + offset, 500);
    }
    const [uVersion, uBody, uMac] = urlSafeGrant.split(".", 3);
    assert.ok(uVersion && uBody && uMac);
    assert.ok(verifySessionGrant(SECRET, urlSafeGrant, 1200));
    const stdBase64Mac = uMac.replaceAll("-", "+").replaceAll("_", "/");
    assert.notEqual(stdBase64Mac, uMac);
    assert.deepEqual(
        Buffer.from(stdBase64Mac, "base64url"),
        Buffer.from(uMac, "base64url"),
        "sanity check: standard base64 alphabet decodes to the same MAC bytes"
    );
    assert.equal(verifySessionGrant(SECRET, `${uVersion}.${uBody}.${stdBase64Mac}`, 1200), null, "standard base64 alphabet alias");
    for (const malformed of [undefined, 42, "", "v1.x", `${grant}.extra`, "v2." + grant.slice(3)])
        assert.equal(verifySessionGrant(SECRET, malformed, 1200), null);
});

test("project directories under home are admitted outside protected host directories", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admit-"));
    const base = realpathSync(root.path);
    const home = path.join(base, "home");
    const codexHome = path.join(home, ".codex");
    const project = path.join(home, "Desktop", "something");
    mkdirSync(project, { recursive: true });
    mkdirSync(path.join(codexHome, "src"), { recursive: true });
    const roots = workspaceAdmissionBoundaries(home, codexHome, { HOME: home, CODEX_HOME: codexHome });
    assert.deepEqual(admitWorkspace(project, roots), { workspace: project });
    for (const refused of [home, base, codexHome, path.join(codexHome, "src"), path.join(base, "missing"), "relative"])
        assert.ok("refused" in admitWorkspace(refused, roots), refused);
    writeFileSync(path.join(project, "file"), "");
    assert.ok("refused" in admitWorkspace(path.join(project, "file"), roots));
});

test("credential and host configuration roots cannot be admitted as projects", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admit-host-roots-"));
    const home = path.join(realpathSync(root.path), "home");
    const codexHome = path.join(home, ".codex");
    const protectedNames = [
        ".ssh",
        ".aws",
        ".gnupg",
        ".kube",
        ".docker",
        ".config",
        "Library",
        ".agents",
        ".claude",
        ".gemini",
        ".minimax",
        ".copilot",
        ".github-copilot-cli"
    ];
    for (const name of protectedNames) mkdirSync(path.join(home, name), { recursive: true });
    const roots = workspaceAdmissionBoundaries(home, codexHome, { HOME: home, CODEX_HOME: codexHome });

    for (const name of [...protectedNames, ".codex", ".autodev"]) {
        const protectedRoot = path.join(home, name);
        mkdirSync(path.join(protectedRoot, "nested"), { recursive: true });
        assert.ok("refused" in admitWorkspace(protectedRoot, roots), protectedRoot);
        assert.ok("refused" in admitWorkspace(path.join(protectedRoot, "nested"), roots), path.join(protectedRoot, "nested"));
    }
});

test("admission respects physical protected boundaries before configuration exists", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admit-physical-"));
    const base = realpathSync(root.path);
    const home = path.join(base, "home");
    const project = path.join(home, "project");
    const alias = path.join(base, "alias");
    mkdirSync(path.join(project, "..allowed"), { recursive: true });
    symlinkSync(project, alias);
    const config = path.join(alias, "future", "config");
    assert.ok("refused" in admitWorkspace(project, { home, configuration: [config] }));
    const protectedRoot = path.join(home, "protected");
    mkdirSync(path.join(protectedRoot, "..secret"), { recursive: true });
    const roots = { home, configuration: [protectedRoot] };
    assert.ok("refused" in admitWorkspace(path.join(protectedRoot, "..secret"), roots));
    assert.deepEqual(admitWorkspace(path.join(project, "..allowed"), roots), {
        workspace: path.join(project, "..allowed")
    });
    assert.deepEqual(admitWorkspace(alias, roots), { workspace: project });
    const dangling = path.join(base, "dangling");
    symlinkSync(path.join(base, "missing-target"), dangling);
    assert.ok(
        "refused" in
            admitWorkspace(project, {
                home,
                configuration: [path.join(dangling, "config")]
            })
    );
});

test("cancellation metadata carries the adapter's grant, not a caller's grant", () => {
    const notification = {
        jsonrpc: "2.0" as const,
        method: "notifications/cancelled",
        params: { requestId: 1, _meta: { [SESSION_GRANT_META_KEY]: "forged" } }
    };
    assert.deepEqual(withGrant(notification, "trusted"), {
        ...notification,
        params: { requestId: 1, _meta: { [SESSION_GRANT_META_KEY]: "trusted" } }
    });
});

test(
    "scoped cancellation matches the original workspace, owner and transport session",
    {
        timeout: 15_000
    },
    async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-cancel-scope-"));
        const base = realpathSync(root.path);
        const script = path.join(base, "backend.mjs");
        writeFileSync(
            script,
            String.raw`import { createInterface } from "node:readline";
const held = new Map();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const result = (id, value) => send({ id, result: { content: [{ type: "text", text: value }] } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ id: request.id, result: { protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: "cancel-fixture", version: "1" } } });
  } else if (request.method === "tools/call") {
    const { action, label } = request.params.arguments;
    if (action === "hold") held.set(request.id, label);
    else if (action === "status") result(request.id, JSON.stringify([...held.values()].sort()));
    else if (action === "release") {
      for (const [id, value] of held) {
        if (value === label) { held.delete(id); result(id, value); }
      }
      result(request.id, "released");
    }
  } else if (request.method === "notifications/cancelled") {
    held.delete(request.params.requestId);
  }
});
`
        );
        const alpha = path.join(base, "alpha");
        const beta = path.join(base, "beta");
        mkdirSync(alpha);
        mkdirSync(beta);
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    fixture: {
                        kind: "admitted",
                        role: "worker",
                        server: "fixture",
                        tools: ["hold"]
                    }
                }
            },
            {
                gatewayEnv: {},
                toolCallTimeoutMs: 10_000,
                admission: {
                    secret: SECRET,
                    catalogueWorkspace: base,
                    workspaceKey: (workspace) => path.basename(workspace),
                    provision: (server, _role, workspace) => ({
                        server,
                        command: process.execPath,
                        args: [script],
                        cwd: workspace
                    })
                }
            }
        );
        try {
            const url = `http://127.0.0.1:${pool.port}/mcp/fixture`;
            const headers = {
                authorization: `Bearer ${pool.token}`,
                "content-type": "application/json"
            };
            const send = (session: string | null, message: unknown) =>
                fetch(url, {
                    method: "POST",
                    headers: session ? { ...headers, "mcp-session-id": session } : headers,
                    body: JSON.stringify(message),
                    signal: AbortSignal.timeout(12_000)
                });
            const open = async () => {
                const response = await send(null, {
                    jsonrpc: "2.0",
                    id: 0,
                    method: "initialize",
                    params: { protocolVersion: "2025-03-26", capabilities: {} }
                });
                assert.ok((await readJsonRpcReply(response)).result);
                const id = response.headers.get("mcp-session-id");
                assert.ok(id);
                return id;
            };
            const session = await open();
            const otherSession = await open();
            const grant = (workspace: string) =>
                issueSessionGrant(SECRET, {
                    workspace,
                    role: "worker",
                    session: newGrantSession()
                });
            const a = grant(alpha);
            const b = grant(beta);
            const c = grant(alpha);
            const call = async (token: string, id: number, action: string, label = "") => {
                const response = await send(session, {
                    jsonrpc: "2.0",
                    id,
                    method: "tools/call",
                    params: {
                        name: "hold",
                        arguments: { action, label },
                        _meta: { [SESSION_GRANT_META_KEY]: token }
                    }
                });
                return readJsonRpcReply(response);
            };
            const cancel = async (token: string | undefined, transport = session) => {
                const response = await send(transport, {
                    jsonrpc: "2.0",
                    method: "notifications/cancelled",
                    params: { requestId: 42, _meta: { [SESSION_GRANT_META_KEY]: token } }
                });
                assert.equal(response.status, 202);
                await response.text();
            };
            // A shared transport can carry independent authorized scopes, and
            // upstream remapping may reuse request IDs.
            const heldA = call(a, 42, "hold", "a");
            const heldB = call(b, 42, "hold", "b");
            const heldC = call(c, 42, "hold", "c");
            for (const pending of [heldA, heldB, heldC]) void pending.catch(() => {});
            const status = async (token: string) => JSON.parse((await call(token, 43, "status")).result.content[0].text);
            const waitForStatus = async (token: string, expected: string[]) => {
                for (let index = 0; index < 100; index += 1) {
                    const actual = await status(token);
                    if (JSON.stringify(actual) === JSON.stringify(expected)) return;

                    await delay(20);
                }
                assert.fail("fixture never reached expected pending state");
            };
            await waitForStatus(a, ["a", "c"]);
            await waitForStatus(b, ["b"]);
            await cancel(undefined);
            await cancel("v1.forged.grant");
            await cancel(a, otherSession);
            assert.deepEqual(await status(a), ["a", "c"]);
            assert.deepEqual(await status(b), ["b"]);
            await cancel(a);
            assertJsonRpcError(await heldA, /cancelled/u);
            await waitForStatus(a, ["c"]);
            assert.deepEqual(await status(b), ["b"]);
            await call(c, 44, "release", "c");
            await call(b, 44, "release", "b");
            assert.equal((await heldC).result.content[0].text, "c");
            assert.equal((await heldB).result.content[0].text, "b");
        } finally {
            await pool.close();
        }
    }
);

test(
    "admitted servers run each grant's calls in a backend confined to its workspace",
    {
        timeout: 15_000
    },
    async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-admitted-"));
        const base = realpathSync(root.path);
        const script = path.join(base, "backend.mjs");
        writeFileSync(
            script,
            String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });
  if (request.method === "initialize") {
    reply({ protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "admitted-fixture", version: "1" } });
  } else if (request.method === "tools/list") {
    reply({ tools: [{ name: "where", inputSchema: { type: "object" } }] });
  } else if (request.method === "tools/call") {
    reply({ content: [{ type: "text", text: JSON.stringify({ cwd: process.cwd(),
      session: process.env.FIXTURE_SESSION ?? null, meta: request.params._meta ?? null }) }] });
  }
});
`
        );
        const catalogue = path.join(base, "catalogue");
        const alpha = path.join(base, "alpha");
        const beta = path.join(base, "beta");
        for (const directory of [catalogue, alpha, beta]) mkdirSync(directory);
        const provisioned: string[] = [];
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.worker.fixture": {
                        kind: "admitted",
                        role: "worker",
                        server: "fixture",
                        tools: ["where"]
                    }
                }
            },
            {
                gatewayEnv: {},
                admission: {
                    secret: SECRET,
                    catalogueWorkspace: catalogue,
                    workspaceKey: (workspace) => `acme/${path.basename(workspace)}`,
                    provision: (server, role, workspace, session) => {
                        provisioned.push(`${role}:${server}:${path.basename(workspace)}`);
                        return {
                            server,
                            command: process.execPath,
                            args: [script],
                            cwd: workspace,
                            ...(session && { env: { FIXTURE_SESSION: session } })
                        };
                    }
                }
            }
        );
        try {
            const url = `http://127.0.0.1:${pool.port}/mcp/local.worker.fixture`;
            const headers = {
                authorization: `Bearer ${pool.token}`,
                "content-type": "application/json"
            };
            const post = async (session: string | null, method: string, parameters: unknown) => {
                const response = await fetch(url, {
                    method: "POST",
                    headers: session ? { ...headers, "mcp-session-id": session } : headers,
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method,
                        params: parameters
                    }),
                    signal: AbortSignal.timeout(5000)
                });
                return {
                    session: response.headers.get("mcp-session-id"),
                    body: await readJsonRpcReply(response)
                };
            };
            const opened = await post(null, "initialize", {
                protocolVersion: "2025-03-26",
                capabilities: {}
            });
            const session = opened.session!;
            const listed = await post(session, "tools/list", {});
            assert.deepEqual(
                listed.body.result.tools.map((tool: { name: string }) => tool.name),
                ["where"]
            );

            const call = (grant: unknown) =>
                post(session, "tools/call", {
                    name: "where",
                    arguments: {},
                    _meta: { [SESSION_GRANT_META_KEY]: grant, progressToken: undefined }
                });
            const where = async (grant: string) => {
                const { body } = await call(grant);
                return JSON.parse(body.result.content[0].text);
            };
            const grantFor = (workspace: string, role = "worker") =>
                issueSessionGrant(SECRET, {
                    workspace,
                    role,
                    session: newGrantSession()
                });

            const inAlpha = await where(grantFor(alpha));
            assert.equal(inAlpha.cwd, alpha);
            assert.equal(inAlpha.meta[SESSION_GRANT_META_KEY], undefined, "the grant never reaches the backend");
            assert.equal((await where(grantFor(beta))).cwd, beta);
            assert.equal((await where(grantFor(alpha))).cwd, alpha, "a workspace's backend is shared by its sessions");
            // Each call's span names the canonical workspace key resolved from
            // the verified grant, and the session only when it is the Runtime's
            // AutoDev session. The workspace path stays private to admission.
            await where(
                issueSessionGrant(SECRET, {
                    workspace: beta,
                    role: "worker",
                    session: "runtime-session-1",
                    runtimeSession: true
                })
            );
            const correlated = getFinishedSpans().map((span) => ({
                server: span.attributes["autodev.mcp.server"],
                role: span.attributes["autodev.agent.role"],
                workspace: span.attributes["autodev.workspace"],
                session: span.attributes["autodev.session.id"]
            }));
            assert.deepEqual(correlated, [
                {
                    server: "fixture",
                    role: "worker",
                    workspace: "acme/alpha",
                    session: undefined
                },
                {
                    server: "fixture",
                    role: "worker",
                    workspace: "acme/beta",
                    session: undefined
                },
                {
                    server: "fixture",
                    role: "worker",
                    workspace: "acme/alpha",
                    session: undefined
                },
                {
                    server: "fixture",
                    role: "worker",
                    workspace: "acme/beta",
                    session: "runtime-session-1"
                }
            ]);
            assert.ok(!JSON.stringify(correlated).includes(base));
            assert.deepEqual(provisioned, ["worker:fixture:catalogue", "worker:fixture:alpha", "worker:fixture:beta"]);

            assertJsonRpcError((await call(undefined)).body, /valid AutoDev session grant/u);
            assertJsonRpcError((await call("v1.forged.grant")).body, /valid AutoDev session grant/u);
            assertJsonRpcError((await call(grantFor(alpha, "orchestrator"))).body, /orchestrator role, not worker/u);
            const stolenGrant = issueSessionGrant("stolen-elsewhere", {
                workspace: alpha,
                role: "worker",
                session: newGrantSession()
            });
            assertJsonRpcError((await call(stolenGrant)).body, /valid AutoDev session grant/u);
        } finally {
            await pool.close();
        }
    }
);

test("a stateful server is provisioned per session, so one session never inherits another's browser", { timeout: 15_000 }, async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-session-scoped-"));
    const base = realpathSync(root.path);
    const script = path.join(base, "backend.mjs");
    writeFileSync(
        script,
        String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });
  if (request.method === "initialize") {
    reply({ protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "browser-fixture", version: "1" } });
  } else if (request.method === "tools/list") {
    reply({ tools: [{ name: "where", inputSchema: { type: "object" } }] });
  } else if (request.method === "tools/call") {
    reply({ content: [{ type: "text", text: JSON.stringify({ session: process.env.FIXTURE_SESSION ?? null }) }] });
  }
});
`
    );
    const workspace = path.join(base, "workspace");
    mkdirSync(workspace);
    const provisioned: string[] = [];
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "local.browser-tester.playwright": {
                    kind: "admitted",
                    role: "browser-tester",
                    server: "playwright",
                    tools: ["where"]
                }
            }
        },
        {
            gatewayEnv: {},
            admission: {
                secret: SECRET,
                catalogueWorkspace: workspace,
                workspaceKey: (admittedWorkspace) => path.basename(admittedWorkspace),
                provision: (server, role, admittedWorkspace, session) => {
                    provisioned.push(`${role}:${server}:${session ?? "none"}`);
                    return {
                        server,
                        command: process.execPath,
                        args: [script],
                        cwd: admittedWorkspace,
                        ...(session && { env: { FIXTURE_SESSION: session } })
                    };
                }
            }
        }
    );
    try {
        const url = `http://127.0.0.1:${pool.port}/mcp/local.browser-tester.playwright`;
        const headers = {
            authorization: `Bearer ${pool.token}`,
            "content-type": "application/json"
        };
        const opened = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: { protocolVersion: "2025-03-26", capabilities: {} }
            }),
            signal: AbortSignal.timeout(5000)
        });
        const session = opened.headers.get("mcp-session-id")!;
        const where = async (grant: string) => {
            const response = await fetch(url, {
                method: "POST",
                headers: { ...headers, "mcp-session-id": session },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "where",
                        arguments: {},
                        _meta: { [SESSION_GRANT_META_KEY]: grant, progressToken: undefined }
                    }
                }),
                signal: AbortSignal.timeout(5000)
            });
            const body = await readJsonRpcReply(response);
            return JSON.parse(body.result.content[0].text);
        };
        const grantFor = (grantSession: string) =>
            issueSessionGrant(SECRET, {
                workspace,
                role: "browser-tester",
                session: grantSession
            });

        const first = await where(grantFor("browser-session-1"));
        const second = await where(grantFor("browser-session-2"));
        // The browser's state belongs to one session: two sessions in one
        // workspace are served by two backends.
        assert.equal(first.session, "browser-session-1");
        assert.equal(second.session, "browser-session-2");
        assert.notEqual(first.session, second.session);
        // The catalogue's own discovery backend is provisioned once; the
        // session's browser is provisioned per session.
        assert.deepEqual(provisioned, [
            "browser-tester:playwright:none",
            "browser-tester:playwright:browser-session-1",
            "browser-tester:playwright:browser-session-2"
        ]);
    } finally {
        await pool.close();
    }
});

test(
    "admitted local surfaces with identical launch specs coalesce catalogue discovery onto one spawn while preserving per-role tool grants",
    { timeout: 15_000 },
    async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-shared-discovery-"));
        const base = realpathSync(root.path);
        const script = path.join(base, "discovery.mjs");
        writeFileSync(
            script,
            String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({
      id: request.id,
      result: {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "shared-discovery", version: "1" }
      }
    });
  } else if (request.method === "tools/list") {
    send({
      id: request.id,
      result: {
        tools: [
          { name: "alpha", inputSchema: { type: "object" } },
          { name: "beta", inputSchema: { type: "object" } }
        ]
      }
    });
  }
});
`
        );
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.explorer.shared": {
                        kind: "admitted",
                        role: "explorer",
                        server: "shared",
                        tools: ["alpha"]
                    },
                    "local.worker.shared": {
                        kind: "admitted",
                        role: "worker",
                        server: "shared",
                        tools: ["alpha", "beta"]
                    }
                }
            },
            {
                gatewayEnv: {},
                admission: {
                    secret: SECRET,
                    catalogueWorkspace: base,
                    workspaceKey: (workspace) => path.basename(workspace),
                    provision: (server, _role, workspace) => ({
                        server,
                        command: process.execPath,
                        args: [script],
                        cwd: workspace
                    })
                }
            }
        );
        try {
            const discover = async (key: string): Promise<string[]> => {
                const url = `http://127.0.0.1:${pool.port}/mcp/${key}`;
                const headers = {
                    authorization: `Bearer ${pool.token}`,
                    "content-type": "application/json"
                };
                const initResponse = await fetch(url, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "initialize",
                        params: { protocolVersion: "2025-03-26", capabilities: {} }
                    })
                });
                const sessionId = initResponse.headers.get("mcp-session-id")!;
                assert.ok((await readJsonRpcReply(initResponse)).result);
                const listResponse = await fetch(url, {
                    method: "POST",
                    headers: { ...headers, "mcp-session-id": sessionId },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        method: "tools/list",
                        params: {}
                    })
                });
                const payload = await readJsonRpcReply(listResponse);
                return payload.result.tools.map((tool: { name: string }) => tool.name);
            };

            const [explorerTools, workerTools] = await Promise.all([discover("local.explorer.shared"), discover("local.worker.shared")]);
            assert.deepEqual(explorerTools, ["alpha"]);
            assert.deepEqual(workerTools, ["alpha", "beta"]);
            const stats = pool.stats();
            assert.equal(
                (stats["local.explorer.shared"]?.spawns ?? 0) + (stats["local.worker.shared"]?.spawns ?? 0),
                1,
                "identical admitted catalogue backends should coalesce onto a single discovery spawn"
            );
        } finally {
            await pool.close();
        }
    }
);
