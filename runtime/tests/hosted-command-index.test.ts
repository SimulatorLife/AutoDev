import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { hostedCommandRequestDigest, hostedCommandSubmissionIdentity } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { createLocalHostedRecovery, DurableCommandTaskStore, observeCurrentOwnerStart } from "../src/mcp/command-task-store.ts";
import { type DurableHostedCommandEntry, HostedCommandIndex } from "../src/mcp/hosted-command-index.ts";

function intent(key = "a".repeat(64)): DurableHostedCommandEntry {
    return {
        key,
        owner: "external:fixture:session",
        toolName: "test",
        taskId: "",
        submissionId: randomUUID(),
        createdAt: Date.now() - 20_000,
        expiresAt: Date.now() - 10_000,
        status: "creating"
    };
}

test("write-ahead submission survives a restart before task acknowledgement and cannot be overwritten", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-index-"));
    const file = path.join(root.path, "index.json");
    const original = intent();
    new HostedCommandIndex(file).upsert(original);
    const recovered = new HostedCommandIndex(file);
    assert.deepEqual(recovered.read().get(original.key), original);
    assert.throws(() => recovered.upsert(intent()), /already has a durable recovery record/u);
    assert.throws(() => recovered.upsert({ ...original, submissionId: randomUUID(), taskId: "foreign", status: "working" }), /identity changed/u);
    assert.deepEqual(recovered.read().get(original.key), original);
    const working = { ...original, taskId: "native-task", status: "working" as const };
    recovered.upsert(working);
    assert.deepEqual(new HostedCommandIndex(file).read().get(original.key), working);
    const result = { content: [{ type: "text", text: "retained result" }] };
    const originalSettlement = recovered.settle(working, result);
    const settled = new HostedCommandIndex(file);
    // A late creation or result acknowledgement must not roll terminal
    // evidence back, renew its TTL, or replace its recorded output.
    assert.deepEqual(settled.upsert(working), originalSettlement);
    assert.deepEqual(settled.settle(working, result), originalSettlement);
    assert.throws(() => settled.settle(working, { content: [{ type: "text", text: "conflict" }] }), /result changed/u);
    assert.throws(() => settled.settle({ ...working, owner: "foreign" }, result), /identity changed/u);
    assert.deepEqual(settled.read().get(original.key)?.settledResult, result);
    // Reading terminal results is non-destructive across gateway instances.
    assert.deepEqual(new HostedCommandIndex(file).read().get(original.key)?.settledResult, result);
    assert.equal(settled.read().get(original.key)?.status, "settled");
    assert.throws(() => settled.upsert(intent()), /already has a durable recovery record/u);
});

test("submission identity is scoped independently of canonical request content", () => {
    assert.equal(
        hostedCommandRequestDigest("owner", "test", { paths: ["tests/a.ts"], options: { b: 2, a: 1 } }),
        hostedCommandRequestDigest("owner", "test", { options: { a: 1, b: 2 }, paths: ["tests/a.ts"] })
    );
    assert.notEqual(hostedCommandRequestDigest("owner", "test", {}), hostedCommandRequestDigest("owner", "build", {}));
    assert.notEqual(hostedCommandRequestDigest("owner", "test", {}), hostedCommandRequestDigest("owner", "test", JSON.parse('{"__proto__":{}}')));
    assert.notEqual(hostedCommandSubmissionIdentity("owner", "key"), hostedCommandSubmissionIdentity("other", "key"));
    assert.notEqual(hostedCommandSubmissionIdentity("owner", "key"), hostedCommandSubmissionIdentity("owner", "new-key"));
});

test("explicit submission identity is scoped, immutable and distinct from a deliberate rerun", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-explicit-key-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = { ...intent(), requestDigest: "b".repeat(64) };
    const { key, requestDigest, owner, toolName } = original;
    assert.equal(index.lookupSubmission(key, requestDigest, owner, toolName), undefined);
    index.upsert(original);
    const taskId = original.submissionId!.replaceAll("-", "");
    const working = index.upsert({ ...original, taskId, status: "working" });
    const result = {
        content: [{ type: "text", text: "terminal result" }],
        structuredContent: { commandId: toolName, status: "succeeded", cleanupVerified: true }
    };
    index.settle(working, result);
    for (let retry = 0; retry < 2; retry++) {
        const recovered = new HostedCommandIndex(file).lookupSubmission(key, requestDigest, owner, toolName);
        assert.equal(recovered?.taskId, taskId);
        assert.deepEqual(recovered?.settledResult, result);
    }
    assert.throws(() => index.lookupSubmission(key, "c".repeat(64), owner, toolName), /different request/u);
    assert.throws(() => index.lookupSubmission(key, requestDigest, "foreign", toolName), /different request/u);
    assert.throws(() => index.lookupSubmission(key, requestDigest, owner, "build"), /different request/u);
    const newKey = "d".repeat(64);
    assert.equal(index.lookupSubmission(newKey, requestDigest, owner, toolName), undefined);
    index.upsert({ ...intent(newKey), requestDigest });
    assert.equal(index.read().size, 2);
});

