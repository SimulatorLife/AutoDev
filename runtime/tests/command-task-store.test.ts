/**
The Commands backend's durable task store.

The store keeps the task lifecycle in the Runtime's private run directory, so
a backend that ends leaves a record behind. These tests prove what that
record is allowed to say: an interrupted task is failed, never completed, and
a finished task keeps its result.
*/
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { DurableCommandTaskStore, hostedNativeRequestId, observeCurrentOwnerStart } from "../src/mcp/command-task-store.ts";
import { commandResultSchema } from "../src/mcp/commands-catalogue.ts";

const STORE = new URL("../src/mcp/command-task-store.ts", import.meta.url).href;

const request = {
    method: "tools/call",
    params: { name: "test", arguments: {} }
};

/**
A private directory for one scope's task records.
*/
function directoryFixture(): string {
    return mkdtempSync(path.join(tmpdir(), "autodev-command-tasks-"));
}

test("the task store isolates explicit and absent transport sessions", async () => {
    const directory = directoryFixture();
    const store = new DurableCommandTaskStore({ directory, authorize: () => {} });
    try {
        const stdio = await store.createTask({ ttl: 10_000 }, 1, request);
        const explicit = await store.createTask({ ttl: 10_000 }, 2, request, "stdio");
        assert.equal((await store.getTask(stdio.taskId))?.taskId, stdio.taskId);
        assert.equal(await store.getTask(stdio.taskId, "stdio"), null);
        assert.equal(await store.getTask(explicit.taskId), null);
        assert.equal(await store.getTask(explicit.taskId, "other"), null);
        assert.deepEqual(
            (await store.listTasks()).tasks.map((task) => task.taskId),
            [stdio.taskId]
        );
        assert.deepEqual(
            (await store.listTasks(undefined, "stdio")).tasks.map((task) => task.taskId),
            [explicit.taskId]
        );
        const result = { content: [{ type: "text", text: "fixture" }] };
        await assert.rejects(store.storeTaskResult(explicit.taskId, "completed", result), /not found/u);
        await assert.rejects(store.updateTaskStatus(explicit.taskId, "cancelled"), /not found/u);
        assert.equal((await store.getTask(explicit.taskId, "stdio"))?.status, "working");
        await store.storeTaskResult(explicit.taskId, "completed", result, "stdio");
        await assert.rejects(store.getTaskResult(explicit.taskId), /not found/u);
        assert.deepEqual(await store.getTaskResult(explicit.taskId, "stdio"), result);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("only explicit task augmentation detaches execution from the request, including an empty task object", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({ directory, authorize: () => {} });
        const synchronous = await store.createTask({ ttl: 600_000 }, 1, request);
        const explicit = await store.createTask({ ttl: 600_000 }, 2, { ...request, params: { ...request.params, task: {} } });
        assert.equal(store.isDetachedTask(synchronous.taskId), false);
        assert.equal(store.isDetachedTask(explicit.taskId), true);
        const submissionId = randomUUID();
        store.prepareHostedSubmission(submissionId, "test");
        store.registerHostedSubmission(3, submissionId);
        const hosted = await store.createTask({ ttl: 600_000 }, 3, request);
        assert.equal(store.isDetachedTask(hosted.taskId), true);
        const sibling = new DurableCommandTaskStore({ directory, authorize: () => {} });
        assert.throws(() => sibling.isDetachedTask(explicit.taskId), /another backend/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a finished task keeps its result when the backend that ran it is gone", async () => {
    const directory = directoryFixture();
    try {
        const result = { content: [{ type: "text", text: "durable" }] };
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        const task = await store.createTask({ ttl: 600_000 }, 1, request);
        await store.updateTaskStatus(task.taskId, "working", "Following an equivalent in-flight command.");
        assert.equal((await store.getTask(task.taskId))?.statusMessage, "Following an equivalent in-flight command.");
        await store.storeTaskResult(task.taskId, "completed", result);
        // A later backend reads the record the earlier one left behind.
        const later = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        assert.equal((await later.getTask(task.taskId))?.status, "completed");
        assert.equal((await later.getTask(task.taskId))?.statusMessage, "Command completed.");
        assert.deepEqual(await later.getTaskResult(task.taskId), result);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a task whose backend ended is failed, never completed, and is not replayed", async () => {
    const directory = directoryFixture();
    try {
        // A backend that creates a task and then ends, exactly as a killed
        // Commands process does.
        const script = path.join(directory, "backend.ts");
        writeFileSync(
            script,
            [
                `import { DurableCommandTaskStore, hostedNativeRequestId } from ${JSON.stringify(STORE)};`,
                `const store = new DurableCommandTaskStore({ directory: process.argv[2], authorize: () => {} });`,
                `const task = await store.createTask({ ttl: 600_000 }, 1, { method: "tools/call", params: {} });`,
                `process.stdout.write(task.taskId);`
            ].join("\n"),
            "utf8"
        );
        const created = spawnSync(process.execPath, [script, directory], {
            encoding: "utf8"
        });
        assert.equal(created.status, 0, created.stderr);
        const taskId = created.stdout.trim();
        assert.match(taskId, /^[a-f0-9]{32}$/u);

        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        const reconciled = await store.getTask(taskId);
        assert.equal(reconciled?.status, "failed");
        assert.match(reconciled?.statusMessage ?? "", /backend process ended/u);
        // The outcome of an interrupted command is unknown, and is reported as
        // unknown rather than reconstructed.
        const result = await store.getTaskResult(taskId);
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /unknown/u);
        assert.match(JSON.stringify(result.content), /not replayed/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a partial record a dead backend left behind is removed, a live writer's is kept", () => {
    const directory = directoryFixture();
    try {
        // A process that has exited: its pid names no live writer.
        const exited = spawnSync(process.execPath, ["-e", ""]);
        assert.equal(exited.status, 0);
        const taskId = "a".repeat(32);
        const abandoned = `${taskId}.json.${exited.pid}.0.tmp`;
        const inFlight = `${taskId}.json.${process.pid}.0.tmp`;
        for (const entry of [abandoned, inFlight]) {
            writeFileSync(path.join(directory, entry), '{"result":"private output"}', {
                mode: 0o600
            });
        }
        new DurableCommandTaskStore({ directory, authorize: () => {} });
        const remaining = readdirSync(directory);
        assert.equal(remaining.includes(abandoned), false);
        assert.equal(remaining.includes(inFlight), true);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a live backend's task is not reconciled by a sibling backend", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        const task = await store.createTask({ ttl: 600_000 }, 1, request);
        const sibling = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        assert.equal((await sibling.getTask(task.taskId))?.status, "working");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a surviving backend reconciles tasks after their live sibling dies without restarting", { timeout: 10_000 }, async () => {
    const directory = directoryFixture();
    const script = path.join(directory, "backend.ts");
    writeFileSync(
        script,
        [
            `import { DurableCommandTaskStore, hostedNativeRequestId } from ${JSON.stringify(STORE)};`,
            "const store = new DurableCommandTaskStore({ directory: process.argv[2], authorize: () => {} });",
            'const request = { method: "tools/call", params: { name: "test" } };',
            'const first = await store.createTask({ ttl: 600_000 }, 1, request, "owner");',
            'const second = await store.createTask({ ttl: 600_000 }, 2, request, "owner");',
            "process.send([first.taskId, second.taskId]);",
            "setInterval(() => {}, 1000);"
        ].join("\n"),
        "utf8"
    );
    const child = fork(script, [directory], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    try {
        const prematureExit = async (): Promise<never> => {
            const [code, signal] = await exited;
            throw new Error(`Backend exited before task creation: ${code ?? signal}`);
        };
        const [message] = await Promise.race([once(child, "message"), prematureExit()]);
        const [firstId, secondId] = message as [string, string];
        const sibling = new DurableCommandTaskStore({ directory, authorize: () => {} });
        assert.equal((await sibling.getTask(firstId, "owner"))?.status, "working");
        assert.equal((await sibling.getTask(secondId, "owner"))?.status, "working");
        child.kill("SIGKILL");
        await exited;

        assert.equal(await sibling.getTask(firstId, "other"), null);
        assert.equal((await sibling.getTask(firstId, "owner"))?.status, "failed");
        const listed = await sibling.listTasks(undefined, "owner");
        assert.equal(listed.tasks.length, 2);
        assert.ok(listed.tasks.every((task) => task.status === "failed"));
        const result = await sibling.getTaskResult(secondId, "owner");
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /unknown.*not replayed/u);
        assert.deepEqual(await sibling.getTaskResult(secondId, "owner"), result);
        const reopened = new DurableCommandTaskStore({ directory, authorize: () => {} });
        assert.deepEqual(await reopened.getTaskResult(secondId, "owner"), result);
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
        rmSync(directory, { recursive: true, force: true });
    }
});

test("[host] a reused PID does not keep a prior command task working", async (t) => {
    const directory = directoryFixture();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const owner = new DurableCommandTaskStore({ directory, authorize: () => {} });
    const live = await owner.createTask({ ttl: 600_000 }, 1, request);
    const reused = await owner.createTask({ ttl: 600_000 }, 2, request);
    const recordFile = path.join(directory, `${reused.taskId}.json`);
    const record = JSON.parse(readFileSync(recordFile, "utf8")) as Record<string, unknown>;
    assert.equal(record.ownerPid, process.pid);
    assert.equal(typeof record.ownerStart, "string", "the native host must observe process identity");
    // Model a durable record from a predecessor whose PID has been reused
    // by the current live process. Preserve the PID, change only its start.
    writeFileSync(recordFile, JSON.stringify({ ...record, ownerStart: "Mon Jan  1 00:00:00 2001" }), { mode: 0o600 });
    const observer = new DurableCommandTaskStore({ directory, authorize: () => {} });
    assert.equal((await observer.getTask(live.taskId))?.status, "working");
    assert.equal((await observer.getTask(reused.taskId))?.status, "failed");
    assert.match(JSON.stringify((await observer.getTaskResult(reused.taskId)).content), /unknown.*not replayed/u);
});

test("[host] a trusted service process capture persists observed identity without inventing an unavailable start", async (t) => {
    const directory = directoryFixture();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const observed = observeCurrentOwnerStart();
    assert.ok(observed, "the native test host must observe its current process identity");
    const owner = new DurableCommandTaskStore({ directory, ownerStart: observed, authorize: () => {} });
    const first = await owner.createTask({ ttl: 600_000 }, 1, request);
    const observedRecord = JSON.parse(readFileSync(path.join(directory, `${first.taskId}.json`), "utf8"));
    assert.partialDeepStrictEqual(observedRecord, { ownerPid: process.pid, ownerStart: observed });
    const unavailable = new DurableCommandTaskStore({ directory, ownerStart: null, authorize: () => {} });
    const second = await unavailable.createTask({ ttl: 600_000 }, 2, request);
    const record = JSON.parse(readFileSync(path.join(directory, `${second.taskId}.json`), "utf8"));
    assert.equal(record.ownerPid, process.pid);
    assert.equal("ownerStart" in record, false, "unknown identity must remain unknown");
    assert.equal((await unavailable.getTask(first.taskId))?.status, "working", "unavailable capture cannot revoke another live task");
    assert.equal((await owner.getTask(second.taskId))?.status, "working", "missing prior identity cannot establish owner death");
});

test("task IDs cannot address another scope or escape the task directory", async () => {
    const root = directoryFixture();
    const directory = path.join(root, "tasks");
    const siblingDirectory = path.join(root, "sibling");
    try {
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        const sibling = new DurableCommandTaskStore({
            directory: siblingDirectory,
            authorize: () => {}
        });
        const task = await sibling.createTask({ ttl: 600_000 }, 1, request);
        const traversal = `../sibling/${task.taskId}`;
        assert.equal(await store.getTask(traversal), null);
        await assert.rejects(store.getTaskResult(traversal), /not found/u);
        await assert.rejects(store.updateTaskStatus(traversal, "cancelled"), /not found/u);
        store.interrupt(traversal, "not authorized");
        assert.equal((await sibling.getTask(task.taskId))?.status, "working");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a sibling backend may read a task but cannot mutate its lifecycle", async () => {
    const directory = directoryFixture();
    try {
        const owner = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        const task = await owner.createTask({ ttl: 600_000 }, 1, request);
        const sibling = new DurableCommandTaskStore({
            directory,
            authorize: () => {},
            cancel: async () => assert.fail("a sibling cannot cancel the owner")
        });
        assert.equal((await sibling.getTask(task.taskId))?.status, "working");
        await assert.rejects(sibling.updateTaskStatus(task.taskId, "cancelled"), /another backend/u);
        await assert.rejects(sibling.storeTaskResult(task.taskId, "completed", { content: [] }), /another backend/u);
        sibling.interrupt(task.taskId, "not the owner");
        assert.equal((await owner.getTask(task.taskId))?.status, "working");
        await owner.storeTaskResult(task.taskId, "completed", { content: [] });
        assert.equal((await sibling.getTask(task.taskId))?.status, "completed");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("cancellation cannot overwrite a terminal result published during cleanup", async () => {
    const directory = directoryFixture();
    try {
        const gate = Promise.withResolvers<void>();
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {},
            cancel: () => gate.promise
        });
        const task = await store.createTask({ ttl: 600_000 }, 1, request);
        const cancellation = store.updateTaskStatus(task.taskId, "cancelled");
        const rejected = assert.rejects(cancellation, /terminal status/u);
        store.interrupt(task.taskId, "Cleanup uncertain.");
        gate.resolve();
        await rejected;
        assert.equal((await store.getTask(task.taskId))?.status, "failed");
        assert.equal((await store.getTaskResult(task.taskId)).isError, true);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the task store is bounded by count and by retention", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {},
            maxTasks: 2
        });
        // A record that outlives its retention window is dropped, not kept.
        const expiring = await store.createTask({ ttl: 1 }, 1, request);
        await delay(20);
        assert.equal(await store.getTask(expiring.taskId), null);
        assert.deepEqual(
            readdirSync(directory).filter((entry) => entry.endsWith(".json")),
            []
        );
        await store.createTask({ ttl: 600_000 }, 2, request);
        await store.createTask({ ttl: 600_000 }, 3, request);
        await assert.rejects(store.createTask({ ttl: 600_000 }, 4, request), /retention limit/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("an interrupted command is recorded as failed with an unknown outcome", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        const task = await store.createTask({ ttl: 600_000 }, 1, request);
        store.interrupt(task.taskId, "The command was interrupted when the backend closed.");
        const interrupted = await store.getTask(task.taskId);
        assert.equal(interrupted?.status, "failed");
        assert.match(interrupted?.statusMessage ?? "", /interrupted/u);
        const result = await store.getTaskResult(task.taskId);
        assert.equal(result.isError, true);
        // A terminal task cannot be completed afterwards.
        await assert.rejects(
            store.storeTaskResult(task.taskId, "completed", {
                content: [{ type: "text", text: "late" }]
            }),
            /terminal status/u
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the task store refuses every operation once the grant is revoked", async () => {
    const directory = directoryFixture();
    try {
        let isAuthorized = true;
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {
                if (!isAuthorized) throw new Error("Command execution grant is unavailable or revoked.");
            }
        });
        const task = await store.createTask({ ttl: 600_000 }, 1, request);
        isAuthorized = false;
        await assert.rejects(store.getTask(task.taskId), /revoked/u);
        await assert.rejects(store.listTasks(), /revoked/u);
        await assert.rejects(store.createTask({ ttl: 600_000 }, 2, request), /revoked/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("the task store's records are private to their scope", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {}
        });
        await store.createTask({ ttl: 600_000 }, 1, request);
        const files = readdirSync(directory);
        assert.equal(files.length, 1);
        assert.ok(files[0]?.endsWith(".json"));
        const recordFile = path.join(directory, files[0]!);
        assert.ok(existsSync(recordFile));
        const stat = statSync(recordFile);
        assert.ok(stat.isFile());
        assert.equal(stat.nlink, 1);
        // Windows reports synthesized POSIX modes; ACL qualification is separate.
        if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("delivered terminal records are evicted before rejecting new tasks while active and uncollected tasks are kept", async () => {
    const directory = directoryFixture();
    try {
        const notifications: Array<{ taskId: string; status: string }> = [];
        const store = new DurableCommandTaskStore({
            directory,
            authorize: () => {},
            maxTasks: 2,
            onStatusChange: (task) => {
                notifications.push({ taskId: task.taskId, status: task.status });
            }
        });
        const first = await store.createTask({ ttl: 600_000 }, 1, {
            method: "tools/call",
            params: { name: "git_status", arguments: {} }
        });
        await store.storeTaskResult(first.taskId, "completed", {
            content: [{ type: "text", text: "clean" }]
        });
        // Uncollected terminal task still occupies capacity against new tasks.
        const second = await store.createTask({ ttl: 600_000 }, 2, {
            method: "tools/call",
            params: { name: "typecheck", arguments: {} }
        });
        await assert.rejects(
            store.createTask({ ttl: 600_000 }, 3, {
                method: "tools/call",
                params: { name: "git_status", arguments: {} }
            }),
            /retention limit/u
        );
        // Once the first terminal result is delivered, a new task evicts it cleanly.
        await store.getTaskResult(first.taskId);
        const third = await store.createTask({ ttl: 600_000 }, 3, {
            method: "tools/call",
            params: { name: "git_status", arguments: {} }
        });
        assert.equal(await store.getTask(first.taskId), null);
        assert.equal((await store.getTask(second.taskId))?.status, "working");
        assert.equal((await store.getTask(third.taskId))?.status, "working");

        // Interrupt emits status change and writes valid commandResultSchema structuredContent.
        store.interrupt(second.taskId, "Interrupted during backend shutdown.");
        assert.ok(notifications.some((entry) => entry.taskId === second.taskId && entry.status === "failed"));
        const interrupted = (await store.getTaskResult(second.taskId)) as { structuredContent?: unknown };
        const parsed = commandResultSchema.parse(interrupted.structuredContent);
        assert.equal(parsed.commandId, "typecheck");
        assert.equal(parsed.status, "infrastructure_error");
        assert.match(parsed.stderr, /interrupted before it produced a result/u);
        assert.equal((await store.getTask(second.taskId))?.statusMessage, "Interrupted during backend shutdown.");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a hosted submission recovers the same native task and evicts its delivered terminal record when capacity is needed", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({ directory, authorize: () => {}, maxTasks: 1 });
        const submissionId = randomUUID();
        store.prepareHostedSubmission(submissionId, "test");
        store.registerHostedSubmission("pool:1", submissionId);
        const task = await store.createTask({ ttl: 600_000 }, "pool:1", request);
        assert.equal(task.taskId, submissionId.replaceAll("-", ""));
        const replacement = new DurableCommandTaskStore({ directory, authorize: () => {}, maxTasks: 1 });
        assert.equal(replacement.recoverHostedTask(submissionId, "test")?.task.status, "working");
        assert.throws(() => replacement.recoverHostedTask(submissionId, "git_status"), /identity mismatch/u);
        assert.throws(() => replacement.prepareHostedSubmission(submissionId, "test"), /already registered/u);
        assert.throws(() => replacement.registerHostedSubmission("pool:2", submissionId), /no owned pending reservation/u);
        const result = { content: [{ type: "text", text: "original native result" }] };
        await store.storeTaskResult(task.taskId, "completed", result);
        assert.deepEqual(replacement.recoverHostedTask(submissionId, "test")?.result, result);
        // Uncollected terminal task still occupies capacity against new tasks.
        await assert.rejects(replacement.createTask({ ttl: 1000 }, "pool:3", request), /retention limit/u);
        // Once the native task result is delivered, capacity may evict it cleanly.
        assert.deepEqual(await store.getTaskResult(task.taskId), result);
        const next = await replacement.createTask({ ttl: 1000 }, "pool:4", request);
        assert.notEqual(next.taskId, task.taskId);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("expired hosted native results remain identified without disclosing their output", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({ directory, authorize: () => {} });
        const submissionId = randomUUID();
        store.prepareHostedSubmission(submissionId, "test");
        store.registerHostedSubmission("pool:1", submissionId);
        const task = await store.createTask({ ttl: 600_000 }, "pool:1", request);
        const result = { content: [{ type: "text", text: "retained output" }] };
        await store.storeTaskResult(task.taskId, "completed", result);

        const file = path.join(directory, task.taskId + ".json");
        const expiresAt = Date.now() - 1;
        const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        record.expiresAt = expiresAt;
        writeFileSync(file, JSON.stringify(record), { mode: 0o600 });

        const receipt = store.recoverHostedTask(submissionId, "test");
        assert.equal(receipt?.task.taskId, task.taskId);
        assert.equal(receipt?.task.status, "completed");
        assert.equal(receipt?.expired, true);
        assert.equal(receipt?.expiresAt, expiresAt);
        assert.equal(receipt?.result, undefined);
        await assert.rejects(store.getTaskResult(task.taskId), /result expired at/u);
        await assert.rejects(store.getTaskResult(task.taskId, "foreign"), /not found/u);

        const activeSubmissionId = randomUUID();
        store.prepareHostedSubmission(activeSubmissionId, "test");
        store.registerHostedSubmission("pool:2", activeSubmissionId);
        const active = await store.createTask({ ttl: 600_000 }, "pool:2", request);
        const activeFile = path.join(directory, active.taskId + ".json");
        const activeRecord = JSON.parse(readFileSync(activeFile, "utf8")) as Record<string, unknown>;
        activeRecord.expiresAt = Date.now() - 1;
        writeFileSync(activeFile, JSON.stringify(activeRecord), { mode: 0o600 });
        assert.equal(store.recoverHostedTask(activeSubmissionId, "test"), null);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("corrupt command task evidence is preserved and blocks new admission", async () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({ directory, authorize: () => {} });
        const task = await store.createTask({ ttl: 600_000 }, 1, request);
        const file = path.join(directory, task.taskId + ".json");
        writeFileSync(file, "{broken");
        await assert.rejects(store.getTask(task.taskId));
        await assert.rejects(store.createTask({ ttl: 600_000 }, 2, request));
        assert.throws(() => new DurableCommandTaskStore({ directory, authorize: () => {} }));
        assert.equal(readFileSync(file, "utf8"), "{broken");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test(
    "[host] failed durable hosted rejection discards native registration without permitting reserved-ID replay",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async (t) => {
        const directory = directoryFixture();
        t.after(() => {
            chmodSync(directory, 0o700);
            rmSync(directory, { recursive: true, force: true });
        });
        const sessionId = "a".repeat(64);
        const store = new DurableCommandTaskStore({ directory, hostedRecoverySessionId: sessionId, authorize() {} });
        const oldId = randomUUID();
        const oldRequestId = hostedNativeRequestId(oldId);
        store.prepareHostedSubmission(oldId, "test");
        store.registerHostedSubmission(oldRequestId, oldId);
        chmodSync(directory, 0o500);
        try {
            assert.throws(() => store.rejectPendingHostedSubmissions());
        } finally {
            chmodSync(directory, 0o700);
        }
        const pending = store.recoverHostedTask(oldId, "test");
        assert.equal(pending?.admissionPending, true, "failure cannot invent definite non-admission");
        assert.throws(() => store.prepareHostedSubmission(oldId, "test"), /already registered/u);
        assert.throws(() => store.registerHostedSubmission(oldRequestId, oldId), /no owned pending reservation/u);
        await assert.rejects(store.createTask({ ttl: 60_000 }, oldRequestId, request, sessionId), /no owned native registration/u);
        assert.deepEqual(store.recoverHostedTask(oldId, "test"), pending);

        const newId = randomUUID();
        const newRequestId = hostedNativeRequestId(newId);
        store.prepareHostedSubmission(newId, "test");
        assert.throws(() => store.registerHostedSubmission(oldRequestId, newId), /Invalid hosted submission registration/u);
        store.registerHostedSubmission(newRequestId, newId);
        await assert.rejects(store.createTask({ ttl: 60_000 }, newRequestId, request, "b".repeat(64)), /no owned pending reservation/u);
        const admitted = await store.createTask({ ttl: 60_000 }, newRequestId, request, sessionId);
        assert.equal(admitted.taskId, newId.replaceAll("-", ""));
        await assert.rejects(store.createTask({ ttl: 60_000 }, newRequestId, request, sessionId), /no owned native registration/u);
        const ordinary = await store.createTask({ ttl: 60_000 }, 1, request, sessionId);
        assert.notEqual(ordinary.taskId, admitted.taskId);
        assert.deepEqual(store.recoverHostedTask(oldId, "test"), pending);
    }
);

test("a hosted service receipt with contradictory durable native owner evidence is refused", async (t) => {
    const directory = directoryFixture();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const sessionId = "a".repeat(64);
    const store = new DurableCommandTaskStore({ directory, hostedRecoverySessionId: sessionId, authorize() {} });
    const submissionId = randomUUID();
    const requestId = hostedNativeRequestId(submissionId);
    store.prepareHostedSubmission(submissionId, "test");
    store.registerHostedSubmission(requestId, submissionId);
    const task = await store.createTask({ ttl: 60_000 }, requestId, request, sessionId);
    const file = path.join(directory, task.taskId + ".json");
    const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    record.hostedRecoveryOwner = "session:" + "b".repeat(64);
    writeFileSync(file, JSON.stringify(record));
    assert.throws(() => store.recoverHostedTask(submissionId, "test"), /record is invalid/u);
    assert.throws(() => store.prepareHostedSubmission(submissionId, "test"), /record is invalid/u);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).hostedRecoveryOwner, record.hostedRecoveryOwner);
});

test("cancelTask enforces owner-session isolation and keeps missing and foreign IDs indistinguishable", async (t) => {
    const directory = directoryFixture();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let cancelCalls = 0;
    let isAuthorized = true;
    const store = new DurableCommandTaskStore({
        directory,
        authorize: () => {
            if (!isAuthorized) throw new Error("Command execution grant is unavailable or revoked.");
        },
        cancel: async () => {
            cancelCalls += 1;
        }
    });
    const stdioTask = await store.createTask({ ttl: 600_000 }, 1, request);
    const ownerTask = await store.createTask({ ttl: 600_000 }, 2, request, "owner");
    const preparedId = randomUUID();
    store.prepareHostedSubmission(preparedId, "test");

    const rejectionMessage = async (operation: Promise<unknown>): Promise<string> => {
        try {
            await operation;
        } catch (error) {
            assert.ok(error instanceof Error);
            return error.message;
        }
        throw new Error("expected cancelTask to reject");
    };

    const missingId = "f".repeat(32);
    const missingMessage = await rejectionMessage(store.cancelTask(missingId, "owner"));
    const foreignMessage = await rejectionMessage(store.cancelTask(ownerTask.taskId, "other"));
    const absentSessionMessage = await rejectionMessage(store.cancelTask(ownerTask.taskId));
    const explicitStdioMessage = await rejectionMessage(store.cancelTask(stdioTask.taskId, "stdio"));
    const pendingMessage = await rejectionMessage(store.cancelTask(preparedId.replaceAll("-", ""), "owner"));
    const traversalMessage = await rejectionMessage(store.cancelTask(`../sibling/${ownerTask.taskId}`, "owner"));

    assert.equal(missingMessage, `Task ${missingId} not found`);
    assert.equal(foreignMessage, `Task ${ownerTask.taskId} not found`);
    assert.equal(missingMessage.replace(missingId, "<id>"), foreignMessage.replace(ownerTask.taskId, "<id>"));
    assert.equal(absentSessionMessage, `Task ${ownerTask.taskId} not found`);
    assert.equal(explicitStdioMessage, `Task ${stdioTask.taskId} not found`);
    assert.match(pendingMessage, /not found/u);
    assert.match(traversalMessage, /not found/u);

    const sibling = new DurableCommandTaskStore({
        directory,
        authorize: () => {},
        cancel: async () => assert.fail("a sibling cannot cancel an active task owned by another backend")
    });
    await assert.rejects(sibling.cancelTask(ownerTask.taskId, "owner"), /another backend/u);

    isAuthorized = false;
    await assert.rejects(store.cancelTask(ownerTask.taskId, "owner"), /revoked/u);
    isAuthorized = true;

    assert.equal(cancelCalls, 0);
    assert.equal((await store.getTask(ownerTask.taskId, "owner"))?.status, "working");
    assert.equal((await store.getTask(stdioTask.taskId))?.status, "working");
});

test("cancelTask waits for cleanup settlement before reporting terminal cancellation and deduplicates concurrent cancels", async (t) => {
    const directory = directoryFixture();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const gate = Promise.withResolvers<void>();
    const cancelledIds: string[] = [];
    const notifications: Array<{ taskId: string; status: string }> = [];
    const store = new DurableCommandTaskStore({
        directory,
        authorize: () => {},
        cancel: async (taskId) => {
            cancelledIds.push(taskId);
            await gate.promise;
        },
        onStatusChange: (task) => {
            notifications.push({ taskId: task.taskId, status: task.status });
        }
    });
    const task = await store.createTask({ ttl: 600_000 }, 1, request, "owner");

    let isFirstSettled = false;
    let isSecondSettled = false;
    const firstCancel = (async () => {
        const result = await store.cancelTask(task.taskId, "owner");
        isFirstSettled = true;
        return result;
    })();
    const secondCancel = (async () => {
        const result = await store.cancelTask(task.taskId, "owner");
        isSecondSettled = true;
        return result;
    })();

    await delay(20);
    assert.deepEqual(cancelledIds, [task.taskId]);
    assert.equal(isFirstSettled, false);
    assert.equal(isSecondSettled, false);
    assert.equal((await store.getTask(task.taskId, "owner"))?.status, "working");
    assert.equal(notifications.length, 0);

    gate.resolve();
    const [firstResult, secondResult] = await Promise.all([firstCancel, secondCancel]);
    assert.equal(firstResult.status, "cancelled");
    assert.deepEqual(secondResult, firstResult);
    assert.deepEqual(cancelledIds, [task.taskId]);
    assert.deepEqual(notifications, [{ taskId: task.taskId, status: "cancelled" }]);
    assert.deepEqual(await store.getTask(task.taskId, "owner"), firstResult);

    const storedResult = (await store.getTaskResult(task.taskId, "owner")) as { structuredContent?: unknown };
    const parsed = commandResultSchema.parse(storedResult.structuredContent);
    assert.equal(parsed.commandId, "test");
    assert.equal(parsed.status, "cancelled");
    assert.equal(parsed.cleanupVerified, true);

    // Repeated cancellation after terminal settlement returns the durable state without rerunning cleanup.
    const repeated = await store.cancelTask(task.taskId, "owner");
    assert.deepEqual(repeated, firstResult);
    assert.deepEqual(cancelledIds, [task.taskId]);
    assert.equal(notifications.length, 1);

    // Cleanup rejection must not mark the task cancelled.
    const failingStore = new DurableCommandTaskStore({
        directory,
        authorize: () => {},
        cancel: async () => {
            throw new Error("Cleanup uncertain.");
        }
    });
    const failingTask = await failingStore.createTask({ ttl: 600_000 }, 2, request, "owner");
    await assert.rejects(failingStore.cancelTask(failingTask.taskId, "owner"), /Cleanup uncertain/u);
    assert.equal((await failingStore.getTask(failingTask.taskId, "owner"))?.status, "working");
});

test("cancelTask returns the observed terminal task without rerunning cleanup or overwriting when completion or interruption wins", async (t) => {
    const directory = directoryFixture();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const cancelCalls: string[] = [];
    const store = new DurableCommandTaskStore({
        directory,
        authorize: () => {},
        cancel: async (taskId) => {
            cancelCalls.push(taskId);
            const gate = gates.get(taskId);
            if (gate) await gate.promise;
        }
    });

    // 1. Already-completed task: returns durable terminal state without running cleanup.
    const completedTask = await store.createTask({ ttl: 600_000 }, 1, request, "owner");
    const completedOutput = { content: [{ type: "text", text: "finished" }] };
    await store.storeTaskResult(completedTask.taskId, "completed", completedOutput, "owner");
    const completedDurable = await store.getTask(completedTask.taskId, "owner");
    assert.deepEqual(await store.cancelTask(completedTask.taskId, "owner"), completedDurable);
    assert.deepEqual(cancelCalls, []);
    assert.deepEqual(await store.getTaskResult(completedTask.taskId, "owner"), completedOutput);

    // A reopened store also returns the durable terminal state without running cleanup.
    const reopened = new DurableCommandTaskStore({
        directory,
        authorize: () => {},
        cancel: async () => assert.fail("reopened store must not rerun cleanup for a terminal task")
    });
    assert.deepEqual(await reopened.cancelTask(completedTask.taskId, "owner"), completedDurable);

    // 2. Race where completion wins during active cleanup.
    const racingCompleted = await store.createTask({ ttl: 600_000 }, 2, request, "owner");
    const completeGate = Promise.withResolvers<void>();
    gates.set(racingCompleted.taskId, completeGate);
    const racingCancel = store.cancelTask(racingCompleted.taskId, "owner");
    const winningResult = { content: [{ type: "text", text: "won race" }] };
    await store.storeTaskResult(racingCompleted.taskId, "completed", winningResult, "owner");
    const winningTask = await store.getTask(racingCompleted.taskId, "owner");
    completeGate.resolve();
    const observedCompleted = await racingCancel;
    assert.deepEqual(observedCompleted, winningTask);
    assert.equal(observedCompleted.status, "completed");
    assert.deepEqual(await store.getTask(racingCompleted.taskId, "owner"), winningTask);
    assert.deepEqual(await store.getTaskResult(racingCompleted.taskId, "owner"), winningResult);

    // 3. Race where interruption wins during active cleanup.
    const racingInterrupted = await store.createTask({ ttl: 600_000 }, 3, request, "owner");
    const interruptGate = Promise.withResolvers<void>();
    gates.set(racingInterrupted.taskId, interruptGate);
    const interruptCancel = store.cancelTask(racingInterrupted.taskId, "owner");
    store.interrupt(racingInterrupted.taskId, "Cleanup uncertain.");
    const interruptedTask = await store.getTask(racingInterrupted.taskId, "owner");
    interruptGate.resolve();
    const observedFailed = await interruptCancel;
    assert.deepEqual(observedFailed, interruptedTask);
    assert.equal(observedFailed.status, "failed");
    assert.equal((await store.getTaskResult(racingInterrupted.taskId, "owner")).isError, true);

    assert.deepEqual(cancelCalls, [racingCompleted.taskId, racingInterrupted.taskId]);
});

/**
A hosted settlement is released only once the hosted index durably holds its
outcome. Until then the native record is the only proof of non-admission and
must survive capacity pressure.
*/
test("a settled hosted record is released only after the hosted index acknowledges it", () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({
            directory,
            maxTasks: 2,
            hostedRecoverySessionId: "a".repeat(64),
            authorize: () => {}
        });
        const submissionId = randomUUID();
        store.prepareHostedSubmission(submissionId, "run_script");
        store.rejectHostedSubmission(submissionId);
        assert.equal(store.recoverHostedTask(submissionId, "run_script")?.notAdmitted, true);
        store.prepareHostedSubmission(randomUUID(), "run_script");

        // Capacity pressure cannot evict the only proof of non-admission.
        assert.throws(() => store.prepareHostedSubmission(randomUUID(), "run_script"), /retention limit/u);
        assert.equal(store.recoverHostedTask(submissionId, "run_script")?.notAdmitted, true);

        // The acknowledgement releases it exactly once.
        store.acknowledgeHostedSettlement(submissionId, "run_script");
        store.prepareHostedSubmission(randomUUID(), "run_script");
        assert.equal(store.recoverHostedTask(submissionId, "run_script"), null);
        // A repeated acknowledgement of a released record changes nothing.
        store.acknowledgeHostedSettlement(submissionId, "run_script");
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

/**
Only the owner of a settled hosted record may release it, and only for the
exact command it was admitted with.
*/
test("a hosted settlement acknowledgement is refused for a foreign owner or a wrong command", () => {
    const directory = directoryFixture();
    try {
        const store = new DurableCommandTaskStore({
            directory,
            hostedRecoverySessionId: "a".repeat(64),
            authorize: () => {}
        });
        const foreign = new DurableCommandTaskStore({
            directory,
            hostedRecoverySessionId: "b".repeat(64),
            authorize: () => {}
        });
        const submissionId = randomUUID();
        store.prepareHostedSubmission(submissionId, "run_script");
        store.rejectHostedSubmission(submissionId);

        // A foreign owner may not release another owner's record.
        assert.throws(() => foreign.acknowledgeHostedSettlement(submissionId, "run_script"), /another owner/u);
        // The wrong command may not release this record.
        assert.throws(() => store.acknowledgeHostedSettlement(submissionId, "other"), /identity mismatch/u);
        // An unknown submission releases nothing.
        store.acknowledgeHostedSettlement(randomUUID(), "run_script");
        // A record that never settled cannot be released.
        const pendingId = randomUUID();
        store.prepareHostedSubmission(pendingId, "run_script");
        assert.throws(() => store.acknowledgeHostedSettlement(pendingId, "run_script"), /settled native record/u);
        // The owner releases its own settled record.
        store.acknowledgeHostedSettlement(submissionId, "run_script");
        assert.equal(store.recoverHostedTask(submissionId, "run_script")?.notAdmitted, true);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
