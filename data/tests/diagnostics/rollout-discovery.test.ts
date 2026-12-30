import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import {
    findSessionRollouts,
    listRecentSessions,
    listRecentSessionsResponse,
    parseSessionMetaPayload,
    readHeadMeta,
    rolloutFiles,
    rolloutRoots
} from "../../src/diagnostics/rollout-discovery.ts";
import { CHILD, fixture, OTHER, rolloutLine, ROOT } from "./fixture.ts";

test("a thread id finds its whole session, and a session id finds its subagents", () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        const fromChild = findSessionRollouts(sessionsRoot, CHILD).map((file) =>
            file.includes(ROOT) ? "root" : file.includes(CHILD) ? "child" : "other"
        );
        assert.deepEqual(fromChild.sort(compareStrings), ["child", "root"]);

        const fromRoot = findSessionRollouts(sessionsRoot, ROOT).map((file) =>
            file.includes(CHILD) ? "child" : file.includes(ROOT) ? "root" : "other"
        );
        assert.deepEqual(fromRoot.sort(compareStrings), ["child", "root"]);
    } finally {
        cleanup();
    }
});

test("an archived session is found under the archived root", () => {
    const { sessionsRoot, archivedRoot, cleanup } = fixture();
    try {
        const archived = findSessionRollouts(archivedRoot, "01a0b6aa-0000-7000-8000-000000000004");
        assert.equal(archived.length, 1);
        const active = findSessionRollouts(sessionsRoot, "01a0b6aa-0000-7000-8000-000000000004");
        assert.deepEqual(active, []);
    } finally {
        cleanup();
    }
});

test("an id that matches no rollout finds nothing", () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        assert.deepEqual(findSessionRollouts(sessionsRoot, "01a0b6ff-0000-7000-8000-000000000009"), []);
    } finally {
        cleanup();
    }
});

test("an invalid session identity is refused before the filesystem is read", () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        assert.deepEqual(findSessionRollouts(sessionsRoot, "process-fallback"), []);
        assert.deepEqual(findSessionRollouts(sessionsRoot, "unknown"), []);
    } finally {
        cleanup();
    }
});

test("both rollout roots are searched, and a root that does not exist is not an error", () => {
    const { home, sessionsRoot, archivedRoot, cleanup } = fixture();
    try {
        assert.deepEqual(rolloutRoots(home), [sessionsRoot, archivedRoot]);
        assert.deepEqual(rolloutFiles(path.join(home, "nope")), []);
        const acrossRoots = findSessionRollouts([sessionsRoot, archivedRoot], "01a0b6aa-0000-7000-8000-000000000004");
        assert.equal(acrossRoots.length, 1);
    } finally {
        cleanup();
    }
});

test("the head meta carries the join key without loading the whole rollout", () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        const files = rolloutFiles(sessionsRoot);
        const root = files.find((file) => file.includes(ROOT));
        assert.ok(root);
        const meta = readHeadMeta(root);
        assert.equal(meta?.id, ROOT);
        assert.equal(meta?.session_id, ROOT);
        assert.equal(meta?.cwd, "/tmp/repo");
    } finally {
        cleanup();
    }
});

test("the recent-sessions listing groups the threads of one session", () => {
    const { sessionsRoot, archivedRoot, cleanup } = fixture();
    try {
        const recent = listRecentSessions([sessionsRoot, archivedRoot], 10);
        const ids = new Set(recent.map((session) => session.id));
        assert.ok(ids.has(ROOT));
        assert.ok(ids.has(OTHER));
        assert.ok(ids.has("01a0b6aa-0000-7000-8000-000000000004"));
        const root = recent.find((session) => session.id === ROOT);
        assert.equal(root?.threads, 2);
        assert.equal(root?.cwd, "/tmp/repo");
        assert.equal(root?.clientSurface, "codex_desktop");
        const other = recent.find((session) => session.id === OTHER);
        assert.equal(other?.clientSurface, null);
    } finally {
        cleanup();
    }
});

test("parseSessionMetaPayload preserves string originator and ignores non-strings", () => {
    assert.equal(parseSessionMetaPayload({ originator: "Codex Desktop" }).originator, "Codex Desktop");
    assert.equal(typeof parseSessionMetaPayload({ originator: 42 }).originator === "string", false);
});