test("pre-cutover durable records are adopted under the new key without launching another submission", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-key-migration-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = intent();
    index.upsert(original);
    const key = "b".repeat(64);
    const recovered = index.lookupSubmission(key, original.key, original.owner, original.toolName);
    assert.deepEqual(recovered, { ...original, key, requestDigest: original.key });
    const replacement = new HostedCommandIndex(file);
    assert.equal(replacement.read().has(original.key), false);
    assert.deepEqual(replacement.lookupSubmission(key, original.key, original.owner, original.toolName), recovered);
    assert.equal(replacement.read().size, 1);
});

test("expired verified results are collectible but unknown settlement cannot expire into permission to replay", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-expired-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = { ...intent(), requestDigest: "b".repeat(64), taskId: "task", status: "settled" as const };
    const result = { content: [{ type: "text", text: "unknown outcome" }], structuredContent: { status: "infrastructure_error" } };
    index.upsert({ ...original, settledResult: result });
    assert.deepEqual(index.lookupSubmission(original.key, original.requestDigest, original.owner, original.toolName)?.settledResult, result);
    const verified = {
        ...original,
        key: "c".repeat(64),
        settledResult: {
            ...result,
            structuredContent: {
                commandId: "test",
                status: "succeeded",
                exitCode: 0,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false,
                cleanupVerified: true
            }
        }
    };
    index.upsert(verified);
    assert.equal(index.read().has(verified.key), false);
    assert.equal(index.read().has(original.key), true);
});

test("an expired stale observer cannot reconcile a newer submission using the same key", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-stale-submission-"));
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    const original = intent();
    index.upsert({
        ...original,
        taskId: original.submissionId!.replaceAll("-", ""),
        status: "settled",
        settledResult: {
            content: [{ type: "text", text: "verified terminal" }],
            structuredContent: {
                commandId: "test",
                status: "succeeded",
                exitCode: 0,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false,
                cleanupVerified: true
            }
        }
    });
    const replacement = intent(original.key);
    index.upsert(replacement);
    assert.deepEqual(
        await index.reconcileNative(original, {
            recoverHostedTask: async () => assert.fail("stale observer cannot access a replacement"),
            acknowledgeHostedTask: async () => assert.fail("stale observer cannot acknowledge a replacement")
        }),
        { status: "unavailable" }
    );
    assert.deepEqual(index.read().get(original.key), replacement);
});

test("corrupt, empty and malformed hosted recovery evidence refuses admission without replacing the evidence", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-index-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    for (const contents of ["", "{broken", "{}", JSON.stringify([{ ...intent(), submissionId: undefined }])]) {
        writeFileSync(file, contents, { mode: 0o600 });
        assert.throws(() => index.upsert(intent()));
        assert.equal(readFileSync(file, "utf8"), contents);
    }
});

test("retention capacity cannot evict an older unresolved hosted submission", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-index-"));
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    const entries = Array.from({ length: 64 }, (_, number) => intent(number.toString(16).padStart(64, "0")));
    for (const entry of entries) index.upsert(entry);
    assert.throws(() => index.upsert(intent("f".repeat(64))), /retention capacity reached/u);
    assert.equal(index.read().size, 64);
    assert.deepEqual(index.read().get(entries[0]!.key), entries[0]);
});

