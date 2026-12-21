import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import {
    defaultPlaytestArtifactsRoot,
    PlaytestArtifactConfigError,
    PlaytestArtifactExpiredError,
    PlaytestArtifactFormatError,
    PlaytestArtifactIntegrityError,
    PlaytestArtifactMissingError,
    PlaytestArtifactNotAuthorizedError,
    PlaytestArtifactOversizedError,
    PlaytestArtifactStore
} from "../src/playtesting/artifact-store.ts";

function createTemporaryDirectory(prefix: string): {
    readonly root: string;
    readonly cleanup: () => void;
} {
    const raw = mkdtempSync(path.join(tmpdir(), prefix));
    const root = realpathSync(raw);
    return {
        root,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

test("PlaytestArtifactStore constructor validates workspace, root, and owner permissions", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-init-");
    try {
        // Rejects invalid workspaceId formats
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: root,
                    workspaceId: "invalid"
                }),
            PlaytestArtifactConfigError
        );
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: root,
                    workspaceId: "../traversal"
                }),
            PlaytestArtifactConfigError
        );
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: root,
                    workspaceId: "owner/../escaped"
                }),
            PlaytestArtifactConfigError
        );

        // Rejects non-existent root directory when explicitly supplied
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: path.join(root, "non-existent"),
                    workspaceId: "test-owner/test-repo"
                }),
            PlaytestArtifactConfigError
        );

        // Rejects relative rootDirectory
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: "relative/path",
                    workspaceId: "test-owner/test-repo"
                }),
            PlaytestArtifactConfigError
        );

        // Valid constructor binds workspace and creates workspace directory with 0o700 mode
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "test-owner/test-repo"
        });
        assert.equal(store.boundWorkspaceId(), "test-owner/test-repo");
        assert.equal(store.rootDirectory(), root);

        const workspaceDirectory = path.join(root, "test-owner", "test-repo");
        assert.ok(existsSync(workspaceDirectory));
        const stat = statSync(workspaceDirectory);
        assert.equal(stat.mode & 0o777, 0o700);
    } finally {
        cleanup();
    }
});

test("maxBytes accepts the largest safe integer and rejects unsafe values", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-max-bytes-");
    try {
        assert.doesNotThrow(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: root,
                    workspaceId: "limits/max-safe",
                    maxBytes: Number.MAX_SAFE_INTEGER
                })
        );
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: root,
                    workspaceId: "limits/unsafe",
                    maxBytes: Number.MAX_SAFE_INTEGER + 1
                }),
            PlaytestArtifactConfigError
        );
        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: root,
                    workspaceId: "limits/zero",
                    maxBytes: 0
                }),
            PlaytestArtifactConfigError
        );
    } finally {
        cleanup();
    }
});

test("PlaytestArtifactStore rejects symlink rootDirectory", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-symlink-root-");
    try {
        const realDirectory = path.join(root, "real");
        mkdirSync(realDirectory, 0o700);
        const symlinkPath = path.join(root, "symlink-dir");
        symlinkSync(realDirectory, symlinkPath, "dir");

        assert.throws(
            () =>
                new PlaytestArtifactStore({
                    rootDirectory: symlinkPath,
                    workspaceId: "test-owner/test-repo"
                }),
            PlaytestArtifactConfigError
        );
    } finally {
        cleanup();
    }
});

test("PlaytestArtifactStore defaults to CODEX_HOME/playtesting/artifacts", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-default-root-");
    const originalCodexHome = process.env.CODEX_HOME;
    try {
        process.env.CODEX_HOME = root;
        assert.equal(defaultPlaytestArtifactsRoot(), path.join(root, "playtesting", "artifacts"));

        const store = new PlaytestArtifactStore({
            workspaceId: "test-owner/test-repo"
        });
        assert.equal(store.rootDirectory(), realpathSync(path.join(root, "playtesting", "artifacts")));
    } finally {
        if (originalCodexHome === undefined) {
            delete process.env.CODEX_HOME;
        } else {
            process.env.CODEX_HOME = originalCodexHome;
        }
        cleanup();
    }
});

