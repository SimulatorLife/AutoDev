import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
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
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});