test("native recovery reconciles a lost creation acknowledgement and completed result across independent gateway and task store instances", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-native-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const original = intent();
    const submissionId = original.submissionId!;
    const index = new HostedCommandIndex(file);
    index.upsert(original);
    const owner = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    assert.deepEqual(await index.reconcileNative(original, createLocalHostedRecovery(owner)), { status: "unavailable" });
    assert.equal(index.read().get(original.key)?.status, "creating");
    owner.prepareHostedSubmission(submissionId, "test");
    owner.registerHostedSubmission("pool:1", submissionId);
    const native = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    // Simulate losing the native creation response and restarting the observer.
    const replacement = new HostedCommandIndex(file);
    const observer = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const active = await replacement.reconcileNative(replacement.read().get(original.key)!, createLocalHostedRecovery(observer));
    assert.equal(active.status, "working");
    assert.equal(replacement.read().get(original.key)?.taskId, native.taskId);
    const result = {
        content: [{ type: "text", text: "only original execution" }],
        structuredContent: {
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 1,
            stdout: "original",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: true,
            settledAt: new Date().toISOString()
        }
    };
    await owner.storeTaskResult(native.taskId, "completed", result);
    const afterRestart = new HostedCommandIndex(file);
    // A terminal result committed by one observer is deliverable even when
    // the separate native retention acknowledgement fails. A stale observer
    // can retry storage transfer without re-registering or changing the task.
    const recovered = await afterRestart.reconcileNative(original, {
        recoverHostedTask: async (id, tool) => observer.recoverHostedTask(id, tool),
        acknowledgeHostedTask: async () => {
            throw new Error("injected acknowledgement failure");
        }
    });
    assert.equal(recovered.status, "settled");
    const recordFile = path.join(taskDirectory, native.taskId + ".json");
    assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).resultDeliveredAt, undefined);
    assert.deepEqual(await replacement.reconcileNative(original, createLocalHostedRecovery(observer)), recovered);
    assert.deepEqual(afterRestart.read().get(original.key)?.settledResult, result);
    assert.equal(afterRestart.read().get(original.key)?.taskId, native.taskId);
    const record = JSON.parse(readFileSync(path.join(taskDirectory, native.taskId + ".json"), "utf8"));
    assert.equal(typeof record.resultDeliveredAt, "number");
});

test("an admitted native task whose owner exited before acknowledgement is recovered as interrupted, never replayed", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-native-crash-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const original = intent();
    new HostedCommandIndex(file).upsert(original);
    const script = path.join(root.path, "backend.ts");
    const storeModule = path.resolve(import.meta.dirname, "../src/mcp/command-task-store.ts");
    writeFileSync(
        script,
        [
            `import { DurableCommandTaskStore } from ${JSON.stringify(storeModule)};`,
            "const store = new DurableCommandTaskStore({ directory: process.argv[2], authorize: () => {} });",
            "store.prepareHostedSubmission(process.argv[3], 'test');",
            "store.registerHostedSubmission('pool:1', process.argv[3]);",
            "await store.createTask({ ttl: 600_000 }, 'pool:1', { method: 'tools/call', params: { name: 'test' } });"
        ].join("\n")
    );
    const child = spawnSync(process.execPath, [script, taskDirectory, original.submissionId!], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const index = new HostedCommandIndex(file);
    const observer = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const recovered = await index.reconcileNative(index.read().get(original.key)!, createLocalHostedRecovery(observer));
    assert.equal(recovered.status, "settled");
    const result = index.read().get(original.key)?.settledResult;
    assert.equal(result?.isError, true);
    assert.match(JSON.stringify(result), /unknown.*not replayed/u);
    assert.equal((result?.structuredContent as { cleanupVerified?: boolean }).cleanupVerified, undefined);
});

test("live preparation is not confused with admitted execution and only its owner can reject it", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-preparation-"));
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    const directory = path.join(root.path, "tasks");
    const store = new DurableCommandTaskStore({ directory, authorize: () => {} });
    const observer = new DurableCommandTaskStore({ directory, authorize: () => {} });
    const start = observeCurrentOwnerStart();
    const preparation: DurableHostedCommandEntry = { ...intent(), status: "preparing", preparationOwner: { pid: process.pid, start } };
    const submissionId = preparation.submissionId!;
    index.upsert(preparation);
    assert.deepEqual(await index.reconcileNative(preparation, createLocalHostedRecovery(observer)), { status: "unavailable" });
    store.prepareHostedSubmission(submissionId, "test");
    assert.deepEqual(await index.reconcileNative(preparation, createLocalHostedRecovery(observer)), { status: "unavailable" });
    observer.rejectHostedSubmission(submissionId);
    assert.equal(observer.recoverHostedTask(submissionId, "test")?.admissionPending, true);
    const creating: DurableHostedCommandEntry = { ...preparation, status: "creating" };
    index.upsert(creating);
    assert.deepEqual(await index.reconcileNative(creating, createLocalHostedRecovery(observer)), { status: "unavailable" });
    store.registerHostedSubmission("pool:1", submissionId);
    store.forgetHostedSubmission("pool:1");
    const outcome = await index.reconcileNative(creating, createLocalHostedRecovery(observer));
    assert.equal(outcome.status, "settled");
    assert.partialDeepStrictEqual(index.read().get(preparation.key)?.settledResult?.structuredContent, {
        commandId: "test",
        status: "startup_failure",
        cleanupVerified: true,
        workspaceMayHaveChanged: false
    });
    assert.throws(() => store.registerHostedSubmission("pool:2", submissionId), /no owned pending reservation/u);
});