test("referenceForId resolves only opaque metadata inside its workspace", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-artifact-ref-"));
    try {
        const store = new PlaytestArtifactStore({
            workspaceId: "owner/game",
            rootDirectory: root
        });
        const written = store.writeWindow({
            entries: [{ step: 1, action: "wait" }]
        });
        assert.deepEqual(store.referenceForId(written.reference.artifactId), written.reference);
        assert.equal(store.referenceForId("../outside"), null);
        assert.equal(store.referenceForId("unknown-artifact"), null);

        const otherWorkspace = new PlaytestArtifactStore({
            workspaceId: "owner/other",
            rootDirectory: root
        });
        assert.equal(otherWorkspace.referenceForId(written.reference.artifactId), null);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("atomic and idempotent content writes for blobs and windows", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-idempotent-");
    try {
        const nowTime = 1_000_000;
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "acme/racing-game",
            now: () => nowTime
        });

        const payload = new TextEncoder().encode("replay-trace-data-frame-1");
        const writeResult1 = store.writeArtifact({
            mediaType: "application/octet-stream",
            bytes: payload
        });

        assert.ok(writeResult1.reference.artifactId);
        assert.equal(writeResult1.reference.bytes, payload.byteLength);
        assert.equal(writeResult1.reference.mediaType, "application/octet-stream");
        assert.equal(writeResult1.createdAt, 1_000_000);

        // Reading the artifact verifies content and returns matching bytes
        const readResult1 = store.readArtifact(writeResult1.reference);
        assert.deepEqual(readResult1.bytes, payload);
        assert.equal(readResult1.reference.artifactId, writeResult1.reference.artifactId);

        // Idempotent write with exact same content returns same reference
        const writeResult2 = store.writeArtifact({
            mediaType: "application/octet-stream",
            bytes: payload
        });
        assert.equal(writeResult2.reference.artifactId, writeResult1.reference.artifactId);
        assert.equal(writeResult2.createdAt, writeResult1.createdAt);

        // Window write is also atomic and idempotent
        const windowEntries = [
            { step: 1, action: "steer-left", reward: 0.5 },
            { step: 2, action: "accelerate", reward: 1 }
        ];
        const windowResult1 = store.writeWindow({
            entries: windowEntries
        });
        assert.equal(windowResult1.lineCount, 2);

        const windowRead1 = store.readWindow(windowResult1.reference);
        assert.equal(windowRead1.lineCount, 2);
        const lines = new TextDecoder()
            .decode(windowRead1.bytes)
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l));
        assert.deepEqual(lines, windowEntries);

        // Writing identical window is idempotent
        const windowResult2 = store.writeWindow({
            entries: windowEntries
        });
        assert.equal(windowResult2.reference.artifactId, windowResult1.reference.artifactId);

        // Writing same artifactId with different content fails integrity verification
        assert.throws(
            () =>
                store.writeArtifact({
                    artifactId: writeResult1.reference.artifactId,
                    mediaType: "application/octet-stream",
                    bytes: new TextEncoder().encode("different-content")
                }),
            PlaytestArtifactIntegrityError
        );
    } finally {
        cleanup();
    }
});

test("content tamper and hash mismatch detection", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-tamper-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "acme/racing-game"
        });

        const payload = new TextEncoder().encode("original-unmodified-content");
        const writeResult = store.writeArtifact({
            mediaType: "text/plain",
            bytes: payload
        });

        assert.equal(store.state(writeResult.reference), "present");

        // Tamper with on-disk blob bytes
        const sha256 = writeResult.reference.sha256;
        const blobFile = path.join(root, "acme", "racing-game", "blobs", sha256.slice(0, 2), sha256);
        assert.ok(existsSync(blobFile));
        writeFileSync(blobFile, new TextEncoder().encode("tampered-tampered-content!!"));

        // State reflects corrupted
        assert.equal(store.state(writeResult.reference), "corrupted");

        // Reading throws PlaytestArtifactIntegrityError
        assert.throws(() => store.readArtifact(writeResult.reference), PlaytestArtifactIntegrityError);

        // Tamper with window on disk
        const windowResult = store.writeWindow({
            entries: [{ step: 1, event: "start" }]
        });
        const windowFile = path.join(root, "acme", "racing-game", "windows", `${windowResult.reference.artifactId}.jsonl`);
        assert.ok(existsSync(windowFile));
        writeFileSync(windowFile, new TextEncoder().encode('{"tampered":true}\n'));

        assert.equal(store.state(windowResult.reference), "corrupted");
        assert.throws(() => store.readWindow(windowResult.reference), PlaytestArtifactIntegrityError);
    } finally {
        cleanup();
    }
});

