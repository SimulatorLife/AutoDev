import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { privateRead, readControlTokenFile } from "../src/shared/private-service-files.ts";

test("privateRead returns exact trimmed content, empty string for missing, and refuses unsafe or oversized files", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-private-service-read-"));
    const directory = path.join(root, "service");
    try {
        mkdirSync(directory, { mode: 0o700 });
        chmodSync(directory, 0o700);

        const missing = path.join(directory, "missing.txt");
        assert.equal(privateRead(missing), "");

        const valid = path.join(directory, "token.txt");
        const token = "a".repeat(64);
        writeFileSync(valid, `  ${token}\n`, { mode: 0o600 });
        chmodSync(valid, 0o600);
        assert.equal(privateRead(valid), token);
        assert.equal(readControlTokenFile(valid), token);

        assert.throws(() => privateRead(valid, 8), /Service file exceeds read capacity/u);

        const symlink = path.join(directory, "link.txt");
        symlinkSync(valid, symlink);
        assert.throws(() => privateRead(symlink), /Service file must be a private regular file/u);

        const hardlink = path.join(directory, "hardlink.txt");
        linkSync(valid, hardlink);
        assert.throws(() => privateRead(valid), /Service file must be a private regular file/u);
        rmSync(hardlink);

        if (process.platform !== "win32") {
            chmodSync(valid, 0o644);
            assert.throws(() => privateRead(valid), /Service file must be a private regular file/u);
            chmodSync(valid, 0o600);

            const fifo = path.join(directory, "fifo.txt");
            execFileSync("mkfifo", ["-m", "600", fifo]);
            assert.throws(() => privateRead(fifo), /Service file must be a private regular file/u);
        }

        const invalidUtf8 = path.join(directory, "invalid-utf8.txt");
        writeFileSync(invalidUtf8, Uint8Array.from([0xff, 0xfe]), { mode: 0o600 });
        chmodSync(invalidUtf8, 0o600);
        assert.throws(() => privateRead(invalidUtf8), /not valid UTF-8/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