test("crashes at each pre-admission boundary produce affirmative no-start evidence without replay", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-preparation-crash-"));
    const script = path.join(root.path, "prepare.ts");
    const storeModule = path.resolve(import.meta.dirname, "../src/mcp/command-task-store.ts");
    const indexModule = path.resolve(import.meta.dirname, "../src/mcp/hosted-command-index.ts");
    writeFileSync(
        script,
        [
            `import { createLocalHostedRecovery, DurableCommandTaskStore, observeCurrentOwnerStart } from ${JSON.stringify(storeModule)};`,
            `import { HostedCommandIndex } from ${JSON.stringify(indexModule)};`,
            "const [file, directory, raw, phase] = process.argv.slice(2);",
            "const index = new HostedCommandIndex(file);",
            "const entry = { ...JSON.parse(raw), status: 'preparing', preparationOwner: { pid: process.pid, start: observeCurrentOwnerStart() } };",
            "index.upsert(entry);",
            "if (phase !== 'before-reservation') {",
            "  const store = new DurableCommandTaskStore({ directory, authorize: () => {} });",
            "  store.prepareHostedSubmission(entry.submissionId, 'test');",
            "  if (phase === 'after-forward-authorization') index.upsert({ ...entry, status: 'creating' });",
            "}",
            "process.kill(process.pid, 'SIGKILL');"
        ].join("\n")
    );
    for (const phase of ["before-reservation", "after-reservation", "after-forward-authorization"]) {
        const file = path.join(root.path, phase, "index.json");
        const taskDirectory = path.join(root.path, phase, "tasks");
        const original = intent();
        const child = spawnSync(process.execPath, [script, file, taskDirectory, JSON.stringify(original), phase], { encoding: "utf8" });
        assert.equal(child.signal, "SIGKILL", child.stderr);
        const index = new HostedCommandIndex(file);
        const observer = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
        const outcome = await index.reconcileNative(index.read().get(original.key)!, createLocalHostedRecovery(observer));
        assert.equal(outcome.status, "settled", phase);
        const recovered = index.read().get(original.key);
        assert.equal(recovered?.taskId, original.submissionId!.replaceAll("-", ""));
        assert.partialDeepStrictEqual(recovered?.settledResult?.structuredContent, {
            commandId: "test",
            status: "startup_failure",
            cleanupVerified: true,
            workspaceMayHaveChanged: false
        });
        assert.match(JSON.stringify(recovered?.settledResult), /no command was started/u);
    }
});

test("a terminal native status without a verified result never authorizes hosted settlement or acknowledgement", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-missing-result-"));
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    const original = intent();
    const submissionId = original.submissionId!;
    index.upsert(original);
    const owner = new DurableCommandTaskStore({ directory: path.join(root.path, "tasks"), authorize: () => {} });
    owner.prepareHostedSubmission(submissionId, "test");
    owner.registerHostedSubmission("pool:1", submissionId);
    const task = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    assert.equal((await index.reconcileNative(original, createLocalHostedRecovery(owner))).status, "working");
    // No cancellation handler exists in this fixture, so there is no
    // independently verified cleanup receipt to transfer.
    await owner.updateTaskStatus(task.taskId, "cancelled");
    const record = index.read().get(original.key)!;
    assert.equal((await index.reconcileNative(record, createLocalHostedRecovery(owner))).status, "unavailable");
    assert.equal(index.read().get(original.key)?.status, "working");
    const native = JSON.parse(readFileSync(path.join(root.path, "tasks", task.taskId + ".json"), "utf8"));
    assert.equal(native.resultDeliveredAt, undefined);
});

