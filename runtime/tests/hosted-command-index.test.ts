import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { hostedCommandRequestDigest, hostedCommandSubmissionIdentity } from "../src/mcp/chatgpt-backend-pool-attribution.ts";
import { hostedCommandOutcome, hostedCommandSettledResultResponse } from "../src/mcp/chatgpt-backend-pool-hosted-command.ts";
import {
    commandNotAdmittedResult,
    createLocalHostedRecovery,
    DurableCommandTaskStore,
    observeCurrentOwnerStart
} from "../src/mcp/command-task-store.ts";
import { COMMAND_NO_PROCESS_LAUNCH_META, commandResultSchema } from "../src/mcp/commands-catalogue.ts";
import {
    type DurableHostedCommandEntry,
    HostedCommandIndex,
    hostedCommandIndexFile,
    hostedSubmissionBindingExpiresAt,
    hostedSubmissionDeadlineMs,
    inspectHostedCommandIndexes,
    isVerifiedHostedCommandSettlement
} from "../src/mcp/hosted-command-index.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";

/**
Previous release's strict persisted shape. Keep this fixture schema independent
from the current writer so rollback compatibility is exercised directly.
*/
const previousHostedCommandEntrySchema = z
    .strictObject({
        key: z.string().regex(/^[a-f0-9]{64}$/u),
        requestDigest: z
            .string()
            .regex(/^[a-f0-9]{64}$/u)
            .optional(),
        owner: z.string().min(1),
        toolName: z.string().min(1),
        taskId: z.string(),
        submissionId: z.string().uuid().optional(),
        createdAt: z.number(),
        expiresAt: z.number(),
        status: z.enum(["preparing", "creating", "working", "settled", "cancelled"]),
        preparationOwner: z.strictObject({ pid: z.number().int().positive(), start: z.string().min(1).nullable() }).optional(),
        goalAdmission: z.strictObject({ goalId: z.string().uuid(), scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u) }).optional(),
        resultExpiresAt: z.number().optional(),
        settledResult: z.record(z.string(), z.unknown()).optional()
    })
    .refine(
        (entry) => entry.status !== "settled" || entry.settledResult !== undefined || entry.resultExpiresAt !== undefined,
        "Missing previous-release settlement evidence."
    );
const previousHostedCommandEntriesSchema = z.array(previousHostedCommandEntrySchema).max(64);
type PreviousHostedCommandEntry = z.infer<typeof previousHostedCommandEntrySchema>;

function previousTerminalResult(status = "succeeded", isCleanupVerified = true): Record<string, unknown> {
    return {
        content: [{ type: "text", text: "previous release result" }],
        structuredContent: {
            commandId: "test",
            status,
            exitCode: status === "succeeded" ? 0 : null,
            durationMs: 1,
            stdout: "previous output",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: isCleanupVerified,
            settledAt: new Date().toISOString()
        }
    };
}

function previousEntry(overrides: Partial<PreviousHostedCommandEntry> = {}): PreviousHostedCommandEntry {
    return previousHostedCommandEntrySchema.parse({
        key: "b".repeat(64),
        owner: "external:fixture:session",
        toolName: "test",
        taskId: "native-task",
        createdAt: Date.now() - 20_000,
        expiresAt: Date.now() + 60_000,
        status: "settled",
        resultExpiresAt: Date.now() + 30_000,
        settledResult: previousTerminalResult(),
        ...overrides
    });
}

function intent(key = "a".repeat(64)): DurableHostedCommandEntry {
    return {
        key,
        requestDigest: "b".repeat(64),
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
    const terminalResult = previousTerminalResult();
    const resultExpiresAt = Date.now() + 60_000;
    const originalSettlement = recovered.settle(working, { result: terminalResult, resultExpiresAt });
    const settled = new HostedCommandIndex(file);
    // A late creation or settlement must not roll terminal evidence back,
    // renew its TTL, or alter its settlement disposition.
    assert.deepEqual(settled.upsert(working), originalSettlement);
    assert.deepEqual(settled.settle(working), originalSettlement);
    assert.throws(() => settled.settle(working, { uncertain: true }), /disposition changed/u);
    assert.throws(() => settled.settle({ ...working, owner: "foreign" }), /identity changed/u);
    assert.equal(settled.read().get(original.key)?.status, "settled");
    assert.deepEqual(settled.read().get(original.key)?.settledResult, terminalResult);
    const rollbackEntry = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")))[0];
    assert.equal(rollbackEntry?.resultExpiresAt, resultExpiresAt);
    assert.deepEqual(rollbackEntry?.settledResult, terminalResult);
    assert.equal("nativeResultExpiresAt" in (rollbackEntry ?? {}), false);
    assert.equal("uncertain" in (rollbackEntry ?? {}), false);
    assert.equal("notAdmitted" in (rollbackEntry ?? {}), false);
    assert.throws(() => settled.upsert(intent()), /already has a durable recovery record/u);
});

test("conflicting persisted result expiry fields remain unreadable and cannot be overwritten", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-expiry-conflict-"));
    const file = path.join(root.path, "index.json");
    const retained = previousEntry();
    assert.equal(typeof retained.resultExpiresAt, "number");
    const bytes = JSON.stringify([{ ...retained, nativeResultExpiresAt: retained.resultExpiresAt! - 1 }]);
    writeFileSync(file, bytes, { mode: 0o600 });

    const index = new HostedCommandIndex(file);
    assert.throws(() => index.read(), /Hosted command result expiry changed across persisted formats/u);
    assert.throws(() => index.upsert(intent()), /Hosted command result expiry changed across persisted formats/u);
    assert.equal(readFileSync(file, "utf8"), bytes, "a contradictory retained deadline cannot grant replay or rewrite authority");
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
    index.settle(working, { result: previousTerminalResult(), resultExpiresAt: Date.now() + 60_000 });
    for (let retry = 0; retry < 2; retry++) {
        const recovered = new HostedCommandIndex(file).lookupSubmission(key, requestDigest, owner, toolName);
        assert.equal(recovered?.taskId, taskId);
        assert.equal(recovered?.status, "settled");
    }
    assert.throws(() => index.lookupSubmission(key, "c".repeat(64), owner, toolName), /different request/u);
    assert.throws(() => index.lookupSubmission(key, requestDigest, "foreign", toolName), /different request/u);
    assert.throws(() => index.lookupSubmission(key, requestDigest, owner, "build"), /different request/u);
    const newKey = "d".repeat(64);
    assert.equal(index.lookupSubmission(newKey, requestDigest, owner, toolName), undefined);
    index.upsert({ ...intent(newKey), requestDigest });
    assert.equal(index.read().size, 2);
});

