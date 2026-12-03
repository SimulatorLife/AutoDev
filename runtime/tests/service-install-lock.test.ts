import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { withInstallLock } from "../src/platform/mcp-gateway-service.ts";

test("service installation records its owner and rejects concurrent installs", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-install-lock-"));
    const lock = path.join(directory, "install.lock");
    try {
        await withInstallLock(directory, async () => {
            const owner = JSON.parse(readFileSync(path.join(lock, "owner.json"), "utf8"));
            assert.equal(owner.pid, process.pid);
            assert.ok(Number.isFinite(Date.parse(owner.createdAt)));
            await assert.rejects(
                withInstallLock(directory, async () => assert.fail("concurrent install entered")),
                /recorded PID \d+ is live/u
            );
        });
        assert.equal(existsSync(lock), false);
        await assert.rejects(
            withInstallLock(directory, async () => {
                throw new Error("fixture failure");
            }),
            /fixture failure/u
        );
        assert.equal(existsSync(lock), false);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("unrecorded install locks remain protected and explain recovery", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-install-lock-"));
    const lock = path.join(directory, "install.lock");
    try {
        mkdirSync(lock, { mode: 0o700 });
        await assert.rejects(
            withInstallLock(directory, async () => assert.fail("unknown lock was taken over")),
            /lock has no recorded owner/u
        );
        assert.equal(existsSync(lock), true);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("a previous owner does not remove a replacement lock", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-install-lock-"));
    const lock = path.join(directory, "install.lock");
    try {
        await withInstallLock(directory, async () => {
            renameSync(lock, path.join(directory, "old-lock"));
            mkdirSync(lock, { mode: 0o700 });
        });
        assert.equal(existsSync(lock), true);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