test("lost cancellation acknowledgement recovers the original verified terminal receipt without replay", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-cancellation-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const original = intent();
    const submissionId = original.submissionId!;
    const index = new HostedCommandIndex(file);
    index.upsert(original);
    const gate = Promise.withResolvers<void>();
    let cancellations = 0;
    const owner = new DurableCommandTaskStore({
        directory: taskDirectory,
        authorize: () => {},
        cancel: async () => {
            cancellations += 1;
            await gate.promise;
        }
    });
    owner.prepareHostedSubmission(submissionId, "test");
    owner.registerHostedSubmission("pool:1", submissionId);
    const task = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    const cancellation = owner.updateTaskStatus(task.taskId, "cancelled");
    const observer = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const replacement = new HostedCommandIndex(file);
    assert.equal((await replacement.reconcileNative(original, createLocalHostedRecovery(observer))).status, "working");
    assert.equal(observer.recoverHostedTask(submissionId, "test")?.result, undefined);
    gate.resolve();
    await cancellation;
    const terminal = observer.recoverHostedTask(submissionId, "test");
    assert.equal(terminal?.task.status, "cancelled");
    assert.partialDeepStrictEqual(terminal?.result?.structuredContent, {
        commandId: "test",
        status: "cancelled",
        cleanupVerified: true,
        settledAt: terminal?.task.lastUpdatedAt
    });
    const recovered = await replacement.reconcileNative(replacement.read().get(original.key)!, createLocalHostedRecovery(observer));
    assert.equal(recovered.status, "settled");
    const durable = new HostedCommandIndex(file);
    assert.deepEqual(durable.read().get(original.key)?.settledResult, terminal?.result);
    assert.equal((await durable.reconcileNative(durable.read().get(original.key)!, createLocalHostedRecovery(observer))).status, "settled");
    assert.throws(() => durable.upsert(intent()), /already has a durable recovery record/u);
    assert.equal(cancellations, 1);
});

test("a proven result that outlives its window leaves the submission bound, so a repeated key is not a new run", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-expired-binding-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const now = Date.now();
    const settled: DurableHostedCommandEntry = {
        key: "a".repeat(64),
        requestDigest: "b".repeat(64),
        owner: "external:fixture:session",
        toolName: "test",
        taskId: "native-task",
        submissionId: randomUUID(),
        createdAt: now - 60_000,
        // The binding outlives the result it carried.
        expiresAt: now + 3_600_000,
        resultExpiresAt: now - 1000,
        status: "settled",
        settledResult: {
            content: [{ type: "text", text: "terminal result" }],
            structuredContent: {
                commandId: "test",
                status: "succeeded",
                exitCode: 0,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false,
                cleanupVerified: true
            }
        }
    };
    index.upsert(settled);
    const retained = index.read().get(settled.key);
    assert.equal(retained?.status, "settled");
    assert.equal(retained?.settledResult, undefined);
    // The submission key still resolves to the original submission.
    assert.equal(index.lookupSubmission(settled.key, settled.requestDigest!, settled.owner, settled.toolName)?.key, settled.key);
    // A different request under the same key conflicts instead of running again.
    assert.throws(() => index.lookupSubmission(settled.key, "c".repeat(64), settled.owner, settled.toolName), /different request/u);
    // A deliberate new run still uses a new key.
    assert.equal(index.lookupSubmission("d".repeat(64), settled.requestDigest!, settled.owner, settled.toolName), undefined);
});

test("an uncertain settlement survives its result window instead of expiring into permission to replay", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-uncertain-result-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const now = Date.now();
    const uncertain: DurableHostedCommandEntry = {
        key: "a".repeat(64),
        requestDigest: "b".repeat(64),
        owner: "external:fixture:session",
        toolName: "test",
        taskId: "native-task",
        submissionId: randomUUID(),
        createdAt: now - 60_000,
        expiresAt: now + 3_600_000,
        resultExpiresAt: now - 1000,
        status: "settled",
        settledResult: {
            content: [{ type: "text", text: "unknown outcome" }],
            structuredContent: { status: "infrastructure_error" }
        }
    };
    index.upsert(uncertain);
    const retained = index.read().get(uncertain.key);
    assert.deepEqual(retained?.settledResult, uncertain.settledResult);
    assert.equal(index.lookupSubmission(uncertain.key, uncertain.requestDigest!, uncertain.owner, uncertain.toolName)?.key, uncertain.key);
});