test("a prior-release digest-keyed receipt is atomically adopted and remains recoverable after restart", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-legacy-adoption-"));
    const file = path.join(root.path, "index.json");
    const requestDigest = "b".repeat(64);
    const key = "a".repeat(64);
    const owner = "external:fixture:session";
    const result = previousTerminalResult();
    const submissionId = randomUUID();
    const legacy = previousEntry({ key: requestDigest, owner, submissionId, settledResult: result });
    writeFileSync(file, JSON.stringify(previousHostedCommandEntriesSchema.parse([legacy])), { mode: 0o600 });

    const lease = tryAcquireDirectoryLease(root.path, "exclusive");
    assert.notEqual(lease, null);
    const beforeBlockedAdoption = readFileSync(file, "utf8");
    assert.throws(() => new HostedCommandIndex(file).lookupSubmission(key, requestDigest, owner, "test"), /index is busy/u);
    assert.equal(readFileSync(file, "utf8"), beforeBlockedAdoption);
    closeSync(lease!);

    const adopted = new HostedCommandIndex(file).lookupSubmission(key, requestDigest, owner, "test");
    assert.ok(adopted);
    assert.equal(adopted.key, key);
    assert.equal(adopted.requestDigest, requestDigest);
    assert.equal(adopted.owner, owner);
    assert.equal(adopted.toolName, "test");
    assert.equal(adopted.submissionId, submissionId);
    assert.equal(new HostedCommandIndex(file).read().has(requestDigest), false);
    const rollbackEntries = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const rollbackEntry = rollbackEntries.find((entry) => entry.key === key);
    assert.equal(rollbackEntry?.requestDigest, requestDigest);
    assert.equal(rollbackEntry?.owner, owner);
    assert.equal(rollbackEntry?.toolName, "test");
    assert.equal(rollbackEntry?.taskId, legacy.taskId);
    assert.equal(
        rollbackEntries.some((entry) => entry.key === requestDigest),
        false
    );
    assert.equal(
        rollbackEntries.some((entry) => entry.key === "c".repeat(64)),
        false
    );

    const recovered = await new HostedCommandIndex(file).reconcileNative(adopted, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => null
    });
    assert.equal(recovered.status, "settled");
    assert.deepEqual(recovered.result, result);
    assert.equal(new HostedCommandIndex(file).lookupSubmission(key, requestDigest, owner, "test")?.taskId, legacy.taskId);
});

test("prior-release settled receipts without a native submission ID retain their cached result", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-legacy-no-submission-"));
    const key = "b".repeat(64);
    const file = path.join(root.path, "index.json");
    const legacy = previousEntry({ key });
    writeFileSync(file, JSON.stringify(previousHostedCommandEntriesSchema.parse([legacy])), { mode: 0o600 });

    const index = new HostedCommandIndex(file);
    const outcome = await index.reconcileNative(index.read().get(key)!, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => assert.fail("a legacy receipt without a native submission ID cannot be rejoined")
    });

    assert.equal(outcome.status, "settled");
    assert.deepEqual(outcome.result, legacy.settledResult);
});

test("prior-release adoption refuses owner/tool mismatches and leaves explicitly keyed records fresh", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-legacy-mismatch-"));
    const requestDigest = "b".repeat(64);
    const key = "a".repeat(64);
    const owner = "external:fixture:session";
    const file = path.join(root.path, "legacy.json");
    const legacy = previousEntry({ key: requestDigest, owner });
    writeFileSync(file, JSON.stringify(previousHostedCommandEntriesSchema.parse([legacy])), { mode: 0o600 });
    const originalBytes = readFileSync(file, "utf8");
    const index = new HostedCommandIndex(file);

    assert.throws(() => index.lookupSubmission(key, requestDigest, "foreign:owner", "test"), /different owner or command/u);
    assert.throws(() => index.lookupSubmission(key, requestDigest, owner, "build"), /different owner or command/u);
    assert.equal(readFileSync(file, "utf8"), originalBytes);

    const explicitFile = path.join(root.path, "explicit.json");
    const explicitKey = "c".repeat(64);
    const explicit = previousEntry({ key: explicitKey, requestDigest, owner });
    writeFileSync(explicitFile, JSON.stringify(previousHostedCommandEntriesSchema.parse([explicit])), { mode: 0o600 });
    const explicitBytes = readFileSync(explicitFile, "utf8");
    assert.equal(new HostedCommandIndex(explicitFile).lookupSubmission(key, requestDigest, owner, "test"), undefined);
    assert.equal(readFileSync(explicitFile, "utf8"), explicitBytes);
    assert.throws(() => new HostedCommandIndex(explicitFile).lookupSubmission(explicitKey, "d".repeat(64), owner, "test"), /different request/u);
    assert.equal(readFileSync(explicitFile, "utf8"), explicitBytes);

    const notAdmittedFile = path.join(root.path, "not-admitted.json");
    const notAdmittedKey = "e".repeat(64);
    const notAdmittedResult = commandNotAdmittedResult("test", new Date().toISOString());
    const notAdmittedEntry = previousEntry({ key: notAdmittedKey, settledResult: notAdmittedResult });
    writeFileSync(notAdmittedFile, JSON.stringify(previousHostedCommandEntriesSchema.parse([notAdmittedEntry])), { mode: 0o600 });
    assert.equal(new HostedCommandIndex(notAdmittedFile).read().get(notAdmittedKey)?.notAdmitted, true);
});

