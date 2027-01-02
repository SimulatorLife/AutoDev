import assert from "node:assert/strict";
import {
    appendFileSync,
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
    truncateSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readNativeCodexRootEvidence, readScopedCodexTurnDiagnostics } from "../../src/diagnostics/scoped-codex-rollout.ts";
import { readPrivateFirstLine, readPrivateTextFile, readPrivateTextWindow } from "../../src/files/private-read.ts";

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

test("admitted bounded windows align complete UTF-8 records and resume without skipping a partial tail", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-private-window-"));
    const file = path.join(temporary.path, "rollout.jsonl");
    const header = '{"id":"own"}\n';
    const first = '{"model":"alpha"}\n';
    const partial = '{"message":"café';
    writeFileSync(file, header + "x".repeat(4096) + "\n" + first + partial, { mode: 0o600 });
    const stat = lstatSync(file, { bigint: true });
    let bytes = 0;
    const options = {
        maxBytes: 128,
        directoryPolicy: "private-owned" as const,
        expectedIdentity: { dev: stat.dev, ino: stat.ino },
        firstLineAdmission: { maxBytes: 32, accept: (line: string) => JSON.parse(line).id === "own" },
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
    };
    const tail = readPrivateTextWindow(file, options, null);
    assert.ok(tail.ok && tail.window);
    assert.equal(tail.content, first);
    assert.equal(tail.window.skippedPrefix, true);
    assert.equal(tail.window.nextOffset, Buffer.byteLength(header + "x".repeat(4096) + "\n" + first));
    assert.equal(tail.bytes, bytes);
    assert.ok(bytes <= options.maxBytes);
    appendFileSync(file, ' ☕"}\n{"model":"beta"}\n');
    const next = readPrivateTextWindow(file, options, tail.window.nextOffset);
    assert.ok(next.ok && next.window);
    assert.equal(next.content, partial + ' ☕"}\n{"model":"beta"}\n');
    assert.equal(next.window.nextOffset, next.window.fileBytes);
    const empty = readPrivateTextWindow(file, options, next.window.nextOffset);
    assert.ok(empty.ok && empty.window);
    assert.equal(empty.content, "");
    truncateSync(file, Buffer.byteLength(header));
    assert.equal(readPrivateTextWindow(file, options, next.window.nextOffset).ok, false, "truncated cursor is not reset");
});

