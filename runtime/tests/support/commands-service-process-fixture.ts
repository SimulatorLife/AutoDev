/**
Real process boundaries for the Commands service host fixture.
*/
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CreateTaskResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { hostedNativeRequestId } from "../../src/mcp/command-task-store.ts";
import { parseCommandCatalogue } from "../../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey } from "../../src/mcp/commands-execution.ts";
import type { ResolvedCommandsScope } from "../../src/mcp/commands-main.ts";
import { startRuntimeCommandsService } from "../../src/mcp/commands-service.ts";
import { createCommandsServiceOriginAuthority } from "../../src/mcp/commands-service-origin.ts";
import { CommandsServiceClientTransport } from "../../src/mcp/commands-service-transport.ts";
import { ensureLocalAdmission } from "../../src/mcp/gateway-admission.ts";
import { issueSessionGrant } from "../../src/mcp/session-grant.ts";
import { isEntryPoint } from "../../src/shared/entry-point.ts";
import { readLocalAdmission } from "../../src/shared/local-admission.ts";

export const FIXTURE_SECRET = "a".repeat(64);
export const FIXTURE_DIGEST = "sha256:" + "b".repeat(64);
export const FIXTURE_GENERATION = "fixture-generation";

export function fixtureOriginContext(root: string, workspace: string) {
    return { home: root, repositoryRoot: path.resolve(import.meta.dirname, "../../.."), catalogueWorkspace: workspace };
}

export function fixtureOriginAuthority(root: string, workspace: string) {
    const codexHome = path.join(root, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    ensureLocalAdmission(codexHome);
    return createCommandsServiceOriginAuthority({ ...fixtureOriginContext(root, workspace), codexHome });
}

export function fixtureLocalOrigin(scope: ResolvedCommandsScope, session: string, expiresAt: number, now = Date.now()) {
    const codexHome = path.join(path.dirname(scope.workspace), ".codex");
    const admission = readLocalAdmission(codexHome);
    if (!admission) throw new Error("Fixture local admission is unavailable.");
    return {
        kind: "local" as const,
        grant: issueSessionGrant(admission.secret, { role: scope.role, workspace: scope.workspace, session }, now, expiresAt - now)
    };
}

export function createProcessFixtureScope(root: string): ResolvedCommandsScope {
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch");
    const cache = path.join(root, "cache");
    const runDirectory = path.join(root, "run");
    for (const directory of [workspace, scratch, cache, runDirectory]) mkdirSync(directory, { recursive: true, mode: 0o700 });

    const node = realpathSync(process.execPath);
    const nodeDirectory = path.dirname(node);
    const command = [
        'const fs = require("node:fs");',
        "let marked = false;",
        String.raw`const mark = () => { if (!marked && (!fs.existsSync("hold-start") || fs.existsSync("allow-start"))) { fs.appendFileSync("started", String(process.pid) + "\n"); marked = true; } }; mark();`,
        'const timer = setInterval(() => { mark(); if (marked && fs.existsSync("release")) { clearInterval(timer); console.log("fixture completed"); } }, 25);'
    ].join(" ");
    return {
        role: "worker",
        workspace,
        workspaceId: null,
        isGithubWorkspace: false,
        delivery: "local",
        observedProjectId: null,
        commandProfile: null,
        scope: {
            workspace,
            scratch,
            cache,
            toolchainRoots: [nodeDirectory, path.dirname(nodeDirectory)],
            executables: { node }
        },
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {
                test: {
                    description: "Harmless local process fixture",
                    executable: "node",
                    args: ["-e", command],
                    parameters: {},
                    timeoutMs: 15_000,
                    executionClass: "workspace_mutation",
                    concurrency: "exclusive"
                }
            }
        }),
        digest: FIXTURE_DIGEST,
        isAuthorized: () => true,
        workspaceKey: commandWorkspaceKey(workspace),
        runDirectory,
        taskDirectory: path.join(runDirectory, "tasks"),
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        refusePostSettle: () => Promise.resolve(null),
        startPostSettle: () => {
            throw new Error("Fixture has no post-settle action.");
        }
    };
}

