import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { antigravitySessionDirectoryName } from "../src/acp/antigravity-session-data.ts";
import { removeExpiredAntigravitySessionData, SESSION_DATA_RETENTION_MS } from "../src/xacpx/antigravity-session-sweep.ts";

const NOW = Date.parse("2026-12-31T00:00:00.000Z");
const OLD = new Date(NOW - SESSION_DATA_RETENTION_MS - 1000);
const RECENT = new Date(NOW - SESSION_DATA_RETENTION_MS + 60_000);

function fixture() {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-antigravity-data-"));
    const root = path.join(temporary.path, ".gemini");
    mkdirSync(root);
    const add = (name: string, directoryAt: Date, stateAt = directoryAt) => {
        const directory = path.join(root, name);
        mkdirSync(path.join(directory, "brain"), { recursive: true });
        writeFileSync(path.join(directory, "conversation_summaries.db-wal"), "state");
        for (const entry of ["brain", "conversation_summaries.db-wal"]) utimesSync(path.join(directory, entry), stateAt, stateAt);
        utimesSync(directory, directoryAt, directoryAt);
        return name;
    };
    return { home: temporary.path, add, names: () => readdirSync(root).toSorted(compareStrings), [Symbol.dispose]: () => temporary.remove() };
}

const session = (id: string) => antigravitySessionDirectoryName("/home/test/.autodev", id);
const sweep = (home: string, commandLines: string | null) =>
    removeExpiredAntigravitySessionData(home, { now: NOW, listCommandLines: async () => commandLines });

test("only a managed session's own directory expires, and only when nothing wrote to it or runs with it", async () => {
    using data = fixture();
    data.add(session("finished"), OLD);
    data.add(`${session("cut-short")}.expired`, RECENT);
    const kept = [
        data.add(session("running"), OLD),
        data.add(session("recent"), RECENT),
        // A turn updates the state file and leaves the directory's own time alone.
        data.add(session("long-lived"), OLD, RECENT),
        data.add("antigravity", OLD),
        data.add("antigravity-cli", OLD),
        data.add("autodev-acp-notes", OLD)
    ];
    assert.equal(await sweep(data.home, `node server.js\nagy acp --app-data-dir ${session("running")}\n`), 1);
    assert.deepEqual(data.names(), kept.toSorted(compareStrings));
});

test("nothing is removed when the running processes cannot be read", async () => {
    using data = fixture();
    const name = data.add(session("finished"), OLD);
    assert.equal(await sweep(data.home, null), 0);
    assert.deepEqual(data.names(), [name]);
});

test("a real process that names the directory keeps it until it exits", async () => {
    using data = fixture();
    const name = data.add(session("live"), OLD);
    const child = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdout.write('ready')", "--", "--app-data-dir", name]);
    try {
        await once(child.stdout, "data");
        assert.equal(await removeExpiredAntigravitySessionData(data.home, { now: NOW }), 0);
        assert.deepEqual(data.names(), [name]);
    } finally {
        child.stdin.end();
        await once(child, "exit");
    }
    assert.equal(await removeExpiredAntigravitySessionData(data.home, { now: NOW }), 1);
    assert.deepEqual(data.names(), []);
});
