import assert from "node:assert/strict";
import { closeSync, mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { DirectoryLeaseThreadError, isPathWithin, tryAcquireDirectoryLease } from "../../src/files/index.ts";

if (isMainThread) {
    test("read-only Data imports work in workers while native leases belong to the process main thread", async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-directory-lease-thread-"));
        const directory = realpathSync(root.path);
        const lease = tryAcquireDirectoryLease(directory, "exclusive");
        assert.notEqual(lease, null);
        try {
            for (let index = 0; index < 2; index += 1) {
                await new Promise<void>((resolve, reject) => {
                    const worker = new Worker(new URL(import.meta.url), { workerData: directory, execArgv: [] });
                    let receipt: unknown;
                    worker.once("message", (message: unknown) => {
                        receipt = message;
                    });
                    worker.once("error", reject);
                    worker.once("exit", (code) => {
                        try {
                            assert.equal(code, 0);
                            assert.deepEqual(receipt, { readOnly: true, refused: true });
                            resolve();
                        } catch (error) {
                            reject(error);
                        }
                    });
                });
            }
            assert.equal(tryAcquireDirectoryLease(directory, "exclusive"), null);
        } finally {
            closeSync(lease!);
        }
        const renewed = tryAcquireDirectoryLease(directory, "exclusive");
        assert.notEqual(renewed, null);
        closeSync(renewed!);
    });
} else {
    const directory = workerData as string;
    assert.equal(isPathWithin(directory, path.join(directory, "child")), true);
    assert.throws(() => tryAcquireDirectoryLease(directory, "exclusive"), DirectoryLeaseThreadError);
    parentPort!.postMessage({ readOnly: true, refused: true });
}
