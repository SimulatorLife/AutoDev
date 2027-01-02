import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    appendFileSync,
    chmodSync,
    closeSync,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readSync,
    renameSync,
    rmSync,
    symlinkSync,
    truncateSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { atomicWriteSync } from "../../src/files/atomic-write.ts";
import { isPrivateOwnedDirectory, type PrivateFileReadFilesystem, readPrivateJsonFile, readPrivateTextFile } from "../../src/files/private-read.ts";

function makePrivateWorkspace(prefix: string): { readonly root: string; readonly directory: string; readonly cleanup: () => void } {
    const root = mkdtempSync(path.join(tmpdir(), prefix));
    const directory = path.join(root, "private");
    mkdirSync(directory, { mode: 0o700 });
    chmodSync(directory, 0o700);
    return {
        root,
        directory,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function writePrivateFile(file: string, content: string | Uint8Array): void {
    writeFileSync(file, content, { mode: 0o600 });
    chmodSync(file, 0o600);
}

test("readPrivateTextFile and readPrivateJsonFile return exact valid evidence including boundary sizes", () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-valid-");
    try {
        const emptyFile = path.join(directory, "empty.txt");
        writePrivateFile(emptyFile, "");
        const emptyResult = readPrivateTextFile(emptyFile, { maxBytes: 0, directoryPolicy: "private-owned" });
        assert.deepEqual(emptyResult, { ok: true, status: "ok", file: emptyFile, content: "", bytes: 0 });

        const exactJson = JSON.stringify({ version: 1, items: ["a", "b"] });
        const exactFile = path.join(directory, "exact.json");
        writePrivateFile(exactFile, exactJson);
        const exactBytes = Buffer.byteLength(exactJson, "utf8");

        const exactResult = readPrivateJsonFile(exactFile, { maxBytes: exactBytes, directoryPolicy: "private-owned" });
        assert.deepEqual(exactResult, {
            ok: true,
            status: "ok",
            file: exactFile,
            value: { version: 1, items: ["a", "b"] },
            bytes: exactBytes
        });

        const oneOver = readPrivateJsonFile(exactFile, { maxBytes: exactBytes - 1, directoryPolicy: "private-owned" });
        assert.equal(oneOver.ok, false);
        assert.equal(oneOver.status, "too_large");
        assert.equal(oneOver.maxBytes, exactBytes - 1);
    } finally {
        cleanup();
    }
});

test("returns deterministic missing, unsafe, too_large, and malformed outcomes", () => {
    const { root, directory, cleanup } = makePrivateWorkspace("autodev-private-read-outcomes-");
    try {
        const missingFile = path.join(directory, "does-not-exist.json");
        const missing = readPrivateJsonFile(missingFile, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(missing.ok, false);
        assert.equal(missing.status, "missing");

        const missingDirectoryFile = path.join(root, "absent-dir", "record.json");
        const missingDirectory = readPrivateJsonFile(missingDirectoryFile, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(missingDirectory.ok, false);
        assert.equal(missingDirectory.status, "missing");

        const validFile = path.join(directory, "record.json");
        writePrivateFile(validFile, '{"ok":true}');

        const symlink = path.join(directory, "symlink.json");
        symlinkSync(validFile, symlink);
        const symlinkResult = readPrivateJsonFile(symlink, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(symlinkResult.ok, false);
        assert.equal(symlinkResult.status, "unsafe");
        assert.equal(symlinkResult.reason, "symlink");

        const linkedDirectory = path.join(root, "linked-dir");
        symlinkSync(directory, linkedDirectory);
        assert.equal(isPrivateOwnedDirectory(linkedDirectory), false);
        const linkedDirectoryResult = readPrivateJsonFile(path.join(linkedDirectory, "record.json"), {
            maxBytes: 1024,
            directoryPolicy: "private-owned"
        });
        assert.equal(linkedDirectoryResult.ok, false);
        assert.equal(linkedDirectoryResult.status, "unsafe");
        assert.equal(linkedDirectoryResult.reason, "unsafe_parent_directory");

        const hardlink = path.join(directory, "hardlink.json");
        linkSync(validFile, hardlink);
        const hardlinkResult = readPrivateJsonFile(validFile, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(hardlinkResult.ok, false);
        assert.equal(hardlinkResult.status, "unsafe");
        assert.equal(hardlinkResult.reason, "multiple_links");
        rmSync(hardlink);

        const directoryAsFile = readPrivateTextFile(directory, { maxBytes: 1024, directoryPolicy: "none" });
        assert.equal(directoryAsFile.ok, false);
        assert.equal(directoryAsFile.status, "unsafe");
        assert.equal(directoryAsFile.reason, "not_regular_file");

        const invalidJson = path.join(directory, "bad.json");
        writePrivateFile(invalidJson, "{");
        const malformedJson = readPrivateJsonFile(invalidJson, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(malformedJson.ok, false);
        assert.equal(malformedJson.status, "malformed");
        assert.equal(malformedJson.reason, "invalid_json");

        const invalidUtf8 = path.join(directory, "bad-utf8.txt");
        writePrivateFile(invalidUtf8, Uint8Array.from([0xff, 0xfe, 0xfd]));
        const malformedUtf8 = readPrivateTextFile(invalidUtf8, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(malformedUtf8.ok, false);
        assert.equal(malformedUtf8.status, "malformed");
        assert.equal(malformedUtf8.reason, "invalid_utf8");

        const sparseHuge = path.join(directory, "sparse.json");
        writePrivateFile(sparseHuge, "{}");
        truncateSync(sparseHuge, 64 * 1024 * 1024);
        const sparseResult = readPrivateJsonFile(sparseHuge, { maxBytes: 4096, directoryPolicy: "private-owned" });
        assert.equal(sparseResult.ok, false);
        assert.equal(sparseResult.status, "too_large");

        const actualStat = lstatSync(validFile);
        const identityMismatch = readPrivateTextFile(validFile, {
            maxBytes: 1024,
            directoryPolicy: "private-owned",
            expectedIdentity: { dev: actualStat.dev, ino: actualStat.ino + 1 }
        });
        assert.equal(identityMismatch.ok, false);
        assert.equal(identityMismatch.status, "unsafe");
        assert.equal(identityMismatch.reason, "identity_mismatch");

        assert.throws(() => readPrivateTextFile(validFile, { maxBytes: -1, directoryPolicy: "none" }), RangeError);
        assert.throws(() => readPrivateTextFile(validFile, { maxBytes: Infinity, directoryPolicy: "none" }), RangeError);
    } finally {
        cleanup();
    }
});

test("enforces permissions, directory policy, and owner policy on POSIX", { skip: process.platform === "win32" }, () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-perms-");
    try {
        const file = path.join(directory, "record.json");
        writePrivateFile(file, '{"ok":true}');

        for (const mode of [0o644, 0o640, 0o604]) {
            chmodSync(file, mode);
            const result = readPrivateJsonFile(file, { maxBytes: 1024, directoryPolicy: "private-owned" });
            assert.equal(result.ok, false);
            assert.equal(result.status, "unsafe");
            assert.equal(result.reason, "insecure_permissions");
        }
        chmodSync(file, 0o600);

        chmodSync(directory, 0o755);
        assert.equal(isPrivateOwnedDirectory(directory), false);
        const strictDirectory = readPrivateJsonFile(file, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(strictDirectory.ok, false);
        assert.equal(strictDirectory.status, "unsafe");
        assert.equal(strictDirectory.reason, "unsafe_parent_directory");

        // Explicit directoryPolicy: "none" delegates parent check to caller while still enforcing private file mode.
        const relaxedDirectory = readPrivateJsonFile(file, { maxBytes: 1024, directoryPolicy: "none" });
        assert.equal(relaxedDirectory.ok, true);
        chmodSync(directory, 0o700);

        const wrongUid = (process.getuid?.() ?? 0) + 1;
        const wrongFileOwner = readPrivateJsonFile(file, {
            maxBytes: 1024,
            directoryPolicy: "none",
            ownerPolicy: { kind: "uid", uid: wrongUid }
        });
        assert.equal(wrongFileOwner.ok, false);
        assert.equal(wrongFileOwner.status, "unsafe");
        assert.equal(wrongFileOwner.reason, "wrong_owner");

        const wrongDirectoryOwner = readPrivateJsonFile(file, {
            maxBytes: 1024,
            directoryPolicy: "private-owned",
            ownerPolicy: { kind: "uid", uid: wrongUid }
        });
        assert.equal(wrongDirectoryOwner.ok, false);
        assert.equal(wrongDirectoryOwner.status, "unsafe");
        assert.equal(wrongDirectoryOwner.reason, "unsafe_parent_directory");
    } finally {
        cleanup();
    }
});

test("rejects a FIFO without blocking on POSIX", { skip: process.platform === "win32" }, () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-fifo-");
    try {
        const fifo = path.join(directory, "pipe.json");
        execFileSync("mkfifo", ["-m", "600", fifo]);
        const result = readPrivateJsonFile(fifo, { maxBytes: 1024, directoryPolicy: "private-owned" });
        assert.equal(result.ok, false);
        assert.equal(result.status, "unsafe");
        assert.equal(result.reason, "not_regular_file");
    } finally {
        cleanup();
    }
});

test("bounds actual reads when a file grows past maxBytes after fstat", () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-grow-over-");
    try {
        const file = path.join(directory, "growing.json");
        const initial = '{"a":1}';
        writePrivateFile(file, initial);

        let fstatCalls = 0;
        let bytesReadFromDescriptor = 0;
        const maxBytes = 64;
        const filesystem: PrivateFileReadFilesystem = {
            lstatSync,
            openSync,
            closeSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                fstatCalls += 1;
                if (fstatCalls === 1) {
                    // Grow far beyond maxBytes immediately after the pre-read fstat.
                    appendFileSync(file, "x".repeat(4096));
                }
                return stat;
            }) as typeof fstatSync,
            readSync: ((descriptor: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
                const count = readSync(descriptor, buffer, offset, length, position);
                bytesReadFromDescriptor += count;
                return count;
            }) as typeof readSync
        };

        const result = readPrivateJsonFile(file, {
            maxBytes,
            directoryPolicy: "private-owned",
            filesystem
        });
        assert.equal(result.ok, false);
        assert.equal(result.status, "too_large");
        assert.ok(bytesReadFromDescriptor <= maxBytes + 1, `expected bounded read <= ${maxBytes + 1} bytes, got ${bytesReadFromDescriptor}`);
    } finally {
        cleanup();
    }
});

test("rejects files that grow within maxBytes or are truncated mid-read", () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-mutated-");
    try {
        const growingFile = path.join(directory, "growing-within.json");
        writePrivateFile(growingFile, '{"a":1}');

        let growFstatCalls = 0;
        const growingFs: PrivateFileReadFilesystem = {
            lstatSync,
            openSync,
            closeSync,
            readSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                growFstatCalls += 1;
                if (growFstatCalls === 1) {
                    appendFileSync(growingFile, " ".repeat(3));
                }
                return stat;
            }) as typeof fstatSync
        };

        const grewWithinLimit = readPrivateJsonFile(growingFile, {
            maxBytes: 1024,
            directoryPolicy: "private-owned",
            filesystem: growingFs
        });
        assert.equal(grewWithinLimit.ok, false);
        assert.equal(grewWithinLimit.status, "unsafe");
        assert.equal(grewWithinLimit.reason, "changed_during_read");

        const truncatedFile = path.join(directory, "truncated.json");
        writePrivateFile(truncatedFile, '{"status":"complete","count":42}');

        let truncateFstatCalls = 0;
        const truncatingFs: PrivateFileReadFilesystem = {
            lstatSync,
            openSync,
            closeSync,
            readSync,
            fstatSync: ((descriptor: number, options?: unknown) => {
                const stat = fstatSync(descriptor, options as Parameters<typeof fstatSync>[1]);
                truncateFstatCalls += 1;
                if (truncateFstatCalls === 1) {
                    truncateSync(truncatedFile, 5);
                }
                return stat;
            }) as typeof fstatSync
        };

        const truncatedResult = readPrivateJsonFile(truncatedFile, {
            maxBytes: 1024,
            directoryPolicy: "private-owned",
            filesystem: truncatingFs
        });
        assert.equal(truncatedResult.ok, false);
        assert.equal(truncatedResult.status, "unsafe");
        assert.equal(truncatedResult.reason, "changed_during_read");
    } finally {
        cleanup();
    }
});