test("prior-release expired results stop serving while uncertain results retain a no-replay fence", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-legacy-retention-"));
    const requestDigest = "b".repeat(64);
    const expiredFile = path.join(root.path, "expired.json");
    const expiredEntry = previousEntry({
        key: requestDigest,
        expiresAt: Date.now() + 60_000,
        resultExpiresAt: Date.now() - 1
    });
    writeFileSync(expiredFile, JSON.stringify(previousHostedCommandEntriesSchema.parse([expiredEntry])), { mode: 0o600 });
    const expiredIndex = new HostedCommandIndex(expiredFile);
    const expired = await expiredIndex.reconcileNative(expiredIndex.read().get(requestDigest)!, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => assert.fail("published expiry must be sufficient")
    });
    assert.equal(expired.status, "expired");
    if (expired.status !== "expired") throw new Error("Expected proven terminal expiry.");
    assert.equal(isVerifiedHostedCommandSettlement(expired.entry), true, "body expiry does not invalidate proven settlement");
    assert.equal("result" in expired, false);
    assert.equal(expiredIndex.lookupSubmission(requestDigest, requestDigest, expiredEntry.owner, expiredEntry.toolName)?.status, "settled");
    const expiredWire = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(expiredFile, "utf8")))[0];
    assert.equal(expiredWire?.settledResult, undefined);
    assert.throws(() => expiredIndex.upsert(intent(requestDigest)), /already has a durable recovery record/u);

    const uncertainFile = path.join(root.path, "uncertain.json");
    const uncertainResult = previousTerminalResult("infrastructure_error", false);
    const uncertainEntry = previousEntry({
        key: requestDigest,
        expiresAt: Date.now() - 60_000,
        resultExpiresAt: Date.now() - 1,
        settledResult: uncertainResult
    });
    writeFileSync(uncertainFile, JSON.stringify(previousHostedCommandEntriesSchema.parse([uncertainEntry])), { mode: 0o600 });
    const uncertainIndex = new HostedCommandIndex(uncertainFile);
    const uncertain = uncertainIndex.read().get(requestDigest);
    assert.equal(uncertain?.uncertain, true);
    assert.ok(uncertain);
    uncertainIndex.settle(uncertain, {
        uncertain: true,
        ...(uncertain.nativeResultExpiresAt !== undefined && { resultExpiresAt: uncertain.nativeResultExpiresAt })
    });
    const rollbackFence = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(uncertainFile, "utf8")))[0];
    assert.equal(rollbackFence?.status, "working");
    assert.equal(rollbackFence?.settledResult, undefined);
    assert.equal("uncertain" in (rollbackFence ?? {}), false);
    assert.equal(uncertainIndex.lookupSubmission(requestDigest, requestDigest, uncertainEntry.owner, "test")?.status, "working");
    assert.throws(() => uncertainIndex.upsert(intent(requestDigest)), /already has a durable recovery record/u);
});

test("current flag-only entries are rewritten in the previous strict format with a no-replay fence", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-current-flag-rollback-"));
    const file = path.join(root.path, "index.json");
    const original = {
        ...intent("c".repeat(64)),
        requestDigest: "d".repeat(64),
        taskId: "native-task",
        status: "settled" as const,
        nativeResultExpiresAt: Date.now() + 60_000,
        uncertain: true as const
    };
    writeFileSync(file, JSON.stringify([original]), { mode: 0o600 });
    const index = new HostedCommandIndex(file);
    assert.equal(index.read().get(original.key)?.uncertain, true);
    index.upsert(intent("e".repeat(64)));

    const rollbackEntries = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const rollbackFence = rollbackEntries.find((entry) => entry.key === original.key);
    assert.equal(rollbackFence?.status, "working");
    assert.equal(rollbackFence?.resultExpiresAt, original.nativeResultExpiresAt);
    assert.equal("nativeResultExpiresAt" in (rollbackFence ?? {}), false);
    assert.equal("uncertain" in (rollbackFence ?? {}), false);
    assert.equal("notAdmitted" in (rollbackFence ?? {}), false);

    const restarted = new HostedCommandIndex(file);
    const reloaded = restarted.lookupSubmission(original.key, original.requestDigest, original.owner, original.toolName);
    assert.equal(reloaded?.status, "working");
    assert.equal(reloaded?.uncertain, true);
    assert.ok(reloaded);
    assert.throws(() => restarted.settle(reloaded), /terminal result or published expiry/u);
    const preserved = restarted.settle(reloaded, { resultExpiresAt: original.nativeResultExpiresAt });
    assert.equal(preserved.uncertain, true);
    assert.equal(new HostedCommandIndex(file).read().get(original.key)?.uncertain, true);
    assert.throws(
        () => restarted.upsert({ ...intent(original.key), requestDigest: original.requestDigest }),
        /already has a durable recovery record/u
    );
});

test("expired proven bindings are collectible but uncertain settlement cannot expire into permission to replay", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-expired-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = { ...intent(), requestDigest: "b".repeat(64), taskId: "task", status: "settled" as const, uncertain: true as const };
    index.upsert(original);
    assert.equal(index.lookupSubmission(original.key, original.requestDigest, original.owner, original.toolName)?.status, "working");
    const verified: DurableHostedCommandEntry = {
        ...intent("c".repeat(64)),
        requestDigest: "b".repeat(64),
        taskId: "task",
        status: "settled"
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
        status: "settled"
    });
    const replacement = intent(original.key);
    index.upsert(replacement);
    assert.deepEqual(
        await index.reconcileNative(original, {
            acknowledgeHostedSettlement: async () => {},
            recoverHostedTask: async () => assert.fail("stale observer cannot access a replacement")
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
    assert.throws(
        () => index.upsert(intent("f".repeat(64))),
        /retention capacity reached: 64 of 64 unresolved submissions \(64 in progress, 0 with an unknown outcome\) and 64 of 4096 submission keys\. Nothing was started\./u
    );
    assert.equal(index.read().size, 64);
    assert.deepEqual(index.read().get(entries[0]!.key), entries[0]);
});

test("expired uncertain fences retain exact no-replay keys without exhausting the active admission budget", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-archive-"));
    const file = path.join(root.path, "index.json");
    const now = Date.now();
    const fences = Array.from({ length: 64 }, (_, index_) =>
        previousEntry({
            key: index_.toString(16).padStart(64, "0"),
            status: "working",
            taskId: `native-historical-${index_}`,
            expiresAt: now - 60_000,
            resultExpiresAt: now - 30_000,
            settledResult: undefined
        })
    );
    writeFileSync(file, JSON.stringify(previousHostedCommandEntriesSchema.parse(fences)), { mode: 0o600 });
    const index = new HostedCommandIndex(file);
    assert.equal(index.read().size, 64);
    const fresh = intent("f".repeat(64));
    index.upsert(fresh);
    const reloaded = new HostedCommandIndex(file);
    assert.equal(reloaded.read().size, 65);
    for (const fence of fences) {
        const retained = reloaded.lookupSubmission(fence.key, fence.key, fence.owner, fence.toolName);
        assert.ok(retained);
        assert.equal(retained.uncertain, true);
        assert.throws(() => reloaded.upsert(intent(fence.key)), /already has a durable recovery record|request identity changed/u);
        const expired = await reloaded.reconcileNative(retained, {
            acknowledgeHostedSettlement: async () => {},
            recoverHostedTask: async () => assert.fail("an expired result must not be replayed")
        });
        assert.equal(expired.status, "expired");
    }
    assert.equal(reloaded.read().get(fresh.key)?.status, "creating");
    // Older Runtime readers fail closed on an expanded index, instead of
    // reading a truncated set of keys and admitting a replay on rollback.
    const expandedWire = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(previousHostedCommandEntriesSchema.safeParse(expandedWire).success, false);
    for (let index_ = 1; index_ < 64; index_ += 1) reloaded.upsert(intent((100 + index_).toString(16).padStart(64, "0")));
    assert.throws(() => reloaded.upsert(intent("e".repeat(64))), /retention capacity reached/u);
    assert.equal(reloaded.read().size, 128);
});

