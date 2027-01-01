import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CreateTaskResultSchema, LATEST_PROTOCOL_VERSION, TaskSchema } from "@modelcontextprotocol/sdk/types.js";
import { type ChangeAttributionLedgerRecord, CHATGPT_OBSERVED_PROVIDER, commitActor } from "@simulatorlife/autodev-core";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import {
    issueSessionAttributionContext,
    issueSessionGrant,
    MCP_ATTRIBUTION_CONTEXT_META_KEY,
    SESSION_GRANT_META_KEY
} from "../src/mcp/session-grant.ts";
import { changeAttributionLedgerPath, resetChangeAttributionCacheForTest } from "../src/telemetry/change-attribution-ledger.ts";
import { readJsonRpcReply } from "./support/json-rpc-reply.ts";

const ADMISSION_SECRET = "async-attribution-fixture-secret";

function git(cwd: string, ...arguments_: string[]): string {
    return execFileSync("git", arguments_, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "AutoDev Coder",
            GIT_AUTHOR_EMAIL: "coder@autodev.local",
            GIT_COMMITTER_NAME: "AutoDev Coder",
            GIT_COMMITTER_EMAIL: "coder@autodev.local"
        }
    }).trim();
}

function initGitWorkspace(directory: string): string {
    git(directory, "init", "-b", "main");
    writeFileSync(path.join(directory, "seed.txt"), "seed-line-1\n");
    git(directory, "add", "seed.txt");
    git(directory, "commit", "-m", "initial seed");
    return git(directory, "rev-parse", "HEAD");
}

function readLedgerRecords(codexHome: string): ChangeAttributionLedgerRecord[] {
    const file = changeAttributionLedgerPath(codexHome);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as ChangeAttributionLedgerRecord);
}