/**
A filesystem whose reader is overtaken: `replace` runs right after the open,
or right after the content was read, for as many reads as it is asked to.
*/
function overtakenFilesystem(moment: "opened" | "read", times: number, replace: () => void): PrivateFileReadFilesystem {
    let remaining = times;
    const overtake = () => {
        if (remaining === 0) return;
        remaining -= 1;
        replace();
    };
    return {
        lstatSync,
        fstatSync,
        closeSync,
        openSync: (...parameters: Parameters<typeof openSync>) => {
            const descriptor = openSync(...parameters);
            if (moment === "opened") overtake();
            return descriptor;
        },
        readSync: ((...parameters: Parameters<typeof readSync>) => {
            const count = readSync(...parameters);
            if (moment === "read" && count > 0) overtake();
            return count;
        }) as typeof readSync
    };
}

test("a file its owner atomically replaces during a read is read again, with every check repeated", { skip: process.platform === "win32" }, () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-replaced-");
    try {
        const file = path.join(directory, "state.json");
        const options = { maxBytes: 1024, directoryPolicy: "private-owned" } as const;
        for (const moment of ["opened", "read"] as const) {
            writePrivateFile(file, "old");
            const replaced = readPrivateTextFile(file, {
                ...options,
                filesystem: overtakenFilesystem(moment, 1, () => atomicWriteSync(file, "new content", { mode: 0o600 }))
            });
            assert.ok(replaced.ok, `${moment}: ${replaced.ok ? "" : replaced.detail}`);
            assert.equal(replaced.content, "new content", moment);
        }

        writePrivateFile(file, "old");
        const exposed = readPrivateTextFile(file, {
            ...options,
            filesystem: overtakenFilesystem("opened", 1, () => atomicWriteSync(file, "exposed", { mode: 0o644 }))
        });
        assert.ok(!exposed.ok && exposed.status === "unsafe");
        if (process.platform !== "win32")
            assert.equal(exposed.reason, "insecure_permissions", "the replacement passes no check the first file passed");

        writePrivateFile(file, "old");
        const removed = readPrivateTextFile(file, { ...options, filesystem: overtakenFilesystem("opened", 1, () => rmSync(file)) });
        assert.equal(removed.status, "missing");

        writePrivateFile(file, "0");
        let writes = 0;
        const rewrite = () => {
            writes += 1;
            atomicWriteSync(file, String(writes), { mode: 0o600 });
        };
        const restless = readPrivateTextFile(file, { ...options, filesystem: overtakenFilesystem("opened", Infinity, rewrite) });
        assert.ok(!restless.ok && restless.status === "unsafe");
        assert.equal(restless.reason, "replaced", "a file that never settles is refused, not read forever");
        assert.ok(writes <= 10);
    } finally {
        cleanup();
    }
});