test("durable history capacity reserves binding slots before launch without deleting old fences", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-history-bound-"));
    const file = path.join(root.path, "index.json");
    const now = Date.now();
    const fences = Array.from({ length: 4096 }, (_, index_) =>
        previousEntry({
            key: index_.toString(16).padStart(64, "0"),
            status: "working",
            taskId: `native-historical-${index_}`,
            expiresAt: now - 60_000,
            resultExpiresAt: now - 30_000,
            settledResult: undefined
        })
    );
    const original = JSON.stringify(fences);
    writeFileSync(file, original, { mode: 0o600 });
    const index = new HostedCommandIndex(file);
    assert.equal(index.read().size, 4096);
    assert.throws(() => index.upsert(intent("f".repeat(64))), /durable binding capacity reached/u);
    assert.equal(readFileSync(file, "utf8"), original);
});

test("native recovery reconciles a lost creation acknowledgement and writes a prior-release-compatible bounded result cache", async () => {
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
    const recovered = await afterRestart.reconcileNative(original, createLocalHostedRecovery(observer));
    assert.equal(recovered.status, "settled");
    assert.deepEqual(recovered.result, result);
    assert.equal(afterRestart.read().get(original.key)?.taskId, native.taskId);
    assert.equal(afterRestart.read().get(original.key)?.uncertain, undefined);
    const rollbackEntry = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")))[0];
    assert.deepEqual(rollbackEntry?.settledResult, result);
    assert.equal(rollbackEntry?.resultExpiresAt, recovered.entry.nativeResultExpiresAt);
    assert.equal("nativeResultExpiresAt" in (rollbackEntry ?? {}), false);
    assert.equal("uncertain" in (rollbackEntry ?? {}), false);
    assert.equal("notAdmitted" in (rollbackEntry ?? {}), false);
});

test("recovered native admission preserves the originally admitted command deadline", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-admitted-deadline-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const admittedAt = Date.now() - 20_000;
    const deadlineMs = 60_000;
    const original = {
        ...intent(),
        createdAt: admittedAt,
        expiresAt: hostedSubmissionBindingExpiresAt(admittedAt, deadlineMs)
    };
    const index = new HostedCommandIndex(file);
    index.upsert(original);

    const owner = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const recovery = createLocalHostedRecovery(owner);
    owner.prepareHostedSubmission(original.submissionId!, "test");
    owner.registerHostedSubmission("pool:1", original.submissionId!);
    const native = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });

    const working = await new HostedCommandIndex(file).reconcileNative(original, recovery);
    assert.equal(working.status, "working");
    if (working.status !== "working") throw new Error("Expected a recoverable native task.");
    assert.equal(working.entry.createdAt, Date.parse(native.createdAt));
    assert.ok(working.entry.createdAt - admittedAt >= 20_000);
    assert.equal(hostedSubmissionDeadlineMs(working.entry), deadlineMs);
    assert.equal(hostedSubmissionDeadlineMs(new HostedCommandIndex(file).read().get(original.key)), deadlineMs);
});

test("same-key concurrent and repeated recovery deliver the exact native terminal result without replay", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-recovered-result-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const original = intent();
    const index = new HostedCommandIndex(file);
    index.upsert(original);

    const owner = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const recovery = createLocalHostedRecovery(owner);
    owner.prepareHostedSubmission(original.submissionId!, "test");
    owner.registerHostedSubmission("pool:1", original.submissionId!);
    const native = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    const working = await index.reconcileNative(original, recovery);
    assert.equal(working.status, "working");
    if (working.status !== "working") throw new Error("Expected a recoverable native task.");

    const result = {
        isError: true,
        content: [{ type: "text" as const, text: "native failure result" }],
        structuredContent: {
            commandId: "test",
            status: "failed" as const,
            exitCode: 23,
            durationMs: 412,
            stdout: "captured stdout",
            stderr: "captured stderr",
            outputTruncated: true,
            inputFreshness: "unverified" as const,
            cleanupVerified: false,
            workspaceMayHaveChanged: true,
            settledAt: new Date().toISOString()
        },
        _meta: { nativeEvidence: "preserved" }
    };
    await owner.storeTaskResult(native.taskId, "completed", result);

    const [first, concurrent] = await Promise.all([
        index.reconcileNative(working.entry, recovery),
        new HostedCommandIndex(file).reconcileNative(working.entry, recovery)
    ]);
    const repeated = await new HostedCommandIndex(file).reconcileNative(working.entry, recovery);
    const outcomes = [first, concurrent, repeated];
    const projections = outcomes.map((outcome) => {
        assert.equal(outcome.status, "settled");
        if (outcome.status !== "settled" || !outcome.result) throw new Error("Expected the retained native terminal result.");
        const response = hostedCommandOutcome(
            hostedCommandSettledResultResponse(
                9,
                outcome.result,
                { status: "settled", taskId: native.taskId, createdAt: working.entry.createdAt },
                original.key
            )
        );
        const callToolResult = CallToolResultSchema.parse(response.result);
        const command = commandResultSchema.parse(callToolResult.structuredContent);
        assert.equal(callToolResult.isError, false);
        assert.deepEqual(command, { ...result.structuredContent, executionId: native.taskId });
        assert.equal(
            callToolResult._meta?.["autodev/hosted-command"] &&
                (callToolResult._meta["autodev/hosted-command"] as { idempotencyKey?: string }).idempotencyKey,
            original.key
        );
        return response;
    });

    assert.deepEqual(new HostedCommandIndex(file).retainedResult(working.entry)?.structuredContent, result.structuredContent);
    assert.equal(projections.length, 3);
    const projectedResults = projections.map(({ result: projected }) => {
        assert.ok(isRecord(projected));
        return projected;
    });
    assert.deepEqual(projectedResults[0]?.structuredContent, projectedResults[1]?.structuredContent);
    assert.deepEqual(projectedResults[1]?.structuredContent, projectedResults[2]?.structuredContent);
    assert.deepEqual(projectedResults[0]?.content, projectedResults[1]?.content);
    assert.deepEqual(projectedResults[1]?.content, projectedResults[2]?.content);
    assert.equal(readdirSync(taskDirectory).filter((name) => name.endsWith(".json")).length, 1);
    assert.throws(() => index.upsert(intent(original.key)), /already has a durable recovery record/u);
});

