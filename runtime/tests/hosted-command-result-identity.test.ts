import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RELATED_TASK_META_KEY } from "@modelcontextprotocol/sdk/types.js";

import {
    commandNotAdmittedResult,
    createLocalHostedRecovery,
    DurableCommandTaskStore,
    observeCurrentOwnerStart
} from "../src/mcp/command-task-store.ts";
import { commandResultSchema } from "../src/mcp/commands-catalogue.ts";
import { type DurableHostedCommandEntry, HostedCommandIndex, isVerifiedHostedCommandSettlement } from "../src/mcp/hosted-command-index.ts";

function intent(): DurableHostedCommandEntry {
    return {
        key: "a".repeat(64),
        requestDigest: "b".repeat(64),
        owner: "external:fixture:session",
        toolName: "test",
        taskId: "",
        submissionId: randomUUID(),
        createdAt: Date.now() - 1000,
        expiresAt: Date.now() + 60_000,
        status: "creating"
    };
}

function result(executionId?: string) {
    return {
        content: [{ type: "text" as const, text: "fixture terminal outcome" }],
        structuredContent: {
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 1,
            stdout: "fixture stdout",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: true,
            settledAt: new Date().toISOString(),
            ...(executionId && { executionId })
        }
    };
}

const foreignExecution = "f".repeat(32);

test("a mismatched native result body cannot settle its hosted binding or receive a rewritten identity", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-result-identity-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = intent();
    index.upsert(original);
    const owner = new DurableCommandTaskStore({ directory: path.join(root.path, "tasks"), authorize: () => {} });
    const recovery = createLocalHostedRecovery(owner);
    owner.prepareHostedSubmission(original.submissionId!, "test");
    owner.registerHostedSubmission("pool:1", original.submissionId!);
    const task = await owner.createTask({ ttl: 60_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    const working = await index.reconcileNative(original, recovery);
    assert.equal(working.status, "working");
    if (working.status !== "working") throw new Error("Expected native registration.");
    const before = readFileSync(file, "utf8");
    const foreign = result(foreignExecution);
    await owner.storeTaskResult(task.taskId, "completed", foreign);
    let acknowledgements = 0;
    const observer = {
        ...recovery,
        acknowledgeHostedSettlement: async () => {
            acknowledgements++;
        }
    };
    for (const read of [index, new HostedCommandIndex(file)]) {
        assert.deepEqual(await read.reconcileNative(working.entry, observer), { status: "unavailable" });
        assert.equal(read.read().get(original.key)?.status, "working");
        assert.equal(read.read().get(original.key)?.settledResult, undefined);
    }
    assert.equal(acknowledgements, 0);
    assert.equal(readFileSync(file, "utf8"), before, "invalid terminal evidence must not alter or release this binding");
    assert.throws(() => index.settle(working.entry, { result: foreign }), /does not match the native execution/u);
    assert.throws(() => index.upsert(intent()), /already has a durable recovery record/u);
});

test("a verified prior result remains authoritative when a later native result names a different execution", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-result-identity-settled-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = intent();
    index.upsert(original);
    const taskId = original.submissionId!.replaceAll("-", "");
    const working = index.upsert({ ...original, taskId, status: "working" });
    const matching = result(taskId);
    const expiry = Date.now() + 60_000;
    const settled = index.settle(working, { result: matching, resultExpiresAt: expiry });
    const before = readFileSync(file, "utf8");
    let acknowledgements = 0;
    const recovered = await new HostedCommandIndex(file).reconcileNative(settled, {
        acknowledgeHostedSettlement: async () => {
            acknowledgements++;
        },
        recoverHostedTask: async () => ({
            task: {
                taskId,
                status: "completed",
                createdAt: new Date(working.createdAt).toISOString(),
                lastUpdatedAt: new Date().toISOString(),
                ttl: 60_000
            },
            result: result(foreignExecution),
            expiresAt: expiry
        })
    });
    assert.equal(recovered.status, "settled");
    if (recovered.status !== "settled") throw new Error("Missing prior settlement.");
    assert.deepEqual(recovered.result, matching);
    assert.equal(acknowledgements, 0);
    assert.equal(readFileSync(file, "utf8"), before);
});

test("preparation settlement cannot adopt a foreign explicit execution identity", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-preparation-result-identity-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original: DurableHostedCommandEntry = {
        ...intent(),
        status: "preparing",
        preparationOwner: { pid: process.pid, start: observeCurrentOwnerStart() }
    };
    index.upsert(original);
    const before = readFileSync(file, "utf8");
    const base = commandNotAdmittedResult(original.toolName, new Date().toISOString());
    const foreign = { ...base, structuredContent: { ...commandResultSchema.parse(base.structuredContent), executionId: foreignExecution } };
    assert.throws(() => index.settlePreparation(original, { result: foreign }), /Invalid hosted preparation settlement result/u);
    assert.equal(readFileSync(file, "utf8"), before);
    const valid = index.settlePreparation(original, { result: base });
    assert.equal(valid.notAdmitted, true);
});

test("a prior mismatched persisted result remains uncertain, never proven settled or reusable", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-invalid-legacy-result-"));
    const file = path.join(root.path, "index.json");
    const original = intent();
    const invalid = {
        ...original,
        taskId: original.submissionId!.replaceAll("-", ""),
        status: "settled",
        resultExpiresAt: Date.now() + 30_000,
        settledResult: result(foreignExecution)
    };
    writeFileSync(file, JSON.stringify([invalid]), { mode: 0o600 });
    const before = readFileSync(file, "utf8");
    const index = new HostedCommandIndex(file);
    const observed = index.read().get(original.key);
    assert.ok(observed);
    assert.equal(observed.uncertain, true);
    assert.equal(isVerifiedHostedCommandSettlement(observed), false);
    assert.equal(readFileSync(file, "utf8"), before, "read-only audit preserves original invalid evidence");
    assert.throws(() => index.upsert(intent()), /already has a durable recovery record/u);
});

test("a foreign related-task envelope cannot substitute a matching structured command identity", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-related-task-identity-"));
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    const original = intent();
    index.upsert(original);
    const taskId = original.submissionId!.replaceAll("-", "");
    const working = index.upsert({ ...original, taskId, status: "working" });
    const foreign = { ...result(taskId), _meta: { [RELATED_TASK_META_KEY]: { taskId: foreignExecution } } };
    assert.throws(() => index.settle(working, { result: foreign }), /does not match the native execution/u);
    assert.equal(index.read().get(original.key)?.status, "working");
    const matching = { ...result(taskId), _meta: { [RELATED_TASK_META_KEY]: { taskId } } };
    assert.deepEqual(index.settle(working, { result: matching }).settledResult, matching);
});