test("admitted bounded windows explicitly discard an oversized record and retain the next complete record", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-private-window-large-"));
    const file = path.join(temporary.path, "rollout.jsonl");
    const header = '{"id":"own"}\n';
    const long = "x".repeat(160) + "\n";
    const valid = '{"model":"alpha"}\n';
    writeFileSync(file, header + long + valid, { mode: 0o600 });
    const options = {
        maxBytes: 128,
        directoryPolicy: "private-owned" as const,
        firstLineAdmission: { maxBytes: 32, accept: (line: string) => JSON.parse(line).id === "own" }
    };
    const first = readPrivateTextWindow(file, options, Buffer.byteLength(header));
    assert.ok(first.ok && first.window);
    assert.equal(first.content, "");
    assert.equal(first.window.skippedOversizedRecord, true);
    const next = readPrivateTextWindow(file, options, first.window.nextOffset);
    assert.ok(next.ok && next.window);
    assert.equal(next.window.skippedPrefix, true);
    assert.equal(next.content, valid);
    assert.equal(next.window.nextOffset, next.window.fileBytes);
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
    bytes = 0;
    const rotated = readPrivateTextFile(file, {
        ...options,
        firstLineAdmission: {
            ...firstLineAdmission,
            accept: () => {
                renameSync(date, date + ".prior");
                mkdirSync(date, { mode: 0o755 });
                writeFileSync(file, body, { mode: 0o644 });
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
    assert.equal(rotated.ok, false, "the admitted descriptor must still be named by its authorized path");
    assert.equal(bytes, Buffer.byteLength('{"id":"own"}\n'), "no byte of a moved source body may be read");
    renameSync(file, file + ".prior");
    writeFileSync(file, body, { mode: 0o644 });
    assert.equal(readPrivateTextFile(file, options).ok, false, "replacement inode refused");
    rmSync(file);
    symlinkSync(file + ".prior", file);
    assert.equal(readPrivateTextFile(file, options).ok, false, "leaf symlink refused");
});

test("header-only admission reads no body bytes even when the active transcript exceeds its header budget", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-header-only-"));
    const file = path.join(temporary.path, "rollout.jsonl");
    const header = '{"id":"own"}\n';
    writeFileSync(file, header + "PRIVATE_BODY", { mode: 0o600 });
    truncateSync(file, 16 * 1024 * 1024);
    let bytes = 0;
    const options = {
        maxBytes: 64,
        directoryPolicy: "none" as const,
        firstLineAdmission: { maxBytes: 64, accept: (line: string) => JSON.parse(line).id === "own" },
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
    };
    const result = readPrivateFirstLine(file, options);
    assert.ok(result.ok);
    assert.equal(result.content, header);
    assert.equal(bytes, Buffer.byteLength(header));
    assert.equal(readPrivateTextFile(file, options).status, "too_large", "full-file budget stays strict");
    const rejected = readPrivateFirstLine(file, { ...options, firstLineAdmission: { ...options.firstLineAdmission, accept: () => false } });
    assert.equal(rejected.ok, false);
    assert.equal(bytes, 2 * Buffer.byteLength(header));
    const growing = readPrivateFirstLine(file, {
        ...options,
        firstLineAdmission: {
            ...options.firstLineAdmission,
            accept: () => {
                appendFileSync(file, "MORE_PRIVATE_BODY");
                return true;
            }
        }
    });
    assert.equal(growing.ok, false, "a changing snapshot cannot establish source identity");
    assert.equal(bytes, 3 * Buffer.byteLength(header));
    writeFileSync(file, header.trimEnd());
    assert.equal(readPrivateFirstLine(file, options).ok, false, "no incomplete header admission");
});

test(
    "native root evidence verifies host origin, exact private rollout and actual account without emitting raw metadata",
    { skip: process.platform === "win32" },
    () => {
        using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-native-root-evidence-"));
        const nativeRoot = realpathSync(temporary.path);
        const sessions = path.join(nativeRoot, "sessions");
        mkdirSync(sessions, { mode: 0o755 });
        const file = path.join(sessions, "rollout-fixture-" + THREAD + ".jsonl");
        const source = { nativeRoot, nativeThreadId: THREAD, rolloutPath: file, expectedAccountId: "PRIVATE_ACCOUNT" };
        const payload = {
            id: THREAD,
            originator: "Codex Desktop",
            source: "vscode",
            model_provider: "openai",
            account_scoped: true,
            creator_account_id: "PRIVATE_ACCOUNT",
            base_instructions: "PRIVATE_CONTEXT"
        };
        const write = (fields: Record<string, unknown> = {}) => {
            writeFileSync(file, JSON.stringify({ timestamp: at(1), type: "session_meta", payload: { ...payload, ...fields } }) + "\nPRIVATE_BODY", {
                mode: 0o644
            });
            truncateSync(file, 16 * 1024 * 1024);
        };
        write();
        const fileIdentity = () => {
            const stat = lstatSync(file, { bigint: true });
            return { dev: String(stat.dev), ino: String(stat.ino) };
        };
        const positive = readNativeCodexRootEvidence(source);
        assert.deepEqual(positive, { clientSurface: "codex_desktop", provider: "codex", fileIdentity: fileIdentity() });
        assert.doesNotMatch(JSON.stringify(positive), /PRIVATE|rollout/u);
        assert.deepEqual(readNativeCodexRootEvidence({ ...source, expectedAccountId: "OTHER" }), {
            clientSurface: "codex_desktop",
            provider: null,
            fileIdentity: fileIdentity()
        });
        for (const fields of [{ model_provider: "custom" }, { account_scoped: false }, { creator_account_id: undefined }]) {
            write(fields);
            assert.deepEqual(readNativeCodexRootEvidence(source), { clientSurface: "codex_desktop", provider: null, fileIdentity: fileIdentity() });
        }
        write({ originator: "codex_cli_rs" });
        assert.deepEqual(readNativeCodexRootEvidence(source), { clientSurface: "codex_cli", provider: "codex", fileIdentity: fileIdentity() });
        for (const fields of [
            { id: OTHER },
            { session_id: OTHER },
            { parent_thread_id: OTHER },
            { thread_source: "subagent" },
            { source: { subagent: {} } },
            { source: "subagent" },
            { originator: "unverified" }
        ]) {
            write(fields);
            assert.equal(readNativeCodexRootEvidence(source), null);
        }
        write();
        const outside = path.join(nativeRoot, path.basename(file));
        writeFileSync(outside, JSON.stringify({ timestamp: at(1), type: "session_meta", payload }) + "\n", { mode: 0o600 });
        assert.equal(readNativeCodexRootEvidence({ ...source, rolloutPath: outside }), null);
        assert.equal(readNativeCodexRootEvidence({ ...source, nativeThreadId: OTHER }), null);
        chmodSync(sessions, 0o775);
        assert.equal(readNativeCodexRootEvidence(source), null);
        chmodSync(sessions, 0o755);
        chmodSync(file, 0o664);
        assert.equal(readNativeCodexRootEvidence(source), null);
        chmodSync(file, 0o644);
        const linked = file + ".linked";
        linkSync(file, linked);
        assert.equal(readNativeCodexRootEvidence(source), null);
        rmSync(linked);
        rmSync(file);
        symlinkSync(outside, file);
        assert.equal(readNativeCodexRootEvidence(source), null);
    }
);
