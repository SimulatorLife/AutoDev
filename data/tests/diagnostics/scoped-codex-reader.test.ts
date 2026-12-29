import assert from "node:assert/strict";
import {
    chmodSync,
    closeSync,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempDisposableSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readScopedCodexTurnDiagnostics } from "../../src/diagnostics/scoped-codex-rollout.ts";
import { readPrivateTextFile } from "../../src/files/private-read.ts";

const THREAD = "01a2c352-ea80-7fd0-9b12-bb0a91b6f52b";
const OTHER = "01a2c352-ea80-7fd0-9b12-bb0a91b6f52c";
const UNAVAILABLE = { coverage: "unavailable", metrics: null };
const at = (second: number) => new Date(Date.UTC(2026, 11, 27, 3, 0, second)).toISOString();

function rows(cwd: string, thread = THREAD): string {
    return (
        [
            { timestamp: at(1), type: "session_meta", payload: { id: thread, cwd, model_provider: "PRIVATE_PROVIDER" } },
            { timestamp: at(2), type: "event_msg", payload: { type: "task_started", turn_id: "PRIVATE_TURN" } },
            {
                timestamp: at(3),
                type: "response_item",
                payload: { type: "function_call", name: "read_file", call_id: "PRIVATE_CALL", arguments: "PRIVATE_ARGS" }
            },
            {
                timestamp: at(4),
                type: "event_msg",
                payload: {
                    type: "token_count",
                    info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3, total_tokens: 13 } }
                }
            },
            { timestamp: at(5), type: "event_msg", payload: { type: "task_complete", turn_id: "PRIVATE_TURN", last_agent_message: "PRIVATE_OUTPUT" } }
        ]
            .map((row) => JSON.stringify(row))
            .join("\n") + "\n"
    );
}

test("private first-line admission reads exactly to the newline and never reads a rejected file body", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-header-gate-"));
    const file = path.join(temporary.path, "rollout.jsonl");
    const header = '{"id":"foreign"}\n';
    writeFileSync(file, header + "PRIVATE_BODY_MUST_NOT_BE_READ", { mode: 0o600 });
    let bytes = 0;
    const result = readPrivateTextFile(file, {
        maxBytes: 1024,
        directoryPolicy: "none",
        firstLineAdmission: { maxBytes: 64, accept: (line) => JSON.parse(line).id === "own" },
        filesystem: {
            openSync,
            closeSync,
            fstatSync,
            lstatSync,
            readSync: ((...arguments_: Parameters<typeof readSync>) => {
                const count = Reflect.apply(readSync, undefined, arguments_);
                bytes += count;
                return count;
            }) as typeof readSync
        }
    });
    assert.equal(result.ok, false);
    assert.equal(bytes, Buffer.byteLength(header));
    const accepted = readPrivateTextFile(file, {
        maxBytes: 1024,
        directoryPolicy: "none",
        firstLineAdmission: { maxBytes: 64, accept: (line) => JSON.parse(line).id === "foreign" }
    });
    assert.ok(accepted.ok);
    assert.equal(accepted.content, header + "PRIVATE_BODY_MUST_NOT_BE_READ");
});

test("scoped reader uses only unique exact private rollout with source identity, physical ownership and complete framing", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-scoped-native-"));
    const nativeRoot = realpathSync(temporary.path);
    const cwd = path.join(nativeRoot, "workspace");
    const sessions = path.join(nativeRoot, "sessions");
    const archive = path.join(nativeRoot, "archived_sessions");
    for (const directory of [cwd, sessions, archive]) mkdirSync(directory, { mode: 0o755 });
    const file = path.join(sessions, "rollout-fixture-" + THREAD + ".jsonl");
    const otherFile = path.join(sessions, "rollout-fixture-" + OTHER + ".jsonl");
    const duplicate = path.join(archive, path.basename(file));
    const source = { nativeRoot, nativeThreadId: THREAD, cwd, rolloutPath: null, startExclusive: at(0), endExclusive: at(10) };
    writeFileSync(file, rows(cwd), { mode: 0o644 });
    writeFileSync(otherFile, "FOREIGN_BODY_NOT_PARSED", { mode: 0o600 });
    const positive = readScopedCodexTurnDiagnostics(source);
    if (process.platform === "win32") {
        assert.deepEqual(positive, UNAVAILABLE);
        return;
    }
    assert.equal(positive.coverage, "observed");
    assert.equal(positive.metrics?.usage.totalTokens, 13);
    assert.equal(positive.metrics?.operations.byCategory.file_read, 1);
    assert.doesNotMatch(JSON.stringify(positive), /PRIVATE|rollout|workspace/u);
    assert.deepEqual(readScopedCodexTurnDiagnostics({ ...source, rolloutPath: file }), positive);
    assert.deepEqual(readScopedCodexTurnDiagnostics({ ...source, rolloutPath: otherFile }), UNAVAILABLE);
    assert.deepEqual(readScopedCodexTurnDiagnostics({ ...source, nativeThreadId: OTHER }), UNAVAILABLE);
    writeFileSync(duplicate, rows(cwd), { mode: 0o600 });
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), UNAVAILABLE);
    rmSync(duplicate);
    writeFileSync(file, rows(cwd, OTHER));
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), UNAVAILABLE);
    writeFileSync(file, rows(cwd).trimEnd());
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), UNAVAILABLE);
    writeFileSync(file, rows(cwd) + "non-json\n");
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), UNAVAILABLE);
    writeFileSync(file, rows(cwd));
    linkSync(file, duplicate);
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), UNAVAILABLE);
    rmSync(duplicate);
    rmSync(file);
    symlinkSync(otherFile, file);
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), UNAVAILABLE);
    rmSync(file);
    writeFileSync(file, rows(cwd), { mode: 0o644 });
    assert.deepEqual(readScopedCodexTurnDiagnostics(source), positive);
});