test("malformed persisted metadata is rejected field by field and never authorizes a read", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-metadata-schema-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "acme/racing-game"
        });
        const { reference } = store.writeArtifact({
            artifactId: "schema-probe",
            mediaType: "text/plain",
            bytes: new TextEncoder().encode("schema-probe-content")
        });
        const metadataFile = path.join(root, "acme", "racing-game", "refs", "schema-probe.json");
        const valid = JSON.parse(readFileSync(metadataFile, "utf8")) as Record<string, unknown>;
        const malformed: readonly [string, unknown][] = [
            ["kind", "directory"],
            ["sha256", "not-a-digest"],
            ["bytes", -1],
            ["bytes", 1.5],
            ["lineCount", "3"],
            ["mediaType", ""],
            ["createdAt", null],
            ["pendingCommitId", "../escape"]
        ];
        for (const [field, value] of malformed) {
            writeFileSync(metadataFile, JSON.stringify({ ...valid, [field]: value }), { mode: 0o600 });
            assert.throws(
                () => store.referenceForId("schema-probe"),
                (error: unknown) => error instanceof PlaytestArtifactFormatError && error.message.includes(field),
                `${field}=${JSON.stringify(value)} must be rejected`
            );
            assert.equal(store.state(reference), "not-authorized");
        }

        writeFileSync(metadataFile, JSON.stringify({ ...valid, unexpected: "ignored" }), { mode: 0o600 });
        assert.deepEqual(store.referenceForId("schema-probe"), reference);
        assert.equal(store.state(reference), "present");
    } finally {
        cleanup();
    }
});

test("duplicate refs sharing blob content and independent deletion", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-duplicate-refs-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "acme/racing-game"
        });

        const bytes = new TextEncoder().encode("shared-content-between-refs");
        const reference1 = store.writeArtifact({
            artifactId: "ref-alpha",
            mediaType: "application/octet-stream",
            bytes
        }).reference;

        const reference2 = store.writeArtifact({
            artifactId: "ref-beta",
            mediaType: "application/octet-stream",
            bytes
        }).reference;

        assert.equal(reference1.sha256, reference2.sha256);
        assert.notEqual(reference1.artifactId, reference2.artifactId);

        // Both read successfully
        assert.deepEqual(store.readArtifact(reference1).bytes, bytes);
        assert.deepEqual(store.readArtifact(reference2).bytes, bytes);

        // Remove ref1: backing blob is preserved because ref2 still points to it
        const removeResult1 = store.remove(reference1);
        assert.equal(removeResult1.removed, true);
        assert.equal(store.state(reference1), "not-authorized");
        assert.equal(store.state(reference2), "present");
        assert.deepEqual(store.readArtifact(reference2).bytes, bytes);

        // Remove ref2: now backing blob is removed
        const removeResult2 = store.remove(reference2);
        assert.equal(removeResult2.removed, true);
        assert.equal(store.state(reference2), "not-authorized");

        const blobFile = path.join(root, "acme", "racing-game", "blobs", reference1.sha256.slice(0, 2), reference1.sha256);
        assert.equal(existsSync(blobFile), false);
    } finally {
        cleanup();
    }
});

