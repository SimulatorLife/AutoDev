import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { DurableCommandTaskStore, hostedNativeRequestId } from "../src/mcp/command-task-store.ts";
import { commandResultSchema } from "../src/mcp/commands-catalogue.ts";
import { issueCommandsServiceGrantToken, startRuntimeCommandsService, verifyCommandsServiceGrantToken } from "../src/mcp/commands-service.ts";
import {
    COMMANDS_SERVICE_RECOVERY_ID_PREFIX,
    COMMANDS_SERVICE_RECOVERY_METHOD,
    type CommandsServiceRecoveryRequest,
    isCommandsServiceRecoveryId
} from "../src/mcp/commands-service-recovery.ts";
import { CommandsServiceClientTransport } from "../src/mcp/commands-service-transport.ts";
import { sleep } from "../src/platform/sleep.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";
import {
    createProcessFixtureScope,
    FIXTURE_GENERATION,
    FIXTURE_SECRET,
    fixtureLocalOrigin,
    fixtureOriginAuthority,
    fixtureOriginContext,
    sendHostedFixtureTask
} from "./support/commands-service-process-fixture.ts";

/**
An actual Unix relay discards one committed private acknowledgement and closes
both endpoints. No scheduler or store is mocked, and the caller never sees the
response. The service remains the only execution owner.
*/
async function lostAcknowledgementRelay(endpoint: string, target: string, operation: CommandsServiceRecoveryRequest["operation"]) {
    const lost = Promise.withResolvers<void>();
    const sockets = new Set<Socket>();
    const server = createServer((frontend) => {
        const upstream = createConnection(target);
        sockets.add(frontend);
        sockets.add(upstream);
        const close = (): void => {
            frontend.destroy();
            upstream.destroy();
        };
        frontend.once("error", close);
        upstream.once("error", close);
        frontend.once("close", close);
        upstream.once("close", close);
        frontend.pipe(upstream);
        upstream.setEncoding("utf8");
        let buffer = "";
        upstream.on("data", (chunk: string) => {
            buffer += chunk;
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const message = JSON.parse(line) as { id?: unknown; result?: { operation?: string } };
                if (isCommandsServiceRecoveryId(message.id) && message.result?.operation === operation) {
                    lost.resolve();
                    close();
                    return;
                }
                frontend.write(line + "\n");
            }
        });
    });
    await once(server.listen(endpoint), "listening");
    return {
        lost: lost.promise,
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
            });
        }
    };
}