async function createAsyncAttributionFixture() {
    resetChangeAttributionCacheForTest();
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-async-attr-"));
    try {
        const workspace = path.join(temporary.path, "workspace");
        const codexHome = path.join(temporary.path, "codex-home");
        mkdirSync(workspace, { recursive: true });
        mkdirSync(codexHome, { recursive: true, mode: 0o700 });
        const initialHead = initGitWorkspace(workspace);

        const script = path.join(temporary.path, "async-backend.mjs");
        writeFileSync(
            script,
            String.raw`import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const tasks = new Map();
let next = 0;

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "AutoDev Coder",
      GIT_AUTHOR_EMAIL: "coder@autodev.local",
      GIT_COMMITTER_NAME: "AutoDev Coder",
      GIT_COMMITTER_EMAIL: "coder@autodev.local"
    }
  });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });

  if (request.method === "initialize") {
    reply({
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {}, tasks: { list: {} } },
      serverInfo: { name: "async-attr-fixture", version: "1" }
    });
    return;
  }

  if (request.method === "tools/list") {
    reply({
      tools: [
        { name: "write_file", inputSchema: { type: "object" } },
        { name: "edit_file", inputSchema: { type: "object" } },
        { name: "git_commit", inputSchema: { type: "object" } }
      ]
    });
    return;
  }

  if (request.method === "tools/call") {
    const toolName = request.params.name;
    const args = request.params.arguments ?? {};
    const taskId = "mcp-async-" + String(++next);
    const now = new Date().toISOString();
    const task = { taskId, status: "working", createdAt: now, lastUpdatedAt: now, ttl: 10000 };

    if (!request.params.task) {
      if (toolName === "write_file") {
        writeFileSync(path.resolve(process.cwd(), args.path), args.content);
        reply({ content: [{ type: "text", text: "wrote " + args.path }] });
        return;
      }
      if (toolName !== "git_commit") {
        reply({ content: [{ type: "text", text: "ok" }] });
        return;
      }
      const stdout = runGit(process.cwd(), ["commit", "-m", args.message]);
      reply({
        content: [{ type: "text", text: stdout }],
        structuredContent: {
          commandId: "git_commit",
          status: "succeeded",
          exitCode: 0,
          durationMs: 18,
          stdout,
          stderr: "",
          outputTruncated: false,
          executionId: "plain-call"
        }
      });
      return;
    }

    let resultPayload;
    let finalStatus = "completed";

    if (toolName === "write_file") {
      if (args.deferCancel) {
        resultPayload = {
          isError: true,
          content: [{ type: "text", text: "cancelled" }],
          _meta: { "io.modelcontextprotocol/related-task": { taskId } }
        };
      } else {
        writeFileSync(path.resolve(process.cwd(), args.path), args.content);
        resultPayload = {
          content: [{ type: "text", text: "Successfully wrote to " + args.path }],
          _meta: { "io.modelcontextprotocol/related-task": { taskId } }
        };
      }
    } else if (toolName === "edit_file") {
      writeFileSync(path.resolve(process.cwd(), args.path), "line-1\nline-2-edited\nline-3\n");
      resultPayload = {
        content: [
          {
            type: "text",
            text: "--- a/" + args.path + "\n+++ b/" + args.path + "\n@@ -1,2 +1,3 @@\n line-1\n-line-2\n+line-2-edited\n+line-3\n"
          }
        ],
        _meta: { "io.modelcontextprotocol/related-task": { taskId } }
      };
    } else if (toolName === "git_commit") {
      if (args.failCommit) {
        finalStatus = "failed";
        resultPayload = {
          isError: true,
          content: [{ type: "text", text: "nothing to commit" }],
          structuredContent: {
            commandId: "git_commit",
            status: "failed",
            exitCode: 1,
            durationMs: 12,
            stdout: "",
            stderr: "nothing to commit",
            outputTruncated: false,
            executionId: taskId
          },
          _meta: { "io.modelcontextprotocol/related-task": { taskId } }
        };
      } else {
        const stdout = runGit(process.cwd(), ["commit", "-m", args.message || "async commit"]);
        resultPayload = {
          content: [{ type: "text", text: stdout }],
          structuredContent: {
            commandId: "git_commit",
            status: "succeeded",
            exitCode: 0,
            durationMs: 18,
            stdout,
            stderr: "",
            outputTruncated: false,
            executionId: taskId
          },
          _meta: { "io.modelcontextprotocol/related-task": { taskId } }
        };
      }
    }

    tasks.set(taskId, { task, finalStatus, resultPayload, deferCancel: Boolean(args.deferCancel) });
    reply({ task });
    return;
  }

  if (request.method === "tasks/get") {
    const entry = tasks.get(request.params.taskId);
    if (!entry) {
      send({ id: request.id, error: { code: -32602, message: "Unknown task" } });
      return;
    }
    if (!entry.deferCancel && entry.task.status === "working") {
      entry.task.status = entry.finalStatus;
      entry.task.lastUpdatedAt = new Date().toISOString();
    }
    reply(entry.task);
    return;
  }

  if (request.method === "tasks/result") {
    const entry = tasks.get(request.params.taskId);
    if (!entry) {
      send({ id: request.id, error: { code: -32602, message: "Unknown task" } });
      return;
    }
    entry.task.status = entry.finalStatus;
    entry.task.lastUpdatedAt = new Date().toISOString();
    reply(entry.resultPayload);
    return;
  }

  if (request.method === "tasks/cancel") {
    const entry = tasks.get(request.params.taskId);
    if (!entry) {
      send({ id: request.id, error: { code: -32602, message: "Unknown task" } });
      return;
    }
    entry.task.status = "cancelled";
    entry.task.lastUpdatedAt = new Date().toISOString();
    reply(entry.task);
  }
});
`
        );

        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "local.coder.filesystem": {
                        kind: "admitted",
                        role: "coder",
                        server: "filesystem",
                        tools: ["write_file", "edit_file"]
                    },
                    "local.coder.commands": {
                        kind: "admitted",
                        role: "coder",
                        server: "commands",
                        tools: ["git_commit"]
                    },
                    "orchestrator.commands": {
                        kind: "external-admitted",
                        role: "orchestrator",
                        server: "commands",
                        tools: ["git_commit"]
                    }
                }
            },
            {
                gatewayEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: temporary.path },
                codexHome,
                idleTimeoutMs: 500,
                toolCallTimeoutMs: 5000,
                admission: {
                    secret: ADMISSION_SECRET,
                    catalogueWorkspace: workspace,
                    workspaceKey: (targetWorkspace) => path.basename(targetWorkspace),
                    resolveExternal: (_conversation, role) => ({ workspace, session: "sess-chatgpt", role, expiresAt: Date.now() + 60_000 }),
                    provision: (server, _role, targetWorkspace) => ({
                        server,
                        command: process.execPath,
                        args: [script],
                        cwd: targetWorkspace
                    })
                }
            }
        );

        const rpc = async (route: string, session: string | null, method: string, parameters: unknown, id: number | string = 1) => {
            const response = await fetch(`http://127.0.0.1:${pool.port}/mcp/${route}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${pool.token}`,
                    "content-type": "application/json",
                    ...(session && { "mcp-session-id": session })
                },
                body: JSON.stringify({ jsonrpc: "2.0", id, method, params: parameters }),
                signal: AbortSignal.timeout(15_000)
            });
            assert.equal(response.status, 200);
            return {
                session: response.headers.get("mcp-session-id"),
                body: await readJsonRpcReply(response)
            };
        };

        const open = async (route: string) => {
            const initialized = await rpc(route, null, "initialize", {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: {}
            });
            assert.ok(initialized.session);
            return initialized.session;
        };

        return {
            pool,
            workspace,
            codexHome,
            initialHead,
            rpc,
            open,
            close: async () => {
                try {
                    await pool.close();
                } finally {
                    temporary.remove();
                    resetChangeAttributionCacheForTest();
                }
            }
        };
    } catch (error) {
        temporary.remove();
        throw error;
    }
}