test("0644 native file is readable only under its verified private owner-only ancestor and exact descriptor identity", () => {
    if (process.platform === "win32") return;
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-private-ancestor-"));
    const base = realpathSync(temporary.path);
    const root = path.join(base, "native");
    const date = path.join(root, "date");
    const file = path.join(date, "rollout.jsonl");
    const outside = path.join(base, "outside.jsonl");
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(date, { mode: 0o755 });
    const body = '{"id":"own"}\nPRIVATE_BODY';
    writeFileSync(file, body, { mode: 0o644 });
    writeFileSync(outside, body, { mode: 0o644 });
    const stat = lstatSync(file, { bigint: true });
    const expectedIdentity = { dev: stat.dev, ino: stat.ino };
    const firstLineAdmission = { maxBytes: 64, accept: (line: string) => JSON.parse(line).id === "own" };
    const options = { maxBytes: 1024, directoryPolicy: "private-ancestor" as const, privateAncestor: root, expectedIdentity, firstLineAdmission };
    assert.equal(readPrivateTextFile(file, { maxBytes: 1024, directoryPolicy: "none" }).ok, false, "strict default unchanged");
    assert.equal(readPrivateTextFile(file, options).ok, true);
    assert.equal(readPrivateTextFile(outside, { ...options, expectedIdentity: lstatSync(outside, { bigint: true }) }).ok, false);
    assert.equal(readPrivateTextFile(file, { ...options, privateAncestor: undefined } as never).ok, false);
    assert.equal(readPrivateTextFile(file, { ...options, firstLineAdmission: undefined } as never).ok, false);
    chmodSync(root, 0o755);
    assert.equal(readPrivateTextFile(file, options).ok, false);
    chmodSync(root, 0o700);
    chmodSync(date, 0o775);
    assert.equal(readPrivateTextFile(file, options).ok, false);
    chmodSync(date, 0o755);
    chmodSync(file, 0o664);
    assert.equal(readPrivateTextFile(file, options).ok, false);
    chmodSync(file, 0o644);
    linkSync(file, outside + ".link");
    assert.equal(readPrivateTextFile(file, options).ok, false);
    rmSync(outside + ".link");
    // A directory policy change at header admission must stop before any
    // following body byte is read.
    let bytes = 0;
    const changedRoot = readPrivateTextFile(file, {
        ...options,
        firstLineAdmission: {
            ...firstLineAdmission,
            accept: () => {
                chmodSync(root, 0o755);
                return true;
            }
        },
        filesystem: {
            openSync,
            closeSync,
            fstatSync,
            lstatSync,
            readSync: ((...arguments_: Parameters<typeof readSync>) => {
                const count = Reflect.apply(readSync, undefined, arguments_);
                bytes += count;
                return count;
            }) as typeof readSync
        }
    });
    assert.equal(changedRoot.ok, false);
    assert.equal(bytes, Buffer.byteLength('{"id":"own"}\n'));
    chmodSync(root, 0o700);
    renameSync(file, file + ".prior");
    writeFileSync(file, body, { mode: 0o644 });
    assert.equal(readPrivateTextFile(file, options).ok, false, "replacement inode refused");
    rmSync(file);
    symlinkSync(file + ".prior", file);
    assert.equal(readPrivateTextFile(file, options).ok, false, "leaf symlink refused");
});