test("an expired proven result is recovered from the native task store under the same submission", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-expired-recovery-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const index = new HostedCommandIndex(file);
    const owner = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const now = Date.now();
    const submissionId = randomUUID();
    owner.prepareHostedSubmission(submissionId, "test");
    owner.registerHostedSubmission("pool:1", submissionId);
    const native = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    const result = {
        content: [{ type: "text", text: "only original execution" }],
        structuredContent: {
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 1,
            stdout: "original",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: true,
            settledAt: new Date().toISOString()
        }
    };
    await owner.storeTaskResult(native.taskId, "completed", result);
    const settled: DurableHostedCommandEntry = {
        key: "a".repeat(64),
        requestDigest: "b".repeat(64),
        owner: "external:fixture:session",
        toolName: "test",
        taskId: native.taskId,
        submissionId,
        createdAt: now - 60_000,
        expiresAt: now + 3_600_000,
        resultExpiresAt: now - 1000,
        status: "settled",
        settledResult: result
    };
    index.upsert(settled);
    assert.equal(index.read().get(settled.key)?.settledResult, undefined);
    // The native store still holds the outcome: recovering it runs nothing.
    const recovered = await index.reconcileNative(index.read().get(settled.key)!, createLocalHostedRecovery(owner));
    assert.equal(recovered.status, "settled");
    assert.deepEqual(recovered.entry.settledResult, result);
});

test("retention capacity yields an expired result binding before an unresolved submission", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-capacity-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const now = Date.now();
    const expired: DurableHostedCommandEntry = {
        ...intent("a".repeat(64)),
        requestDigest: "b".repeat(64),
        taskId: "native-task",
        status: "settled",
        expiresAt: now + 3_600_000,
        resultExpiresAt: now - 1000,
        settledResult: {
            content: [{ type: "text", text: "terminal result" }],
            structuredContent: {
                commandId: "test",
                status: "succeeded",
                exitCode: 0,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false,
                cleanupVerified: true
            }
        }
    };
    index.upsert(expired);
    const unresolved = Array.from({ length: 63 }, (_, number) => intent(number.toString(16).padStart(64, "0")));
    for (const entry of unresolved) index.upsert(entry);
    assert.equal(index.read().size, 64);
    // The index is full: the binding whose result already expired yields its
    // place, and no unresolved submission is evicted.
    index.upsert(intent("f".repeat(64)));
    const retained = index.read();
    assert.equal(retained.size, 64);
    assert.equal(retained.has(expired.key), false);
    assert.equal(retained.has("f".repeat(64)), true);
    for (const entry of unresolved) assert.equal(retained.has(entry.key), true);
});

test("a delayed native observation cannot overwrite concurrent exact settlement or block receipt delivery on its acknowledgement", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-delayed-recovery-"));
    const original = intent();
    const submissionId = original.submissionId!;
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    index.upsert(original);
    const store = new DurableCommandTaskStore({ directory: path.join(root.path, "tasks"), authorize() {} });
    const recovery = createLocalHostedRecovery(store);
    store.prepareHostedSubmission(submissionId, "test");
    store.registerHostedSubmission("pool:1", submissionId);
    const task = await store.createTask({ ttl: 60_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    const working = await recovery.recoverHostedTask(submissionId, "test");
    assert.ok(working);
    const paused = Promise.withResolvers<typeof working>();
    const old = index.reconcileNative(original, {
        recoverHostedTask: () => paused.promise,
        acknowledgeHostedTask: async () => assert.fail("stale working observation cannot acknowledge settlement")
    });
    const result = {
        content: [{ type: "text", text: "verified terminal" }],
        structuredContent: {
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 1,
            stdout: "once",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: true
        }
    };
    await store.storeTaskResult(task.taskId, "completed", result);
    const ack = Promise.withResolvers<void>();
    const ackEntered = Promise.withResolvers<void>();
    const settled = await index.reconcileNative(original, {
        recoverHostedTask: recovery.recoverHostedTask,
        async acknowledgeHostedTask() {
            ackEntered.resolve();
            await ack.promise;
        }
    });
    assert.equal(settled.status, "settled");
    assert.deepEqual(settled.entry.settledResult, result);
    await ackEntered.promise;
    // The actual index already holds the result while the storage transfer
    // acknowledgement is deliberately blocked. A stale working read must
    // return the current exact settlement, not roll it back.
    paused.resolve(working);
    assert.deepEqual(await old, settled);
    ack.reject(new Error("lost acknowledgement"));
    assert.deepEqual(index.read().get(original.key)?.settledResult, result);
});