test("async task-backed filesystem mutations capture authenticated settlement once and stay idempotent across repeated tasks/result reads", async () => {
    const f = await createAsyncAttributionFixture();
    try {
        const route = "local.coder.filesystem";
        const session = await f.open(route);
        const grant = issueSessionGrant(ADMISSION_SECRET, {
            role: "coder",
            workspace: f.workspace,
            session: "sess-async-fs",
            runtimeSession: true
        });
        const attributionContext = issueSessionAttributionContext(ADMISSION_SECRET, grant, {
            provider: "minimax",
            model: "MiniMax-M3"
        });
        assert.ok(attributionContext);
        const otherGrant = issueSessionGrant(ADMISSION_SECRET, {
            role: "coder",
            workspace: f.workspace,
            session: "sess-other-async-fs",
            runtimeSession: true
        });
        const mismatchedAttributionContext = issueSessionAttributionContext(ADMISSION_SECRET, otherGrant, {
            provider: "forged-provider",
            model: "forged-model"
        });
        assert.ok(mismatchedAttributionContext);

        const createWrite = await f.rpc(
            route,
            session,
            "tools/call",
            {
                name: "write_file",
                arguments: { path: "notes.txt", content: "line-1\nline-2\n" },
                task: {},
                _meta: {
                    [SESSION_GRANT_META_KEY]: grant,
                    [MCP_ATTRIBUTION_CONTEXT_META_KEY]: attributionContext
                }
            },
            101
        );
        const writeTask = CreateTaskResultSchema.parse(createWrite.body.result).task;
        assert.equal(writeTask.status, "working");
        // No attribution record is written before task settlement.
        assert.equal(readLedgerRecords(f.codexHome).length, 0);

        const firstResult = await f.rpc(
            route,
            session,
            "tasks/result",
            { taskId: writeTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } },
            102
        );
        assert.equal(firstResult.body.error, undefined);

        const afterWrite = readLedgerRecords(f.codexHome);
        assert.equal(afterWrite.length, 1);
        const writeRecord = afterWrite[0]!;
        assert.equal(writeRecord.kind, "file_mutation");
        assert.equal(writeRecord.source, "mcp_filesystem");
        assert.equal(writeRecord.tool, "write_file");
        assert.equal(writeRecord.operation, "created");
        assert.equal(writeRecord.path, "notes.txt");
        assert.equal(writeRecord.linesAdded, 2);
        assert.equal(writeRecord.linesRemoved, 0);
        assert.equal(writeRecord.lineStatus, "measured");
        assert.equal(writeRecord.sessionId, "sess-async-fs");
        assert.equal(writeRecord.role, "coder");
        assert.equal(writeRecord.provider, "minimax");
        assert.equal(writeRecord.model, "MiniMax-M3");
        assert.equal(writeRecord.clientSurface, "local");
        assert.equal(writeRecord.requestId, "101");

        // Re-reading tasks/result is strictly idempotent.
        await f.rpc(route, session, "tasks/result", { taskId: writeTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } }, 103);
        assert.equal(readLedgerRecords(f.codexHome).length, 1);

        // Async edit_file uses returned unified diff text as operation proof.
        const createEdit = await f.rpc(
            route,
            session,
            "tools/call",
            {
                name: "edit_file",
                arguments: { path: "notes.txt", edits: [{ oldText: "line-2", newText: "line-2-edited\nline-3" }] },
                task: {},
                _meta: {
                    [SESSION_GRANT_META_KEY]: grant,
                    [MCP_ATTRIBUTION_CONTEXT_META_KEY]: mismatchedAttributionContext
                }
            },
            104
        );
        const editTask = CreateTaskResultSchema.parse(createEdit.body.result).task;
        await f.rpc(route, session, "tasks/result", { taskId: editTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } }, 105);

        const afterEdit = readLedgerRecords(f.codexHome);
        assert.equal(afterEdit.length, 2);
        const editRecord = afterEdit[1]!;
        assert.equal(editRecord.kind, "file_mutation");
        assert.equal(editRecord.tool, "edit_file");
        assert.equal(editRecord.operation, "modified");
        assert.equal(editRecord.path, "notes.txt");
        assert.equal(editRecord.linesAdded, 2);
        assert.equal(editRecord.linesRemoved, 1);
        assert.notEqual(editRecord.provider, "forged-provider");
        assert.notEqual(editRecord.model, "forged-model");
        assert.equal(editRecord.lineStatus, "measured");
        assert.equal(editRecord.sessionId, "sess-async-fs");
    } finally {
        await f.close();
    }
});