test("native result expiry settles the same key and prevents a second admission", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-result-expiry-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const original = intent();
    const index = new HostedCommandIndex(file);
    index.upsert(original);

    const owner = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const recovery = createLocalHostedRecovery(owner);
    owner.prepareHostedSubmission(original.submissionId!, "test");
    owner.registerHostedSubmission("pool:1", original.submissionId!);
    const native = await owner.createTask({ ttl: 600_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });
    const working = await index.reconcileNative(original, recovery);
    assert.equal(working.status, "working");
    if (working.status !== "working") throw new Error("Expected a recoverable native task.");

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
    const taskFile = path.join(taskDirectory, native.taskId + ".json");
    const nativeResultExpiresAt = Date.now() - 1;
    const record = JSON.parse(readFileSync(taskFile, "utf8")) as Record<string, unknown>;
    record.expiresAt = nativeResultExpiresAt;
    writeFileSync(taskFile, JSON.stringify(record), { mode: 0o600 });

    const expired = await index.reconcileNative(working.entry, recovery);
    assert.equal(expired.status, "expired");
    if (expired.status !== "expired") throw new Error("Expected a durable native expiry receipt.");
    assert.equal(expired.entry.taskId, native.taskId);
    assert.equal(expired.entry.nativeResultExpiresAt, nativeResultExpiresAt);
    assert.equal(expired.expiresAt, nativeResultExpiresAt);
    assert.equal(expired.entry.uncertain, true);
    assert.equal(isVerifiedHostedCommandSettlement(expired.entry), false, "body expiry cannot prove previously unobserved settlement");
    assert.equal(readFileSync(file, "utf8").includes("only original execution"), false);
    assert.throws(() => index.upsert(intent(original.key)), /already has a durable recovery record/u);

    const repeated = await new HostedCommandIndex(file).reconcileNative(expired.entry, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => {
            throw new Error("The persisted exact expiry should not need another native read.");
        }
    });
    assert.equal(repeated.status, "expired");
    if (repeated.status !== "expired") throw new Error("Expected retained uncertain expiry.");
    assert.equal(isVerifiedHostedCommandSettlement(repeated.entry), false, "restart cannot erase the unresolved execution fence");
});

test("missing or unreadable native receipts preserve settlement without claiming expiry", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-unverified-expiry-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const original = intent();
    index.upsert(original);
    const working = index.upsert({
        ...original,
        taskId: original.submissionId!.replaceAll("-", ""),
        status: "working"
    });
    const result = previousTerminalResult();
    const resultExpiresAt = Date.now() + 60_000;
    const settled = index.settle(working, { result, resultExpiresAt });

    const missing = await index.reconcileNative(settled, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => null
    });
    const unreadable = await index.reconcileNative(settled, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => {
            throw new Error("recovery unavailable");
        }
    });
    assert.equal(missing.status, "settled");
    assert.deepEqual(missing.result, result);
    assert.equal(unreadable.status, "settled");
    assert.deepEqual(unreadable.result, result);
    assert.equal(index.read().get(original.key)?.nativeResultExpiresAt, resultExpiresAt);
    assert.throws(() => index.upsert(intent(original.key)), /already has a durable recovery record/u);
});

test("an admitted native task whose owner exited before acknowledgement is fenced as uncertain, never replayed", async () => {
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
    assert.equal(recovered.entry.uncertain, true);
    assert.equal(recovered.result?.isError, true);
    assert.match(JSON.stringify(recovered.result), /unknown.*not replayed/u);
    assert.equal((recovered.result?.structuredContent as { cleanupVerified?: boolean }).cleanupVerified, undefined);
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
    assert.equal(outcome.entry.notAdmitted, true);
    assert.partialDeepStrictEqual(outcome.result?.structuredContent, {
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
        assert.equal(outcome.entry.notAdmitted, true, phase);
        assert.equal(outcome.entry.taskId, original.submissionId!.replaceAll("-", ""));
        assert.partialDeepStrictEqual(outcome.result?.structuredContent, {
            commandId: "test",
            status: "startup_failure",
            cleanupVerified: true,
            workspaceMayHaveChanged: false
        });
        assert.match(JSON.stringify(outcome.result), /no command was started/u);
    }
});

test("a terminal native status without a verified result never authorizes hosted settlement", async () => {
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
});

test("lost cancellation acknowledgement recovers the original verified terminal receipt from native store without replay", async () => {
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
    assert.deepEqual(recovered.result, terminal?.result);
    const durable = new HostedCommandIndex(file);
    assert.equal(durable.read().get(original.key)?.status, "settled");
    assert.equal(durable.read().get(original.key)?.uncertain, undefined);
    assert.throws(() => durable.upsert(intent()), /already has a durable recovery record/u);
    assert.equal(cancellations, 1);
});

test("active capacity retains a proven settled binding alongside unresolved and uncertain submissions", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-capacity-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const now = Date.now();
    const proven: DurableHostedCommandEntry = {
        ...intent("a".repeat(64)),
        requestDigest: "b".repeat(64),
        taskId: "native-task",
        status: "settled",
        expiresAt: now + 3_600_000,
        nativeResultExpiresAt: now + 1_800_000,
        settledResult: previousTerminalResult()
    };
    const uncertain: DurableHostedCommandEntry = {
        ...intent("e".repeat(64)),
        requestDigest: "b".repeat(64),
        taskId: "native-uncertain",
        status: "settled",
        uncertain: true,
        expiresAt: now - 1000
    };
    index.upsert(proven);
    index.upsert(uncertain);
    const unresolved = Array.from({ length: 62 }, (_, number) => intent(number.toString(16).padStart(64, "0")));
    for (const entry of unresolved) index.upsert(entry);
    assert.equal(index.read().size, 64);
    // A proven settled binding does not count against the active budget,
    // and its still-live idempotency binding must not be evicted to admit a new key.
    index.upsert(intent("f".repeat(64)));
    const retained = index.read();
    assert.equal(retained.size, 65);
    assert.equal(retained.has(proven.key), true);
    assert.equal(retained.get(uncertain.key)?.status, "working");
    assert.equal(retained.has("f".repeat(64)), true);
    for (const entry of unresolved) assert.equal(retained.has(entry.key), true);
});

