import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readPrivateDiagnosticJson, readPrivateDiagnosticJsonResult } from "../../src/diagnostics/private-json.ts";

test("reads JSON from a private regular file", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-private-diagnostic-json-"));
    const directory = path.join(home, "state");
    const file = path.join(directory, "state.json");
    try {
        mkdirSync(directory, { mode: 0o700 });
        chmodSync(directory, 0o700);
        writeFileSync(file, JSON.stringify({ version: 1 }), { mode: 0o600 });
        chmodSync(file, 0o600);

        assert.deepEqual(readPrivateDiagnosticJson(file), { version: 1 });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("fails closed for unavailable, malformed, shared, linked, or oversized diagnostic JSON", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-private-diagnostic-json-"));
    const directory = path.join(home, "state");
    const file = path.join(directory, "state.json");
    try {
        mkdirSync(directory, { mode: 0o700 });
        chmodSync(directory, 0o700);
        assert.equal(readPrivateDiagnosticJson(file), null);

        writeFileSync(file, "{", { mode: 0o600 });
        chmodSync(file, 0o600);
        assert.equal(readPrivateDiagnosticJson(file), null);

        writeFileSync(file, JSON.stringify({ version: 1 }), { mode: 0o600 });
        chmodSync(file, 0o644);
        assert.equal(readPrivateDiagnosticJson(file), null);
        chmodSync(file, 0o600);

        chmodSync(directory, 0o755);
        assert.equal(readPrivateDiagnosticJson(file), null);
        chmodSync(directory, 0o700);

        const symlink = path.join(directory, "symlink.json");
        symlinkSync(file, symlink);
        assert.equal(readPrivateDiagnosticJson(symlink), null);

        const hardlink = path.join(directory, "hardlink.json");
        linkSync(file, hardlink);
        assert.equal(readPrivateDiagnosticJson(file), null);

        const oversized = path.join(directory, "oversized.json");
        writeFileSync(oversized, "x".repeat(1_048_577), { mode: 0o600 });
        chmodSync(oversized, 0o600);
        assert.equal(readPrivateDiagnosticJson(oversized), null);
        assert.equal(readPrivateDiagnosticJsonResult(oversized).status, "too_large");
        assert.equal(readPrivateDiagnosticJson(directory), null);
        assert.equal(readPrivateDiagnosticJsonResult(directory).status, "unsafe");

        const invalidUtf8 = path.join(directory, "invalid-utf8.json");
        writeFileSync(invalidUtf8, Uint8Array.from([0xff, 0xfe]), { mode: 0o600 });
        chmodSync(invalidUtf8, 0o600);
        assert.equal(readPrivateDiagnosticJson(invalidUtf8), null);
        assert.equal(readPrivateDiagnosticJsonResult(invalidUtf8).status, "malformed");

        if (process.platform !== "win32") {
            const fifo = path.join(directory, "fifo.json");
            execFileSync("mkfifo", ["-m", "600", fifo]);
            assert.equal(readPrivateDiagnosticJson(fifo), null);
            assert.equal(readPrivateDiagnosticJsonResult(fifo).status, "unsafe");
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