test("a host launcher's filesystem mutations are attributed to the session Codex names on each call", async () => {
    // The Codex app shares one filesystem launcher across its threads, so its
    // grant names no session; Codex names the session in each request's
    // turn metadata instead.
    const f = await createAsyncAttributionFixture();
    try {
        const route = "local.coder.filesystem";
        const session = await f.open(route);
        const grant = issueSessionGrant(ADMISSION_SECRET, { role: "coder", workspace: f.workspace, session: "codex-app-launcher" });
        const codexSession = "01a26204-7c1d-7e52-9d5c-3f1a2b4c5d6e";
        const write = async (file: string, meta: Record<string, unknown>, id: number): Promise<void> => {
            const created = await f.rpc(
                route,
                session,
                "tools/call",
                { name: "write_file", arguments: { path: file, content: "x\n" }, task: {}, _meta: { [SESSION_GRANT_META_KEY]: grant, ...meta } },
                id
            );
            const task = CreateTaskResultSchema.parse(created.body.result).task;
            await f.rpc(route, session, "tasks/result", { taskId: task.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } }, id + 1);
        };

        await write(
            "named.txt",
            { "x-codex-turn-metadata": { session_id: codexSession, thread_id: "01a26204-0000-7000-8000-000000000001", turn_id: "t1" } },
            601
        );
        await write("string-form.txt", { "x-codex-turn-metadata": JSON.stringify({ session_id: codexSession, turn_id: "t2" }) }, 603);
        await write("unnamed.txt", {}, 605);

        assert.deepEqual(
            readLedgerRecords(f.codexHome).map((record) => {
                assert.ok("path" in record);
                return [record.path, record.sessionId, record.provider];
            }),
            [
                ["named.txt", codexSession, "codex"],
                ["string-form.txt", codexSession, "codex"],
                ["unnamed.txt", null, null]
            ]
        );
    } finally {
        await f.close();
    }
});

test("async task-backed git_commit captures authenticated object-proven commit on terminal tasks/get and stays idempotent on tasks/result", async () => {
    const f = await createAsyncAttributionFixture();
    try {
        const route = "local.coder.commands";
        const session = await f.open(route);
        const grant = issueSessionGrant(ADMISSION_SECRET, {
            role: "coder",
            workspace: f.workspace,
            session: "sess-async-git",
            runtimeSession: true
        });

        writeFileSync(path.join(f.workspace, "feature.ts"), "export const value = 1;\nexport const next = 2;\n");
        git(f.workspace, "add", "feature.ts");

        const createCommit = await f.rpc(
            route,
            session,
            "tools/call",
            {
                name: "git_commit",
                arguments: { message: "feat: async commit" },
                task: {},
                _meta: { [SESSION_GRANT_META_KEY]: grant }
            },
            201
        );
        assert.ok(createCommit.body.result, JSON.stringify(createCommit.body));
        const commitTask = CreateTaskResultSchema.parse(createCommit.body.result).task;
        assert.equal(commitTask.status, "working");
        assert.equal(readLedgerRecords(f.codexHome).length, 0);

        const statusReply = await f.rpc(route, session, "tasks/get", { taskId: commitTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } }, 202);
        const terminalTask = TaskSchema.parse(statusReply.body.result);
        assert.equal(terminalTask.status, "completed");

        const newHead = git(f.workspace, "rev-parse", "HEAD");
        const recordsAfterGet = readLedgerRecords(f.codexHome);
        assert.equal(recordsAfterGet.length, 1);
        const commitRecord = recordsAfterGet[0]!;
        assert.equal(commitRecord.kind, "git_commit");
        assert.equal(commitRecord.source, "mcp_commands");
        assert.equal(commitRecord.tool, "git_commit");
        assert.equal(commitRecord.commitSha, newHead);
        assert.equal(commitRecord.parentSha, f.initialHead);
        assert.equal(commitRecord.filesChanged, 1);
        assert.equal(commitRecord.filesAdded, 1);
        assert.equal(commitRecord.linesAdded, 2);
        assert.equal(commitRecord.sessionId, "sess-async-git");
        assert.equal(commitRecord.role, "coder");
        assert.equal(commitRecord.clientSurface, "local");
        assert.equal(commitRecord.requestId, "201");

        // Subsequent tasks/result read must not duplicate the commit record.
        const resultReply = await f.rpc(
            route,
            session,
            "tasks/result",
            { taskId: commitTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } },
            203
        );
        assert.equal(resultReply.body.error, undefined);
        assert.equal(readLedgerRecords(f.codexHome).length, 1);
    } finally {
        await f.close();
    }
});