test("a rotated private parent cannot leave a stale descriptor authoritative", { skip: process.platform === "win32" }, () => {
    const { root, directory, cleanup } = makePrivateWorkspace("autodev-private-read-parent-rotation-");
    try {
        const file = path.join(directory, "state.json");
        for (const moment of ["opened", "read"] as const) {
            for (const exactIdentity of [false, true]) {
                writePrivateFile(file, "old");
                const identity = lstatSync(file, { bigint: true });
                const archived = path.join(root, "archived-" + moment + String(exactIdentity));
                const result = readPrivateTextFile(file, {
                    maxBytes: 1024,
                    directoryPolicy: "private-owned",
                    ...(exactIdentity && { expectedIdentity: { dev: identity.dev, ino: identity.ino } }),
                    filesystem: overtakenFilesystem(moment, 1, () => {
                        renameSync(directory, archived);
                        mkdirSync(directory, { mode: 0o700 });
                        writePrivateFile(file, "new content");
                    })
                });
                if (exactIdentity) {
                    assert.ok(!result.ok && result.status === "unsafe");
                    assert.equal(result.reason, "identity_mismatch");
                } else {
                    assert.ok(result.ok);
                    assert.equal(result.content, "new content");
                }
            }
        }
    } finally {
        cleanup();
    }
});

test("a private-owned parent made public during a read is refused", { skip: process.platform === "win32" }, () => {
    const { directory, cleanup } = makePrivateWorkspace("autodev-private-read-parent-mode-");
    try {
        const file = path.join(directory, "state.json");
        writePrivateFile(file, "private content");
        const result = readPrivateTextFile(file, {
            maxBytes: 1024,
            directoryPolicy: "private-owned",
            filesystem: overtakenFilesystem("read", 1, () => chmodSync(directory, 0o755))
        });
        assert.ok(!result.ok && result.status === "unsafe");
        assert.equal(result.reason, "unsafe_parent_directory");
    } finally {
        cleanup();
    }
});