test("workspace isolation enforces authorization boundaries", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-isolation-");
    try {
        const storeA = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "org-a/project-1"
        });
        const storeB = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "org-b/project-2"
        });

        const blobPayload = new TextEncoder().encode("org-a-private-trace");
        const referenceA = storeA.writeArtifact({
            mediaType: "application/octet-stream",
            bytes: blobPayload
        }).reference;

        const windowReferenceA = storeA.writeWindow({
            entries: [{ secret: "org-a-step" }]
        }).reference;

        // Store B cannot read store A's blob
        assert.equal(storeB.state(referenceA), "not-authorized");
        assert.throws(() => storeB.readArtifact(referenceA), PlaytestArtifactNotAuthorizedError);

        // Store B cannot read store A's window
        assert.equal(storeB.state(windowReferenceA), "not-authorized");
        assert.throws(() => storeB.readWindow(windowReferenceA), PlaytestArtifactNotAuthorizedError);

        // Store B cannot remove store A's artifact
        const removeResult = storeB.remove(referenceA);
        assert.equal(removeResult.removed, false);
        assert.equal(removeResult.reason, "not-authorized");

        // Store A can still read its own artifact
        assert.deepEqual(storeA.readArtifact(referenceA).bytes, blobPayload);
    } finally {
        cleanup();
    }
});

test("path traversal and malicious artifact id rejection", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-traversal-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "trusted/workspace"
        });

        // Invalid/traversal artifactId in writeArtifact
        assert.throws(
            () =>
                store.writeArtifact({
                    artifactId: "../escaped",
                    mediaType: "text/plain",
                    bytes: new TextEncoder().encode("bad")
                }),
            PlaytestArtifactFormatError
        );

        assert.throws(
            () =>
                store.writeArtifact({
                    artifactId: "../../etc/passwd",
                    mediaType: "text/plain",
                    bytes: new TextEncoder().encode("bad")
                }),
            PlaytestArtifactFormatError
        );

        // Calling readArtifact with traversal artifactId
        const traversalReference = {
            artifactId: "../../etc/shadow",
            sha256: "0".repeat(64),
            bytes: 10,
            mediaType: "text/plain"
        };
        assert.equal(store.state(traversalReference), "not-authorized");
        assert.throws(() => store.readArtifact(traversalReference), PlaytestArtifactNotAuthorizedError);
    } finally {
        cleanup();
    }
});

test("symlink escape prevention on storage files", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-symlink-escape-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "test-org/repo"
        });

        const payload = new TextEncoder().encode("valid-content");
        const writeResult = store.writeArtifact({
            mediaType: "text/plain",
            bytes: payload
        });

        // Replace the blob file with a symlink to an outside file
        const sha256 = writeResult.reference.sha256;
        const blobFile = path.join(root, "test-org", "repo", "blobs", sha256.slice(0, 2), sha256);
        const outsideFile = path.join(root, "outside-secret.txt");
        writeFileSync(outsideFile, "secret-outside-content\n");

        unlinkSync(blobFile);
        symlinkSync(outsideFile, blobFile);

        // Reading the symlinked file must fail with configuration error, not leak content
        assert.throws(() => store.readArtifact(writeResult.reference), PlaytestArtifactConfigError);
    } finally {
        cleanup();
    }
});

test("enforces maximum payload and window line limits", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-bounds-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "limits/test",
            maxBytes: 1024,
            maxWindowLineBytes: 100,
            maxWindowBytes: 500,
            maxWindowSteps: 3
        });

        // Blob payload larger than maxBytes
        assert.throws(
            () =>
                store.writeArtifact({
                    mediaType: "application/octet-stream",
                    bytes: new Uint8Array(2000)
                }),
            PlaytestArtifactOversizedError
        );

        // Window line exceeding maxWindowLineBytes
        const longString = "x".repeat(150);
        assert.throws(
            () =>
                store.writeWindow({
                    entries: [{ line: longString }]
                }),
            PlaytestArtifactOversizedError
        );

        // Window total steps exceeding maxWindowSteps
        assert.throws(
            () =>
                store.writeWindow({
                    entries: [1, 2, 3, 4]
                }),
            PlaytestArtifactOversizedError
        );
    } finally {
        cleanup();
    }
});