test("trusted no-process terminal receipts do not become permanent uncertain fences", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-no-launch-"));
    const file = path.join(root.path, "index.json");
    const index = new HostedCommandIndex(file);
    const now = Date.now();
    const known = {
        ...previousTerminalResult("infrastructure_error", true),
        isError: true,
        _meta: { [COMMAND_NO_PROCESS_LAUNCH_META]: true },
        structuredContent: {
            ...(previousTerminalResult("infrastructure_error", true).structuredContent as Record<string, unknown>),
            workspaceMayHaveChanged: false
        }
    };
    const ambiguous = { ...known, _meta: undefined };
    const unverified = { ...known, structuredContent: { ...known.structuredContent, cleanupVerified: false } };
    const ambiguousEffect = { ...known, structuredContent: { ...known.structuredContent, workspaceMayHaveChanged: true } };
    const retained = [ambiguous, unverified, ambiguousEffect].map((result, index_) => ({
        ...intent((100 + index_).toString(16).padStart(64, "0")),
        taskId: `native-uncertain-${index_}`,
        status: "settled" as const,
        expiresAt: now + 60_000,
        nativeResultExpiresAt: now + 60_000,
        settledResult: result
    }));
    for (const entry of retained) index.upsert(entry);
    for (let index_ = 0; index_ < 70; index_ += 1) {
        const entry = intent(index_.toString(16).padStart(64, "0"));
        index.upsert(entry);
        const receipt = await index.reconcileNative(entry, {
            acknowledgeHostedSettlement: async () => {},
            recoverHostedTask: async () => ({
                task: {
                    taskId: entry.submissionId!.replaceAll("-", ""),
                    status: "failed",
                    createdAt: new Date(entry.createdAt).toISOString(),
                    lastUpdatedAt: new Date().toISOString(),
                    ttl: 60_000
                },
                result: CallToolResultSchema.parse(known),
                expiresAt: now + 60_000
            })
        });
        assert.equal(receipt.status, "settled");
        const recovered = new HostedCommandIndex(file).lookupSubmission(entry.key, entry.requestDigest, entry.owner, entry.toolName);
        assert.ok(recovered);
        assert.equal(isVerifiedHostedCommandSettlement(recovered), true);
        assert.equal(recovered.notAdmitted, undefined, "native task admission is distinct from physical launch");
        assert.throws(() => index.upsert(intent(entry.key)), /already has a durable recovery record/u);
    }
    const current = new HostedCommandIndex(file).read();
    for (const entry of retained) assert.equal(current.get(entry.key)?.uncertain, true);
    assert.equal(current.size, 73);
    for (let index_ = 0; index_ < 70; index_ += 1) {
        const entry = current.get(index_.toString(16).padStart(64, "0"));
        assert.ok(entry && isVerifiedHostedCommandSettlement(entry));
        assert.throws(() => index.upsert(intent(entry.key)), /already has a durable recovery record/u);
    }
});

test("a delayed native observation cannot roll back a concurrent exact settlement", async () => {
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
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: () => paused.promise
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
    const settled = await index.reconcileNative(original, recovery);
    assert.equal(settled.status, "settled");
    assert.deepEqual(settled.result, result);
    // A stale working read must observe the already-settled durable binding, not roll it back.
    paused.resolve(working);
    const delayed = await old;
    assert.equal(delayed.status, "settled");
    assert.equal(delayed.entry.taskId, task.taskId);
    assert.equal(index.read().get(original.key)?.status, "settled");
});

test("non-terminal settled receipt snapshots are rejected as native terminal command outcomes", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-settled-receipt-guard-"));
    const original = intent();
    const submissionId = original.submissionId!;
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    index.upsert(original);
    const store = new DurableCommandTaskStore({ directory: path.join(root.path, "tasks"), authorize() {} });
    const recovery = createLocalHostedRecovery(store);
    store.prepareHostedSubmission(submissionId, "test");
    store.registerHostedSubmission("pool:1", submissionId);
    const task = await store.createTask({ ttl: 60_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });

    const settledReceiptSnapshot = {
        content: [{ type: "text", text: "already settled receipt" }],
        structuredContent: {
            commandId: "test",
            status: "settled",
            exitCode: null,
            durationMs: 10,
            stdout: "",
            stderr: "",
            outputTruncated: false,
            executionId: task.taskId
        }
    };
    await store.storeTaskResult(task.taskId, "completed", settledReceiptSnapshot);
    const outcome = await index.reconcileNative(original, recovery);
    assert.equal(outcome.status, "unavailable");
    // A receipt that is not a terminal command outcome is never accepted as
    // one: the submission stays open and no terminal result is retained.
    assert.equal(index.read().get(original.key)?.status, "working");
    assert.equal(index.read().get(original.key)?.settledResult, undefined);
});