test("the recent-sessions response carries the contract's schema and limit", () => {
    const { sessionsRoot, archivedRoot, cleanup } = fixture();
    try {
        const response = listRecentSessionsResponse([sessionsRoot, archivedRoot], 2);
        assert.equal(response.schema, "autodev-session-recent-v1");
        assert.equal(response.limit, 2);
        assert.equal(response.sessions.length, 2);
    } finally {
        cleanup();
    }
});

test("rollout discovery ignores non-regular leaves and does not follow a redirected transcript", { skip: process.platform === "win32" }, () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        const root = rolloutFiles(sessionsRoot).find((file) => file.includes(ROOT))!;
        const link = path.join(sessionsRoot, `rollout-link-${ROOT}.jsonl`);
        const fifo = path.join(sessionsRoot, `rollout-fifo-${ROOT}.jsonl`);
        symlinkSync(root, link);
        assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
        const entrypoint = new URL("../../src/diagnostics/rollout-discovery.ts", import.meta.url).href;
        const run = spawnSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `import { readHeadMeta } from ${JSON.stringify(entrypoint)}; console.log(JSON.stringify(readHeadMeta(process.argv[1])));`,
                fifo
            ],
            { timeout: 2000, encoding: "utf8" }
        );
        assert.ifError(run.error);
        assert.equal(run.status, 0, run.stderr);
        assert.equal(run.stdout.trim(), "null");
        assert.equal(rolloutFiles(sessionsRoot).includes(link), false);
        assert.equal(rolloutFiles(sessionsRoot).includes(fifo), false);
        assert.equal(readHeadMeta(link), null);
    } finally {
        cleanup();
    }
});

test("only complete session_meta heads can establish rollout identity", () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        const wrongType = path.join(sessionsRoot, `rollout-wrong-type-${ROOT}.jsonl`);
        const decoy = path.join(sessionsRoot, `rollout-decoy-${ROOT}.jsonl`);
        const renamed = path.join(sessionsRoot, "rollout-renamed-thread.jsonl");
        const unrelated = "01a0b699-0000-7000-8000-000000000042";
        const renamedChild = "01a0b699-0000-7000-8000-000000000043";
        writeFileSync(wrongType, rolloutLine("2026-09-18T21:18:00.000Z", "event_msg", { id: ROOT, session_id: ROOT }) + "\n");
        writeFileSync(decoy, rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", { id: unrelated, session_id: unrelated }) + "\n");
        writeFileSync(renamed, rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", { id: renamedChild, session_id: ROOT }) + "\n");
        assert.equal(readHeadMeta(wrongType), null);
        const matches = findSessionRollouts(sessionsRoot, ROOT);
        assert.ok(matches.includes(renamed));
        assert.ok(!matches.includes(wrongType) && !matches.includes(decoy));
        assert.deepEqual(
            findSessionRollouts(sessionsRoot, renamedChild).filter((file) => file === renamed),
            [renamed]
        );
    } finally {
        cleanup();
    }
});

test("session metadata projects known typed fields rather than retaining arbitrary host content", () => {
    assert.deepEqual(
        parseSessionMetaPayload({ id: ROOT, originator: "Codex Desktop", cwd: 42, account_scoped: true, base_instructions: "private" }),
        { id: ROOT, originator: "Codex Desktop" }
    );
});

test("head discovery respects the first-line byte budget without reading later records", () => {
    const { sessionsRoot, cleanup } = fixture();
    try {
        const file = path.join(sessionsRoot, "rollout-bounded.jsonl");
        const head = rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", { id: ROOT });
        writeFileSync(file, head + " ".repeat(4 * 1024 * 1024 - Buffer.byteLength(head)) + "invalid tail without a delimiter");
        assert.equal(readHeadMeta(file), null);
        writeFileSync(file, head + "\n" + "x".repeat(4 * 1024 * 1024));
        assert.deepEqual(readHeadMeta(file), { id: ROOT });
        writeFileSync(file, head);
        assert.deepEqual(readHeadMeta(file), { id: ROOT });
    } finally {
        cleanup();
    }
});