test("partial evidence preservation on failed window writes", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-partial-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "partial/evidence",
            maxWindowLineBytes: 50
        });

        const entries = [
            { step: 1, text: "valid line 1" },
            { step: 2, text: "valid line 2" },
            { step: 3, text: "x".repeat(100) } // Exceeds 50 bytes line limit
        ];

        // Writing fails on step 3
        assert.throws(() => store.writeWindow({ entries }), PlaytestArtifactOversizedError);

        // A .tmp scratch file must exist in windows directory containing the first 2 lines
        const windowsDirectory = path.join(root, "partial", "evidence", "windows");
        assert.ok(existsSync(windowsDirectory));
        const temporaryFiles = readdirSync(windowsDirectory).filter((f) => f.includes(".tmp."));
        assert.ok(temporaryFiles.length > 0, "At least one .tmp scratch file must be preserved");
        const firstTemporary = temporaryFiles[0];
        assert.ok(firstTemporary !== undefined);

        const scratchContent = readFileSync(path.join(windowsDirectory, firstTemporary), "utf8");
        assert.ok(scratchContent.includes("valid line 1"));
        assert.ok(scratchContent.includes("valid line 2"));

        // Check permissions on the scratch file (0o600)
        const scratchStat = statSync(path.join(windowsDirectory, firstTemporary));
        assert.equal(scratchStat.mode & 0o777, 0o600);
    } finally {
        cleanup();
    }
});

test("human responses are blocked from generic LLM store", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-human-blocked-");
    try {
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "test/human-check"
        });

        // Rejects human response media type
        assert.throws(
            () =>
                store.writeArtifact({
                    mediaType: "application/x-autodev-human-response+json",
                    bytes: new TextEncoder().encode("{}")
                }),
            PlaytestArtifactFormatError
        );

        // Rejects participant response schema in window entry
        assert.throws(
            () =>
                store.writeWindow({
                    entries: [
                        {
                            schema: "autodev-human-experience-response-v1",
                            pseudonymousParticipantId: "p-42",
                            enjoyment: 3
                        }
                    ]
                }),
            PlaytestArtifactFormatError
        );
    } finally {
        cleanup();
    }
});

test("missing and expired states with explicit error classes", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-states-");
    try {
        let now = 1_000_000;
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "test/states",
            retentionMs: 50_000,
            now: () => now
        });

        const reference = store.writeArtifact({
            mediaType: "text/plain",
            bytes: new TextEncoder().encode("temporary-item")
        }).reference;

        assert.equal(store.state(reference), "present");

        // Manually delete blob to simulate missing state
        const blobFile = path.join(root, "test", "states", "blobs", reference.sha256.slice(0, 2), reference.sha256);
        unlinkSync(blobFile);

        assert.equal(store.state(reference), "missing");
        assert.throws(() => store.readArtifact(reference), PlaytestArtifactMissingError);

        // Advance clock past retention window
        now = 1_060_000;
        assert.equal(store.state(reference), "expired");
        assert.throws(() => store.readArtifact(reference), PlaytestArtifactExpiredError);
    } finally {
        cleanup();
    }
});