test("a terminal result that could not prove clean settlement is retained as uncertain", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-uncertain-receipt-"));
    const original = intent();
    const submissionId = original.submissionId!;
    const index = new HostedCommandIndex(path.join(root.path, "index.json"));
    index.upsert(original);
    const store = new DurableCommandTaskStore({ directory: path.join(root.path, "tasks"), authorize() {} });
    const recovery = createLocalHostedRecovery(store);
    store.prepareHostedSubmission(submissionId, "test");
    store.registerHostedSubmission("pool:1", submissionId);
    const task = await store.createTask({ ttl: 60_000 }, "pool:1", { method: "tools/call", params: { name: "test" } });

    // The command ended, but it could not prove that it cleaned up after
    // itself. The outcome is uncertain, and it stays uncertain on disk.
    await store.storeTaskResult(task.taskId, "completed", {
        content: [{ type: "text", text: "unclean terminal result" }],
        structuredContent: {
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 1,
            stdout: "",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: false
        }
    });
    const outcome = await index.reconcileNative(original, recovery);
    assert.equal(outcome.status, "settled");
    const settled = index.read().get(original.key);
    assert.equal(settled?.uncertain, true);
    assert.ok(settled?.settledResult);
});

test("unadopted legacy digest-keyed receipts preserve wire omission across unrelated mutations and restart until exact-key adoption", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-legacy-unrelated-mutation-"));
    const file = path.join(root.path, "index.json");
    const requestDigest = "b".repeat(64);
    const key = "a".repeat(64);
    const unrelatedKey = "c".repeat(64);
    const freshKey = "d".repeat(64);
    const owner = "external:fixture:session";
    const result = previousTerminalResult();
    const submissionId = randomUUID();
    const legacy = previousEntry({ key: requestDigest, owner, submissionId, settledResult: result });
    assert.equal("requestDigest" in legacy, false);
    writeFileSync(file, JSON.stringify(previousHostedCommandEntriesSchema.parse([legacy])), { mode: 0o600 });

    const beforeRestart = new HostedCommandIndex(file);
    beforeRestart.upsert({ ...intent(unrelatedKey), requestDigest: "e".repeat(64) });
    const wireAfterUnrelatedUpsert = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const unadoptedWire = wireAfterUnrelatedUpsert.find((entry) => entry.key === requestDigest);
    assert.ok(unadoptedWire);
    assert.equal("requestDigest" in unadoptedWire, false);
    assert.equal(wireAfterUnrelatedUpsert.find((entry) => entry.key === unrelatedKey)?.requestDigest, "e".repeat(64));

    const afterRestart = new HostedCommandIndex(file);
    const beforeMismatchBytes = readFileSync(file, "utf8");
    assert.throws(() => afterRestart.lookupSubmission(key, requestDigest, "foreign:owner", "test"), /different owner or command/u);
    assert.throws(() => afterRestart.lookupSubmission(key, requestDigest, owner, "build"), /different owner or command/u);
    assert.equal(readFileSync(file, "utf8"), beforeMismatchBytes);

    const adopted = afterRestart.lookupSubmission(key, requestDigest, owner, "test");
    assert.ok(adopted);
    assert.equal(adopted.key, key);
    assert.equal(adopted.requestDigest, requestDigest);
    assert.equal(adopted.submissionId, submissionId);
    const wireAfterAdoption = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    assert.equal(
        wireAfterAdoption.some((entry) => entry.key === requestDigest),
        false
    );
    assert.equal(wireAfterAdoption.find((entry) => entry.key === key)?.requestDigest, requestDigest);

    const recovered = await new HostedCommandIndex(file).reconcileNative(adopted, {
        acknowledgeHostedSettlement: async () => {},
        recoverHostedTask: async () => null
    });
    assert.equal(recovered.status, "settled");
    assert.deepEqual(recovered.result, result);

    assert.equal(new HostedCommandIndex(file).lookupSubmission(freshKey, requestDigest, owner, "test"), undefined);
    new HostedCommandIndex(file).upsert({ ...intent(freshKey), requestDigest });
    assert.equal(new HostedCommandIndex(file).read().has(freshKey), true);
    assert.equal(new HostedCommandIndex(file).read().has(key), true);
});