test(
    "[host] private Commands recovery owns hosted preparation, native admission and lost acknowledgement fences",
    { timeout: 30_000, skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async (t) => {
        const directory = mkdtempSync(path.join(tmpdir(), "ad-command-recovery-"));
        const root = realpathSync(directory);
        const socketDirectory = createShortTemporaryDirectory("adcr-", Buffer.byteLength("/commands.sock"));
        const socketPath = path.join(socketDirectory, "commands.sock");
        const scope = createProcessFixtureScope(root);
        const legacy = new DurableCommandTaskStore({ directory: scope.taskDirectory, authorize() {} });
        const legacyId = randomUUID();
        legacy.prepareHostedSubmission(legacyId, "test");
        legacy.rejectHostedSubmission(legacyId);

        let currentGeneration = FIXTURE_GENERATION;
        let retiringGeneration: string | undefined;
        let catalogueRevision = scope.digest;
        let workspaceId = scope.workspaceId;
        let commandProfile = scope.commandProfile;
        const catalogue = { ...scope.catalogue, profiles: { "fixture-different-profile": scope.catalogue.commands } };
        const originAuthority = fixtureOriginAuthority(root, scope.workspace);
        const service = await startRuntimeCommandsService({
            codexHome: path.join(root, ".codex"),
            originContext: fixtureOriginContext(root, scope.workspace),
            socketPath,
            secret: FIXTURE_SECRET,
            resolveScope: () => ({ ...scope, catalogue, digest: catalogueRevision, workspaceId, commandProfile }),
            isGrantCurrent: (grant) => grant.generation === currentGeneration || grant.generation === retiringGeneration
        });
        const connections = new Set<CommandsServiceClientTransport>();
        t.after(async () => {
            await Promise.allSettled(Array.from(connections, (connection) => connection.close()));
            await service.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(socketDirectory, { recursive: true, force: true });
        });
        function token(sessionId: string, hasHostedRecovery = true, expiresAt = Date.now() + 60_000): string {
            return issueCommandsServiceGrantToken(
                FIXTURE_SECRET,
                {
                    role: scope.role,
                    workspace: scope.workspace,
                    workspaceId,
                    commandProfile,
                    catalogueRevision,
                    origin: fixtureLocalOrigin(scope, sessionId, expiresAt),
                    generation: currentGeneration,
                    expiresAt,
                    ...(hasHostedRecovery && { hostedRecovery: true })
                },
                originAuthority
            );
        }
        const ownerSession = "0123456789abcdef0123456789abcdef";
        const ownerToken = token(ownerSession);
        const foreignToken = token("fedcba9876543210fedcba9876543210");
        const ownerClaims = verifyCommandsServiceGrantToken(FIXTURE_SECRET, ownerToken, originAuthority);
        assert.ok(ownerClaims);
        // Seed a real reservation under the previous experimental owner-key
        // algorithm. The new owner must not infer that it is entitled to it.
        const oldOwner = createHash("sha256")
            .update(
                JSON.stringify([
                    ownerClaims.sessionId,
                    scope.role,
                    scope.workspace,
                    scope.workspaceId,
                    scope.commandProfile,
                    scope.digest,
                    scope.taskDirectory
                ])
            )
            .digest("hex");
        const experimental = new DurableCommandTaskStore({ directory: scope.taskDirectory, hostedRecoverySessionId: oldOwner, authorize() {} });
        const experimentalId = randomUUID();
        experimental.prepareHostedSubmission(experimentalId, "test");
        experimental.rejectHostedSubmission(experimentalId);
        async function connect(auth: string, endpoint = socketPath) {
            const transport = new CommandsServiceClientTransport({ socketPath: endpoint, token: auth });
            connections.add(transport);
            await transport.start();
            return transport;
        }
        async function closeConnection(transport: CommandsServiceClientTransport): Promise<void> {
            await transport.close();
            // Socket teardown settles the original registration before a new
            // connection may claim this stable session.
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        async function receipt(transport: CommandsServiceClientTransport, submissionId: string, commandId = "test") {
            const response = await transport.requestHostedRecovery({ operation: "recover", submissionId, commandId });
            assert.equal(response.operation, "recover");
            return response.receipt;
        }
        async function lose(
            operation: CommandsServiceRecoveryRequest["operation"],
            action: (transport: CommandsServiceClientTransport) => Promise<unknown>
        ) {
            const relayPath = path.join(socketDirectory, "relay.sock");
            const relay = await lostAcknowledgementRelay(relayPath, socketPath, operation);
            try {
                const transport = await connect(ownerToken, relayPath);
                await assert.rejects(action(transport), /unverified/u);
                await relay.lost;
                await closeConnection(transport);
            } finally {
                await relay.close();
                rmSync(relayPath, { force: true });
            }
        }

        // Concurrent authenticated frontends contend for one synchronous
        // reservation, not merely an earlier asynchronous eligibility read.
        const contenders = await Promise.allSettled(Array.from({ length: 8 }, () => connect(ownerToken)));
        const admitted = contenders.filter(
            (result): result is PromiseFulfilledResult<CommandsServiceClientTransport> => result.status === "fulfilled"
        );
        assert.equal(admitted.length, 1);
        assert.equal(service.snapshot().activeConnections, 1);
        await closeConnection(admitted[0]!.value);
        const ordinary = await connect(token(ownerSession, false));
        await assert.rejects(receipt(ordinary, legacyId), /refused/u);
        const ordinaryClient = new Client({ name: "commands-native-no-recovery", version: "1.0.0" });
        await ordinaryClient.connect(ordinary);
        await assert.rejects(sendHostedFixtureTask(ordinary, hostedNativeRequestId(legacyId)), /refused/u);
        await assert.rejects(sendHostedFixtureTask(ordinary, hostedNativeRequestId(experimentalId)), /refused/u);
        await ordinaryClient.close();
        await closeConnection(ordinary);

        const prepId = randomUUID();
        await lose("prepare", (transport) => transport.requestHostedRecovery({ operation: "prepare", submissionId: prepId, commandId: "test" }));
        const first = await connect(ownerToken);
        assert.equal(await receipt(first, legacyId), null, "unscoped in-process history is not claimable");
        assert.equal(await receipt(first, experimentalId), null, "a previous experimental owner hash is not claimable");
        assert.equal(experimental.recoverHostedTask(experimentalId, "test")?.notAdmitted, true);
        assert.equal(legacy.recoverHostedTask(legacyId, "test")?.notAdmitted, true);
        const rejected = await receipt(first, prepId);
        assert.equal(rejected?.notAdmitted, true);
        const rejectedResult = commandResultSchema.parse(rejected?.result?.structuredContent);
        assert.equal(rejectedResult.status, "startup_failure");
        assert.equal(rejectedResult.cleanupVerified, true);
        await assert.rejects(first.requestHostedRecovery({ operation: "prepare", submissionId: prepId, commandId: "test" }), /refused/u);
        await closeConnection(first);

        const registerId = randomUUID();
        const lostRequestId = hostedNativeRequestId(registerId);
        await lose("register", async (transport) => {
            await transport.requestHostedRecovery({ operation: "prepare", submissionId: registerId, commandId: "test" });
            return transport.requestHostedRecovery({ operation: "register", submissionId: registerId, requestId: lostRequestId });
        });
        const foreign = await connect(foreignToken);
        assert.equal(await receipt(foreign, registerId), null);
        await assert.rejects(
            foreign.requestHostedRecovery({ operation: "register", submissionId: registerId, requestId: lostRequestId }),
            /refused/u
        );
        await foreign.requestHostedRecovery({ operation: "acknowledge", submissionId: registerId, commandId: "test" });
        await foreign.requestHostedRecovery({ operation: "reject", submissionId: registerId });
        await closeConnection(foreign);

        // A raw authenticated peer cannot append a foreign session selector:
        // the service itself validates the strict private request variant.
        const raw = createConnection(socketPath);
        t.after(() => {
            raw.destroy();
        });
        raw.setEncoding("utf8");
        await once(raw, "connect", { signal: AbortSignal.timeout(5000) });
        raw.write(JSON.stringify({ type: "autodev.commands.authenticate", version: 1, token: ownerToken }) + "\n");
        await once(raw, "data", { signal: AbortSignal.timeout(5000) });
        raw.write(
            JSON.stringify({
                jsonrpc: "2.0",
                id: COMMANDS_SERVICE_RECOVERY_ID_PREFIX + randomUUID(),
                method: COMMANDS_SERVICE_RECOVERY_METHOD,
                params: { operation: "recover", submissionId: registerId, commandId: "test", sessionId: ownerSession }
            }) + "\n"
        );
        const [denial] = await once(raw, "data", { signal: AbortSignal.timeout(5000) });
        assert.equal(JSON.parse(String(denial)).error?.code, -32_602);
        raw.destroy();
        await new Promise((resolve) => setTimeout(resolve, 25));

        const owner = await connect(ownerToken);
        assert.equal((await receipt(owner, registerId))?.notAdmitted, true);
        assert.equal(legacy.recoverHostedTask(registerId, "test"), null, "service receipts are not claimable through unscoped history");
        await assert.rejects(receipt(owner, registerId, "other"), /refused/u);
        assert.equal(existsSync(path.join(scope.workspace, "started")), false);

        const submissionId = randomUUID();
        const client = new Client({ name: "commands-hosted-recovery-test", version: "1.0.0" });
        await client.connect(owner);
        const tools = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
        assert.ok(tools.tools.some(({ name }) => name === "test"));
        assert.ok(tools.tools.every(({ name }) => !name.includes("hostedRecovery")));
        await assert.rejects(sendHostedFixtureTask(owner, lostRequestId), /refused/u);
        assert.equal(existsSync(path.join(scope.workspace, "started")), false);
        const rejectedId = randomUUID();
        await owner.requestHostedRecovery({ operation: "prepare", submissionId: rejectedId, commandId: "test" });
        await owner.requestHostedRecovery({ operation: "reject", submissionId: rejectedId });
        assert.equal((await receipt(owner, rejectedId))?.notAdmitted, true);

        const mismatchedId = randomUUID();
        await owner.requestHostedRecovery({ operation: "prepare", submissionId: mismatchedId, commandId: "other" });
        const mismatchedRequestId = hostedNativeRequestId(mismatchedId);
        await owner.requestHostedRecovery({ operation: "register", submissionId: mismatchedId, requestId: mismatchedRequestId });
        await assert.rejects(sendHostedFixtureTask(owner, mismatchedRequestId), /refused/u);
        await owner.requestHostedRecovery({ operation: "forget", requestId: mismatchedRequestId });
        assert.equal((await receipt(owner, mismatchedId, "other"))?.notAdmitted, true);
        assert.equal(existsSync(path.join(scope.workspace, "started")), false);

        // Only the exact newly prepared submission may own a native request ID.
        const requestId = hostedNativeRequestId(submissionId);
        await owner.requestHostedRecovery({ operation: "prepare", submissionId, commandId: "test" });
        await owner.requestHostedRecovery({ operation: "register", submissionId, requestId });
        await assert.rejects(owner.requestHostedRecovery({ operation: "register", submissionId, requestId }), /refused/u);
        const taskId = await sendHostedFixtureTask(owner, requestId);
        assert.equal(taskId, submissionId.replaceAll("-", ""));
        await client.close();
        await closeConnection(owner);

        // The old detached projection retains its admitted task until it
        // settles. A new active connection prepares a different submission
        // before that old projection closes.
        const continued = await connect(ownerToken);
        const continuedClient = new Client({ name: "commands-hosted-recovery-rejoin", version: "1.0.0" });
        await continuedClient.connect(continued);
        const pendingId = randomUUID();
        const pendingRequestId = hostedNativeRequestId(pendingId);
        await continued.requestHostedRecovery({ operation: "prepare", submissionId: pendingId, commandId: "test" });
        await continued.requestHostedRecovery({ operation: "register", submissionId: pendingId, requestId: pendingRequestId });
        writeFileSync(path.join(scope.workspace, "release"), "");
        const result = await continuedClient.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema);
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal((await receipt(continued, pendingId))?.admissionPending, true);
        await continued.requestHostedRecovery({ operation: "forget", requestId: pendingRequestId });
        assert.equal((await receipt(continued, pendingId))?.notAdmitted, true);
        assert.equal(result.structuredContent?.status, "succeeded");
        assert.equal(result.structuredContent?.cleanupVerified, true);
        const terminal = await receipt(continued, submissionId);
        const { _meta: relatedTask, ...nativeOutcome } = result;
        assert.deepEqual(relatedTask?.["io.modelcontextprotocol/related-task"], { taskId });
        assert.deepEqual(terminal?.result, nativeOutcome);
        assert.equal(readFileSync(path.join(scope.workspace, "started"), "utf8").trim().split("\n").length, 1);
        await continuedClient.close();
        await closeConnection(continued);

        await lose("acknowledge", (transport) => transport.requestHostedRecovery({ operation: "acknowledge", submissionId, commandId: "test" }));
        const rejoined = await connect(ownerToken);
        assert.deepEqual(await receipt(rejoined, submissionId), terminal);
        await rejoined.requestHostedRecovery({ operation: "acknowledge", submissionId, commandId: "test" });
        assert.deepEqual(await receipt(rejoined, submissionId), terminal);
        await assert.rejects(rejoined.requestHostedRecovery({ operation: "prepare", submissionId, commandId: "test" }), /refused/u);
        assert.equal(readFileSync(path.join(scope.workspace, "started"), "utf8").trim().split("\n").length, 1);
        async function awaitRevokedConnection(transport: CommandsServiceClientTransport, revoke: () => void): Promise<void> {
            const disconnected = Promise.withResolvers<void>();
            // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport uses a callback property.
            transport.onclose = disconnected.resolve;
            const timeout = setTimeout(() => disconnected.reject(new Error("Service grant monitor did not close the frontend.")), 4000);
            timeout.unref();
            try {
                revoke();
                // No traffic is sent after revocation: the service's own
                // grant monitor closes the connection and settles its preparation.
                await disconnected.promise;
            } finally {
                clearTimeout(timeout);
            }
        }
        async function prepareUnadmitted(transport: CommandsServiceClientTransport): Promise<string> {
            const id = randomUUID();
            await transport.requestHostedRecovery({ operation: "prepare", submissionId: id, commandId: "test" });
            await transport.requestHostedRecovery({ operation: "register", submissionId: id, requestId: hostedNativeRequestId(id) });
            return id;
        }
        async function proveNonAdmission(transport: CommandsServiceClientTransport, id: string): Promise<void> {
            const settled = await receipt(transport, id);
            assert.equal(settled?.notAdmitted, true);
            const outcome = commandResultSchema.parse(settled?.result?.structuredContent);
            assert.equal(outcome.status, "startup_failure");
            assert.equal(outcome.cleanupVerified, true);
            const renewedClient = new Client({ name: "commands-renewed-grant", version: "1.0.0" });
            await renewedClient.connect(transport);
            await assert.rejects(sendHostedFixtureTask(transport, hostedNativeRequestId(id)), /refused/u);
            await renewedClient.close();
            await closeConnection(transport);
        }

        const revokedId = await prepareUnadmitted(rejoined);
        await awaitRevokedConnection(rejoined, () => {
            currentGeneration = "fixture-renewed-generation";
            catalogueRevision = "d".repeat(64);
        });
        await assert.rejects(receipt(rejoined, revokedId), /unverified|refused/u);
        await assert.rejects(connect(ownerToken));
        assert.equal(await didWaitForProbe({ probe: async () => service.snapshot().retainedFrontends === 0, sleep }, 5000), true);
        const renewed = await connect(token(ownerSession));
        assert.deepEqual(await receipt(renewed, submissionId), terminal);
        await proveNonAdmission(renewed, revokedId);
        const renewedForeign = await connect(token("fedcba9876543210fedcba9876543210"));
        assert.equal(await receipt(renewedForeign, revokedId), null);
        await closeConnection(renewedForeign);

        const expiring = await connect(token(ownerSession, true, Date.now() + 1200));
        const expiredId = await prepareUnadmitted(expiring);
        // The same service monitor, not a post-expiry request, owns cleanup.
        await awaitRevokedConnection(expiring, () => {});
        await assert.rejects(receipt(expiring, expiredId), /unverified|refused/u);
        const fresh = await connect(token(ownerSession));
        await proveNonAdmission(fresh, expiredId);
        assert.equal(readFileSync(path.join(scope.workspace, "started"), "utf8").trim().split("\n").length, 1);

        // An actual change to the stable entitlement is different from a
        // catalogue revision. A currently valid grant for that new scope
        // cannot claim the original receipt.
        workspaceId = "fixture-relocated-project";
        const changedWorkspace = await connect(token(ownerSession));
        assert.equal(await receipt(changedWorkspace, submissionId), null);
        await closeConnection(changedWorkspace);
        workspaceId = scope.workspaceId;
        commandProfile = "fixture-different-profile";
        const changedProfile = await connect(token(ownerSession));
        assert.equal(await receipt(changedProfile, submissionId), null);
        await closeConnection(changedProfile);
        commandProfile = scope.commandProfile;

        // An old detached projection still owns a real physical command.
        // Even where the trusted fixture briefly recognizes both execution
        // generations, the same stable session cannot cross the fence until
        // that exact old owner has actually settled.
        rmSync(path.join(scope.workspace, "release"));
        const activeToken = token(ownerSession);
        const active = await connect(activeToken);
        const activeClient = new Client({ name: "commands-old-generation-active", version: "1.0.0" });
        await activeClient.connect(active);
        const activeId = await prepareUnadmitted(active);
        const activeTaskId = await sendHostedFixtureTask(active, hostedNativeRequestId(activeId));
        const starts = () => readFileSync(path.join(scope.workspace, "started"), "utf8").trim().split("\n").length;
        assert.equal(await didWaitForProbe({ probe: async () => starts() === 2, sleep }, 5000), true);
        await activeClient.close();
        await closeConnection(active);
        assert.equal(service.snapshot().activeTasks, 1);
        retiringGeneration = currentGeneration;
        currentGeneration = "fixture-new-fence";
        catalogueRevision = "f".repeat(64);
        const nextToken = token(ownerSession);
        await assert.rejects(connect(nextToken));
        assert.equal(service.snapshot().activeTasks, 1);
        assert.equal(starts(), 2);
        writeFileSync(path.join(scope.workspace, "release"), "");
        assert.equal(
            await didWaitForProbe(
                {
                    probe: async () => {
                        const state = service.snapshot();
                        return state.activeTasks === 0 && state.retainedFrontends === 0;
                    },
                    sleep
                },
                5000
            ),
            true
        );
        retiringGeneration = undefined;
        await assert.rejects(connect(activeToken));
        const next = await connect(nextToken);
        const nextClient = new Client({ name: "commands-new-generation-rejoin", version: "1.0.0" });
        await nextClient.connect(next);
        const prior = await receipt(next, activeId);
        const priorOutcome = commandResultSchema.parse(prior?.result?.structuredContent);
        assert.equal(priorOutcome.status, "succeeded");
        assert.equal(priorOutcome.cleanupVerified, true);
        assert.deepEqual(await receipt(next, submissionId), terminal);
        assert.equal(
            (await nextClient.request({ method: "tasks/result", params: { taskId: activeTaskId } }, CallToolResultSchema)).structuredContent?.status,
            "succeeded"
        );
        await assert.rejects(next.requestHostedRecovery({ operation: "prepare", submissionId: activeId, commandId: "test" }), /refused/u);
        await assert.rejects(sendHostedFixtureTask(next, hostedNativeRequestId(activeId)), /refused/u);
        assert.equal(starts(), 2);
        await nextClient.close();
        await closeConnection(next);
    }
);