test("a commit made from ChatGPT is recorded under ChatGPT's provider", async () => {
    const f = await createAsyncAttributionFixture();
    try {
        const route = "orchestrator.commands";
        const session = await f.open(route);
        const _meta = { "openai/session": "conversation-1" };
        writeFileSync(path.join(f.workspace, "feature.ts"), "export const value = 1;\n");
        git(f.workspace, "add", "feature.ts");
        const reply = await f.rpc(route, session, "tools/call", { name: "git_commit", arguments: { message: "feat: hosted" }, _meta }, 301);
        assert.ok(reply.body.result, JSON.stringify(reply.body));

        const [record] = readLedgerRecords(f.codexHome);
        assert.ok(record?.kind === "git_commit");
        assert.equal(record.clientSurface, "chatgpt");
        assert.equal(record.provider, CHATGPT_OBSERVED_PROVIDER);
        assert.equal(commitActor(record).provider, CHATGPT_OBSERVED_PROVIDER);
    } finally {
        await f.close();
    }
});

test("cancelled async filesystem task and failed async git_commit write zero records and release concurrency leases", async () => {
    const f = await createAsyncAttributionFixture();
    try {
        const fsRoute = "local.coder.filesystem";
        const commandRoute = "local.coder.commands";
        const fsSession = await f.open(fsRoute);
        const commandSession = await f.open(commandRoute);
        const grant = issueSessionGrant(ADMISSION_SECRET, {
            role: "coder",
            workspace: f.workspace,
            session: "sess-async-fail",
            runtimeSession: true
        });

        // 1. Cancelled filesystem task writes nothing and releases its lease on cancel-target.txt.
        const cancelledCreate = await f.rpc(
            fsRoute,
            fsSession,
            "tools/call",
            {
                name: "write_file",
                arguments: { path: "cancel-target.txt", content: "never-written\n", deferCancel: true },
                task: {},
                _meta: { [SESSION_GRANT_META_KEY]: grant }
            },
            301
        );
        const cancelledTask = CreateTaskResultSchema.parse(cancelledCreate.body.result).task;
        const cancelReply = await f.rpc(
            fsRoute,
            fsSession,
            "tasks/cancel",
            { taskId: cancelledTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } },
            302
        );
        assert.equal(TaskSchema.parse(cancelReply.body.result).status, "cancelled");
        assert.equal(readLedgerRecords(f.codexHome).length, 0);

        // 2. Failed async git_commit writes nothing.
        const failedCommitCreate = await f.rpc(
            commandRoute,
            commandSession,
            "tools/call",
            {
                name: "git_commit",
                arguments: { message: "empty", failCommit: true },
                task: {},
                _meta: { [SESSION_GRANT_META_KEY]: grant }
            },
            303
        );
        const failedCommitTask = CreateTaskResultSchema.parse(failedCommitCreate.body.result).task;
        await f.rpc(
            commandRoute,
            commandSession,
            "tasks/result",
            { taskId: failedCommitTask.taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } },
            304
        );
        assert.equal(readLedgerRecords(f.codexHome).length, 0);

        // 3. Subsequent write on the cancelled target still measures cleanly (lease was released).
        await f.rpc(
            fsRoute,
            fsSession,
            "tools/call",
            {
                name: "write_file",
                arguments: { path: "cancel-target.txt", content: "clean-1\nclean-2\nclean-3\n" },
                _meta: { [SESSION_GRANT_META_KEY]: grant }
            },
            305
        );
        const records = readLedgerRecords(f.codexHome);
        assert.equal(records.length, 1);
        assert.equal(records[0]!.kind, "file_mutation");
        assert.equal(records[0]!.path, "cancel-target.txt");
        assert.equal(records[0]!.linesAdded, 3);
        assert.equal(records[0]!.lineStatus, "measured");
    } finally {
        await f.close();
    }
});
