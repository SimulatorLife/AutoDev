import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import type { XacpxTurnProgress } from "../src/xacpx/acp-errors.ts";
import { xacpxTaskOutcomeSchema } from "../src/xacpx/orchestration-contracts.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, issueTestDelegationContext, rpcOk } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("completed validator tasks persist only their exact structured verdict and retain the raw result", async () => {
    const root = realpathSync(createShortTemporaryDirectory("advi-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const resultText = "The requested checks are satisfied.\nAUTODEV_VALIDATOR_VERDICT: passed";
    const manager = createScriptedAcpManager(async () => resultText);
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: path.join(root, "journal"),
        repositoryRoot: REPO_ROOT
    });

    try {
        const coordinatorSession = "validator-verdict-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const created = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "validator",
            cwd: root,
            task: "Check the requested change.",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const watched = await rpcOk<{
            status: string;
            task: { status: string; resultText: string; verdict?: string; summary: string; failureKind?: string };
        }>(socketPath, "task.watch", {
            coordinatorSession,
            taskId: created.taskId,
            mode: "until_attention_or_terminal",
            timeoutMs: 5000
        });

        assert.equal(watched.status, "terminal");
        assert.equal(
            watched.task.status,
            "completed",
            `Validator task settled as ${watched.task.status} (${watched.task.failureKind ?? "no failure kind"}): ${watched.task.summary}`
        );
        assert.equal(watched.task.resultText, resultText);
        assert.equal(watched.task.verdict, "passed");
        assert.equal(xacpxTaskOutcomeSchema.parse(watched.task).verdict, "passed", "goal evidence reads the verdict from a watch reply");
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("repeated progress refreshes the task and its tool activity without adding an event for each report", async (t) => {
    const root = realpathSync(createShortTemporaryDirectory("adrp-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const manager = createScriptedAcpManager(async () => "unused");
    const coordinatorSession = "repeated-progress-coordinator";
    const at = (seconds: number): string => new Date(Date.UTC(2099, 0, 1, 0, 0, seconds)).toISOString();
    const tools = (toolCalls: number, seconds: number) => ({ toolCalls, lastToolActivityAt: at(seconds), openToolCalls: 0 });
    const reports: readonly XacpxTurnProgress[] = [
        { at: at(0), summary: "Reasoning", tools: null },
        { at: at(5), summary: "Reasoning", tools: null },
        { at: at(10), summary: "Tool call", tools: tools(1, 10) },
        // A different tool call that reads the same as the last one.
        { at: at(15), summary: "Tool call", tools: tools(2, 15) },
        { at: at(20), summary: "Reasoning", tools: tools(2, 15) },
        { at: at(80), summary: "Reasoning", tools: tools(2, 15) }
    ];
    const checkpoint = path.join(root, "journal", createHash("sha256").update(coordinatorSession).digest("hex"), "checkpoint.json");
    const journaled: unknown[] = [];
    t.mock.method(manager, "executeTurn", async (...parameters: Parameters<typeof manager.executeTurn>) => {
        for (const report of reports) parameters[3]?.(report);
        const { tasks } = JSON.parse(readFileSync(checkpoint, "utf8")) as { tasks: ReadonlyArray<{ lastProgressAt?: string }> };
        journaled.push(tasks[0]?.lastProgressAt);
        throw new Error("The scripted turn ends here.");
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: path.join(root, "journal"),
        repositoryRoot: REPO_ROOT
    });
    try {
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const { taskId } = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "Look around.",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const watched = await rpcOk<{
            task: { lastProgressAt?: string; toolCalls?: number; lastToolActivityAt?: string };
            events: ReadonlyArray<{ type: string; summary: string }>;
        }>(socketPath, "task.watch", { coordinatorSession, taskId, timeoutMs: 5000 });
        const progress = watched.events.filter((event) => event.type === "progress").map((event) => event.summary);
        assert.deepEqual(progress, ["Reasoning", "Tool call", "Reasoning"]);
        assert.equal(watched.task.lastProgressAt, at(80));
        assert.deepEqual([watched.task.toolCalls, watched.task.lastToolActivityAt], [2, at(15)]);
        assert.deepEqual(journaled, [at(80)], "a restart must not make a long reasoning stretch look older than it was");
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a watch tells a worker that stopped using tools from one whose tool is still running", async (t) => {
    const root = realpathSync(createShortTemporaryDirectory("adti-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const release = Promise.withResolvers<string>();
    const manager = createScriptedAcpManager(() => release.promise);
    const lastToolActivityAt = new Date(Date.now() - 600_000).toISOString();
    let tools: XacpxTurnProgress["tools"] = null;
    t.mock.method(manager, "getSessionProgress", () => ({ at: new Date().toISOString(), summary: "Reasoning", tools }));
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: path.join(root, "journal"),
        repositoryRoot: REPO_ROOT
    });
    try {
        const coordinatorSession = "tool-idle-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const { taskId } = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "Look around.",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const watch = async (timeoutMs: number) => {
            const reply = await rpcOk<{ toolActivity: { openCalls: number; idleMs: number | null } | null }>(socketPath, "task.watch", {
                coordinatorSession,
                taskId,
                timeoutMs
            });
            return reply.toolActivity;
        };
        assert.equal(await watch(0), null, "no reported tool activity is not idleness");
        tools = { toolCalls: 3, lastToolActivityAt, openToolCalls: 1 };
        assert.deepEqual(await watch(0), { openCalls: 1, idleMs: null });
        tools = { toolCalls: 3, lastToolActivityAt, openToolCalls: 0 };
        const idle = await watch(0);
        assert.equal(idle?.openCalls, 0);
        assert.ok(idle.idleMs !== null && idle.idleMs >= 600_000);
        release.resolve("done");
        assert.equal(await watch(5000), null, "a finished task is not idle");
    } finally {
        release.resolve("done");
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a watch reports the task without its prompt and lists only the events the caller has not seen", async () => {
    const root = realpathSync(createShortTemporaryDirectory("adwt-", DAEMON_SOCKET_RESERVED_BYTES));
    const socketPath = path.join(root, "ipc.sock");
    const prompt = "A long delegated prompt that the caller already has.";
    const release = Promise.withResolvers<string>();
    const manager = createScriptedAcpManager(() => release.promise);
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: path.join(root, "journal"),
        repositoryRoot: REPO_ROOT
    });
    interface Watched {
        readonly status: string;
        readonly task: Record<string, unknown>;
        readonly events: ReadonlyArray<{ readonly seq: number }>;
        readonly nextAfterSeq: number;
        readonly timeoutMs: number;
    }

    try {
        const coordinatorSession = "watch-payload-coordinator";
        await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const { taskId } = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: prompt,
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const watch = (options: Record<string, unknown>) => rpcOk<Watched>(socketPath, "task.watch", { coordinatorSession, taskId, ...options });

        const running = await watch({ timeoutMs: 0 });
        assert.equal(running.status, "timeout");
        assert.equal(running.events[0]?.seq, 1, "a watch that does not wait still reports what the caller has not seen");
        assert.equal(running.events.at(-1)?.seq, running.nextAfterSeq);
        assert.equal(JSON.stringify(running).includes(prompt), false);
        assert.equal("events" in running.task, false);

        release.resolve("done");
        const terminal = await watch({ afterSeq: running.nextAfterSeq, timeoutMs: 20 * 60_000 });
        assert.equal(terminal.status, "terminal");
        assert.equal(terminal.task.resultText, "done");
        assert.equal(terminal.timeoutMs, 45_000, "the reply names the wait that was applied, not the longer one asked for");
        assert.ok(terminal.events.length > 0);
        assert.ok(terminal.events.every((event) => event.seq > running.nextAfterSeq));

        const recovered = await rpcOk<{ task: string }>(socketPath, "task.get", { coordinatorSession, taskId });
        assert.equal(recovered.task, prompt, "task_get still returns the full record");
    } finally {
        release.resolve("done");
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});