test("pending artifact references finalize idempotently and remain workspace-bound", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-pending-commit-");
    try {
        let now = 100_000;
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "test/retention",
            retentionMs: 10_000,
            now: () => now
        });
        const first = store.writeArtifact({
            artifactId: "pending-packet-1",
            mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
            bytes: new TextEncoder().encode("packet-one"),
            pendingCommitId: "batch-1"
        }).reference;
        now += 1;
        const second = store.writeArtifact({
            artifactId: "pending-packet-2",
            mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
            bytes: new TextEncoder().encode("packet-two"),
            pendingCommitId: "batch-2"
        }).reference;
        const committed = store.writeArtifact({
            artifactId: "committed-packet",
            mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
            bytes: new TextEncoder().encode("packet-committed")
        }).reference;
        const reused = store.writeArtifact({
            artifactId: "legacy-packet",
            mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
            bytes: new TextEncoder().encode("legacy-packet")
        }).reference;
        store.writeArtifact({
            artifactId: reused.artifactId,
            mediaType: reused.mediaType,
            bytes: new TextEncoder().encode("legacy-packet"),
            pendingCommitId: "batch-legacy"
        });
        assert.equal(store.markArtifactCommitted(reused, "batch-legacy"), true);

        const page = store.listPendingArtifacts({
            mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
            limit: 1
        });
        assert.equal(page.truncated, true);
        assert.deepEqual(
            page.entries.map((entry) => entry.reference.artifactId),
            [first.artifactId]
        );
        assert.equal(page.entries[0]?.pendingCommitId, "batch-1");
        assert.equal(store.markArtifactCommitted(first, "batch-1"), true);
        assert.equal(store.markArtifactCommitted(first, "batch-1"), false);
        assert.throws(() => store.markArtifactCommitted(second, "another-batch"), /pending-commit identity/u);
        assert.equal(store.markArtifactCommitted(committed, "batch-3"), false);
        assert.deepEqual(
            store
                .listPendingArtifacts({
                    mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
                    limit: 10
                })
                .entries.map((entry) => entry.reference.artifactId),
            [second.artifactId]
        );

        const oldMetadataPath = path.join(root, "test", "retention", "refs", "committed-packet.json");
        const oldMetadata = JSON.parse(readFileSync(oldMetadataPath, "utf8")) as {
            pendingCommitId?: string | null;
        } & Record<string, unknown>;
        delete oldMetadata.pendingCommitId;
        writeFileSync(oldMetadataPath, JSON.stringify(oldMetadata), {
            mode: 0o600
        });
        assert.equal(store.referenceForId(committed.artifactId)?.sha256, committed.sha256);
        assert.equal(
            store
                .listPendingArtifacts({
                    mediaType: "application/vnd.autodev.playtest-evidence-packet+json",
                    limit: 10
                })
                .entries.some((entry) => entry.reference.artifactId === committed.artifactId),
            false
        );
    } finally {
        cleanup();
    }
});

test("cleanup removes expired references, blobs, and windows while preserving active ones", () => {
    const { root, cleanup } = createTemporaryDirectory("artifact-store-cleanup-");
    try {
        let now = 100_000;
        const store = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: "test/retention",
            retentionMs: 10_000,
            now: () => now
        });

        // Write item 1 at t=100,000 (expires at t=110,000)
        const reference1 = store.writeArtifact({
            artifactId: "item-1",
            mediaType: "text/plain",
            bytes: new TextEncoder().encode("item-1-data")
        }).reference;

        const windowReference1 = store.writeWindow({
            artifactId: "window-1",
            entries: [{ line: "w1" }]
        }).reference;

        // Advance time to t=105,000 and write item 2 (expires at t=115,000)
        now = 105_000;
        const reference2 = store.writeArtifact({
            artifactId: "item-2",
            mediaType: "text/plain",
            bytes: new TextEncoder().encode("item-2-data")
        }).reference;

        // Advance time to t=112,000 (item-1 and window-1 are expired, item-2 is active)
        now = 112_000;
        assert.equal(store.state(reference1), "expired");
        assert.equal(store.state(windowReference1), "expired");
        assert.equal(store.state(reference2), "present");

        const cleanupResult = store.cleanup(now);
        assert.equal(cleanupResult.removedRefs, 2);
        assert.equal(cleanupResult.removedBlobs, 1);
        assert.equal(cleanupResult.removedWindows, 1);
        assert.deepEqual(cleanupResult.expiredRefs.slice().sort(compareStrings), ["item-1", "window-1"]);

        // After cleanup, expired items are not-authorized (metadata deleted)
        assert.equal(store.state(reference1), "not-authorized");
        assert.equal(store.state(windowReference1), "not-authorized");

        // Item 2 remains present and readable
        assert.equal(store.state(reference2), "present");
        assert.deepEqual(store.readArtifact(reference2).bytes, new TextEncoder().encode("item-2-data"));
    } finally {
        cleanup();
    }
});