export async function sendHostedFixtureTask(transport: CommandsServiceClientTransport, requestId: string): Promise<string> {
    const completion = Promise.withResolvers<string>();
    const timeout = setTimeout(() => completion.reject(new Error("Native fixture task admission timed out.")), 5000);
    timeout.unref();
    const nativeMessage = transport.onmessage;
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK Transport owns an onmessage callback, not EventTarget.
    transport.onmessage = (message) => {
        if ("id" in message && message.id === requestId && "result" in message) {
            const parsed = CreateTaskResultSchema.safeParse(message.result);
            if (parsed.success) completion.resolve(parsed.data.task.taskId);
            else completion.reject(new Error("Native fixture task refused."));
        } else if ("id" in message && message.id === requestId && "error" in message) {
            completion.reject(new Error(`Native fixture task refused: ${message.error.code} ${message.error.message}`));
        } else {
            nativeMessage?.(message);
        }
    };
    try {
        await transport.send({ jsonrpc: "2.0", method: "tools/call", id: requestId, params: { name: "test", arguments: {}, task: {} } });
        return await completion.promise;
    } finally {
        clearTimeout(timeout);
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- restore the SDK transport callback.
        if (nativeMessage) transport.onmessage = nativeMessage;
        else delete transport.onmessage;
    }
}

/**
What a loaded fixture process is told to be.
*/
export interface FixtureProcessAssignment {
    readonly mode: "service" | "frontend" | "hosted-frontend";
    readonly root: string;
    readonly socketPath: string;
    readonly token?: string;
    readonly submissionId?: string;
    readonly serviceFence?: { readonly generation: string; readonly catalogueRevision: string };
}

// The process says when its modules are loaded and then waits for its
// assignment, so a test can time what the service does apart from how long the
// host takes to start Node.
if (isEntryPoint(import.meta.url) && process.send) {
    const assigned = once(process, "message") as Promise<[FixtureProcessAssignment]>;
    process.send({ loaded: true });
    const [{ mode, root, socketPath, token, submissionId: hostedSubmissionId, serviceFence }] = await assigned;
    if (mode === "service") {
        const scope = { ...createProcessFixtureScope(root), digest: serviceFence?.catalogueRevision ?? FIXTURE_DIGEST };
        const generation = serviceFence?.generation ?? FIXTURE_GENERATION;
        const service = await startRuntimeCommandsService({
            codexHome: path.join(root, ".codex"),
            originContext: fixtureOriginContext(root, scope.workspace),
            socketPath,
            secret: FIXTURE_SECRET,
            resolveScope: () => scope,
            isGrantCurrent: (grant) => grant.generation === generation && !existsSync(path.join(root, "revoked"))
        });
        process.send({ ready: true });
        process.once("message", () => {
            void service.close().finally(() => process.disconnect?.());
        });
    } else {
        if (!token) throw new Error("Missing fixture token.");
        const client = new Client({ name: "commands-service-process-frontend", version: "1.0.0" });
        const transport = new CommandsServiceClientTransport({ socketPath, token });
        await client.connect(transport);
        let taskId: string;
        if (mode === "hosted-frontend") {
            if (!hostedSubmissionId) throw new Error("Missing hosted submission identity.");
            const requestId = hostedNativeRequestId(hostedSubmissionId);
            await transport.requestHostedRecovery({ operation: "prepare", submissionId: hostedSubmissionId, commandId: "test" });
            await transport.requestHostedRecovery({ operation: "register", submissionId: hostedSubmissionId, requestId });
            taskId = await sendHostedFixtureTask(transport, requestId);
        } else {
            const result = await client.request({ method: "tools/call", params: { name: "test", arguments: {}, task: {} } }, CreateTaskResultSchema);
            taskId = result.task.taskId;
        }
        process.send({ taskId });
        // The parent terminates this frontend after the real command starts.
        process.once("message", () => {
            void client.close().finally(() => process.disconnect?.());
        });
    }
}
