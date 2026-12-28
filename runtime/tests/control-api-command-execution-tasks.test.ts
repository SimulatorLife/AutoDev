import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { CallToolResult, Task } from "@modelcontextprotocol/sdk/types.js";
import { CONTROL_API_OPERATIONS_PATH } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentControlCli } from "../src/operations/control-api.ts";
import type { CommandsServiceTaskAdapter } from "../src/platform/commands-service-task-adapter.ts";
import { makeRequest, responseBody, responseRecorder, withControlApiCredential } from "./support/control-api-harness.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICE_TOKEN = "s".repeat(64);
const EXECUTION_ID = "0123456789abcdef0123456789abcdef";
const API_CREDENTIAL = { token: SERVICE_TOKEN, viewers: "viewer", operators: "operator" } as const;

const workingTask: Task = {
    taskId: EXECUTION_ID,
    status: "working",
    ttl: 120_000,
    createdAt: "2026-12-28T00:00:00.000Z",
    lastUpdatedAt: "2026-12-28T00:00:00.000Z",
    pollInterval: 150
};
const cancelledTask: Task = { ...workingTask, status: "cancelled", lastUpdatedAt: "2026-12-28T00:00:01.000Z" };
const nativeResult: CallToolResult = {
    content: [{ type: "text", text: "command result" }],
    isError: false,
    structuredContent: { status: "succeeded" }
};

test("authenticated Control API operations enforce owner scope and preserve native task lifecycle shapes", async () => {
    const calls: string[] = [];
    const bindings: Parameters<CommandsServiceTaskAdapter["forScope"]>[0][] = [];
    const adapter: CommandsServiceTaskAdapter = {
        forScope(binding) {
            bindings.push(binding);
            return {
                get: async (executionId) => {
                    calls.push(`get:${executionId}`);
                    return workingTask;
                },
                result: async (executionId) => {
                    calls.push(`result:${executionId}`);
                    return nativeResult;
                },
                list: async (cursor) => {
                    calls.push(`list:${cursor ?? ""}`);
                    return { tasks: [workingTask], nextCursor: "next-page" };
                },
                cancel: async (executionId) => {
                    calls.push(`cancel:${executionId}`);
                    return cancelledTask;
                }
            };
        }
    };
    const options = {
        repositoryRoot: REPOSITORY_ROOT,
        operationsCliFactory: (environment: NodeJS.ProcessEnv, actor: { readonly actor: string; readonly role: string }) =>
            createAutoDevelopmentControlCli({
                environment,
                operatorActor: actor.role === "operator" ? actor.actor : null,
                commandExecutionTaskAdapter: adapter
            })
    };

    await withControlApiCredential(API_CREDENTIAL, async () => {
        const viewerPath = `${CONTROL_API_OPERATIONS_PATH}/command-execution-tasks/execution_get`;
        const viewerRequest = makeRequest("POST", viewerPath, { executionId: EXECUTION_ID });
        Object.assign(viewerRequest.headers, {
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": "viewer"
        });
        const viewerResponse = responseRecorder();
        await didHandleControlApiRequest(viewerRequest, viewerResponse, viewerPath, options);
        assert.equal(viewerResponse.statusCode, 403, "the authenticated viewer cannot read operator-owned execution state");
        assert.equal(bindings.length, 0, "denied requests do not resolve an execution owner");

        const operations = [
            ["execution_get", { executionId: EXECUTION_ID }, workingTask],
            ["execution_result", { executionId: EXECUTION_ID }, nativeResult],
            ["execution_list", {}, { tasks: [workingTask], nextCursor: "next-page" }],
            ["execution_cancel", { executionId: EXECUTION_ID }, cancelledTask]
        ] as const;

        for (const [operation, body, expected] of operations) {
            const route = `${CONTROL_API_OPERATIONS_PATH}/command-execution-tasks/${operation}`;
            const request = makeRequest("POST", route, body);
            Object.assign(request.headers, {
                authorization: `Bearer ${SERVICE_TOKEN}`,
                "x-autodev-actor": "operator"
            });
            const response = responseRecorder();

            await didHandleControlApiRequest(request, response, route, options);

            assert.equal(response.statusCode, 200, `${operation} succeeds through the authenticated Control API: ${response.body}`);
            assert.deepEqual(responseBody(response)?.data, expected, `${operation} preserves the native Tasks payload`);
        }
    });

    assert.deepEqual(calls, [`get:${EXECUTION_ID}`, `result:${EXECUTION_ID}`, "list:", `cancel:${EXECUTION_ID}`]);
    assert.equal(bindings.length, 4, "each admitted operation resolves the verified task owner");
    for (const binding of bindings) {
        assert.equal(binding.actor, "operator", "actor identity comes from Control API authentication");
        assert.equal(binding.role, "orchestrator", "role comes from Runtime's trusted operation scope");
        assert.equal(path.resolve(binding.workspace), path.resolve(REPOSITORY_ROOT), "workspace comes from the host's Control API scope");
    }
});