test("pre-admission settlement without explicit result survives restart, reconciles distinct native creation time, and preserves admitted-task mismatch checks", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-preadmission-roundtrip-"));
    const file = path.join(root.path, "index.json");
    const taskDirectory = path.join(root.path, "tasks");
    const index = new HostedCommandIndex(file);
    const store = new DurableCommandTaskStore({ directory: taskDirectory, authorize: () => {} });
    const recovery = createLocalHostedRecovery(store);

    // Index preparation timestamp (T1) precedes native preparation timestamp (T2).
    const preparation: DurableHostedCommandEntry = {
        ...intent("a".repeat(64)),
        createdAt: Date.now() - 5000,
        status: "preparing",
        preparationOwner: { pid: process.pid, start: observeCurrentOwnerStart() }
    };
    const submissionId = preparation.submissionId!;
    const taskId = submissionId.replaceAll("-", "");
    index.upsert(preparation);
    store.prepareHostedSubmission(submissionId, "test");
    store.rejectHostedSubmission(submissionId);
    index.settlePreparation(preparation);

    const wireEntries = previousHostedCommandEntriesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const wireEntry = wireEntries.find((entry) => entry.key === preparation.key);
    assert.ok(wireEntry);
    assert.equal(wireEntry.status, "settled");
    assert.ok(wireEntry.settledResult);
    assert.equal("notAdmitted" in wireEntry, false);
    assert.equal("uncertain" in wireEntry, false);
    assert.equal("nativeResultExpiresAt" in wireEntry, false);

    const restarted = new HostedCommandIndex(file);
    const reloaded = restarted.lookupSubmission(preparation.key, preparation.requestDigest, preparation.owner, preparation.toolName);
    assert.ok(reloaded);
    assert.equal(reloaded.status, "settled");
    assert.equal(reloaded.notAdmitted, true);
    assert.equal(reloaded.taskId, taskId);
    assert.throws(() => restarted.upsert(intent(preparation.key)), /already has a durable recovery record/u);

    const outcome = await restarted.reconcileNative(reloaded, recovery);
    assert.equal(outcome.status, "settled");
    assert.equal(outcome.entry.notAdmitted, true);
    assert.equal(outcome.entry.taskId, taskId);
    assert.equal(typeof outcome.entry.nativeResultExpiresAt, "number");
    assert.partialDeepStrictEqual(outcome.result?.structuredContent, {
        commandId: "test",
        status: "startup_failure",
        cleanupVerified: true,
        workspaceMayHaveChanged: false
    });

    const nativeReceipt = await recovery.recoverHostedTask(submissionId, "test");
    assert.ok(nativeReceipt);
    assert.notEqual(Date.parse(nativeReceipt.task.createdAt), preparation.createdAt);
    const secondRestart = new HostedCommandIndex(file);
    const repeated = await secondRestart.reconcileNative(secondRestart.read().get(preparation.key)!, recovery);
    assert.equal(repeated.status, "settled");
    assert.deepEqual(repeated.result, outcome.result);

    // A non-admitted settlement must refuse an admitted native receipt.
    await assert.rejects(
        () =>
            secondRestart.reconcileNative(secondRestart.read().get(preparation.key)!, {
                acknowledgeHostedSettlement: async () => {},
                recoverHostedTask: async () => ({
                    task: nativeReceipt.task,
                    result: previousTerminalResult()
                })
            }),
        /Hosted native recovery receipt changed/u
    );

    // An admitted settled task still enforces exact createdAt matching.
    const admittedKey = "f".repeat(64);
    const admittedIntent = intent(admittedKey);
    const admittedTaskId = admittedIntent.submissionId!.replaceAll("-", "");
    secondRestart.upsert(admittedIntent);
    const admittedWorking = secondRestart.upsert({ ...admittedIntent, taskId: admittedTaskId, status: "working" });
    const admittedSettled = secondRestart.settle(admittedWorking, {
        result: previousTerminalResult(),
        resultExpiresAt: Date.now() + 60_000
    });
    await assert.rejects(
        () =>
            secondRestart.reconcileNative(admittedSettled, {
                acknowledgeHostedSettlement: async () => {},
                recoverHostedTask: async () => ({
                    task: {
                        taskId: admittedTaskId,
                        status: "completed",
                        ttl: 60_000,
                        createdAt: new Date(admittedSettled.createdAt + 1000).toISOString(),
                        lastUpdatedAt: new Date(admittedSettled.createdAt + 2000).toISOString()
                    },
                    result: previousTerminalResult()
                })
            }),
        /Hosted native recovery receipt changed/u
    );
});

test("a settlement is acknowledged until the native owner has it, and an uncertain one never is", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "hosted-acknowledgement-"));
    const file = path.join(directory.path, "index.json");
    const now = new Date();
    const expiresAt = now.getTime() + 60_000;
    const results = new Map(
        [true, false].map((isVerified) => [isVerified, CallToolResultSchema.parse(previousTerminalResult("succeeded", isVerified))])
    );
    const settle = async (entry: DurableHostedCommandEntry, isCleanupVerified: boolean, acknowledge: () => Promise<void>) => {
        const acknowledged: string[] = [];
        const outcome = await new HostedCommandIndex(file).reconcileNative(entry, {
            acknowledgeHostedSettlement: async (submissionId) => {
                await acknowledge();
                acknowledged.push(submissionId);
            },
            recoverHostedTask: async () => ({
                task: {
                    taskId: entry.submissionId!.replaceAll("-", ""),
                    status: "completed",
                    createdAt: new Date(entry.createdAt).toISOString(),
                    lastUpdatedAt: now.toISOString(),
                    ttl: 60_000
                },
                result: results.get(isCleanupVerified)!,
                expiresAt
            })
        });
        return { outcome, acknowledged };
    };

    const verified = intent("1".repeat(64));
    new HostedCommandIndex(file).upsert(verified);
    const lost = await settle(verified, true, () => Promise.reject(new Error("connection lost")));
    assert.equal(lost.outcome.status, "settled", "a lost acknowledgement never changes the receipt");
    assert.deepEqual(lost.acknowledged, []);
    // A later process reads the same durable settlement and releases the record.
    const settled = new HostedCommandIndex(file).read().get(verified.key)!;
    const retried = await settle(settled, true, () => Promise.resolve());
    assert.deepEqual(retried.acknowledged, [verified.submissionId]);

    const uncertain = intent("2".repeat(64));
    new HostedCommandIndex(file).upsert(uncertain);
    const kept = await settle(uncertain, false, () => Promise.resolve());
    assert.equal(new HostedCommandIndex(file).read().get(uncertain.key)?.uncertain, true);
    assert.deepEqual(kept.acknowledged, []);
});

test("the indexes on a host are counted without creating or changing one", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-hosted-inspect-"));
    const environment = { HOME: root.path };
    const run = autodevRunDirectory(environment);
    assert.deepEqual(inspectHostedCommandIndexes([run, run]), []);
    assert.deepEqual(readdirSync(root.path), []);

    const now = Date.now();
    const file = hostedCommandIndexFile(environment, "orchestrator.commands");
    const index = new HostedCommandIndex(file);
    const release = now + 120_000;
    const uncertain = Array.from({ length: 63 }, (_, number) => ({
        ...intent(number.toString(16).padStart(64, "0")),
        status: "settled" as const,
        taskId: `native-${String(number)}`,
        expiresAt: now + 60_000,
        nativeResultExpiresAt: release + number,
        uncertain: true as const
    }));
    for (const entry of uncertain) index.upsert(entry);
    index.upsert(intent("e".repeat(64)));
    writeFileSync(hostedCommandIndexFile(environment, "worker.commands"), "{broken", { mode: 0o600 });
    const before = readFileSync(file, "utf8");

    const usages = inspectHostedCommandIndexes([run, run]);
    assert.equal(usages.length, 2);
    assert.ok(usages.includes(null), "an index that cannot be read is not an empty one");
    const full = usages.find((usage) => usage !== null);
    assert.deepEqual(full, { inProgress: 1, uncertain: 63, uncertainReleasedAt: release, bindings: 64, isFull: true });
    assert.throws(
        () => index.upsert(intent("f".repeat(64))),
        new RegExp(`1 in progress, 63 with an unknown outcome, the first of which stops counting at ${new Date(release).toISOString()}`, "u")
    );
    assert.equal(readFileSync(file, "utf8"), before);
});
