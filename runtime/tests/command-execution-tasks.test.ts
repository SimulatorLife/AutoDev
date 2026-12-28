import assert from "node:assert/strict";
import test from "node:test";

import { type Task } from "@modelcontextprotocol/sdk/types.js";
import { Cli, Mcp } from "incur";

import { AutoDevelopmentDiagnosticsError } from "../src/operations/autodev-diagnostics.ts";
import { type CommandExecutionTaskSessionResolver, createCommandExecutionTaskOperations } from "../src/operations/command-execution-tasks.ts";
import { AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA } from "../src/operations/policy-metadata.ts";

const COMMAND_EXECUTION_TASK_OPERATIONS = ["execution_get", "execution_result", "execution_list", "execution_cancel"] as const;
type CommandExecutionTaskTransportContext = Parameters<CommandExecutionTaskSessionResolver>[0];
type CommandExecutionTaskSession = Awaited<ReturnType<CommandExecutionTaskSessionResolver>>;

const NAME_COLLATOR = new Intl.Collator("en");
const EXECUTION_ID = "0123456789abcdef0123456789abcdef";
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_CLIENT_METADATA = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "autodev-tests", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
};
/**
The caller metadata that is not part of the protocol envelope. The envelope
keys the MCP transport requires are stripped before the operation sees them.
*/
const MCP_CALLER_METADATA = { "autodev.test/scope": "session-a" };

function mcpRequest(parameters: Record<string, unknown>, id: number): Request {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        "mcp-method": "tools/call"
    };
    if (typeof parameters.name === "string") headers["mcp-name"] = parameters.name;
    return new Request("http://autodev.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { ...parameters, _meta: { ...MCP_CLIENT_METADATA, ...MCP_CALLER_METADATA } }
        })
    });
}

async function captureCli(
    cli: ReturnType<typeof createCommandExecutionTaskOperations>,
    argv: string[]
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let exitCode: number | undefined;
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
        await cli.serve(argv, {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                chunks.push(chunk);
            }
        });
        return { output: chunks.join(""), status: exitCode ?? process.exitCode ?? 0 };
    } finally {
        process.exitCode = previousExitCode;
    }
}

function cliData(output: string): unknown {
    const envelope = JSON.parse(output) as { readonly ok?: boolean; readonly data?: unknown };
    return envelope.ok === true ? envelope.data : envelope;
}

function httpData(body: unknown): unknown {
    const envelope = body as { readonly data?: unknown };
    assert.ok(envelope && typeof envelope === "object" && "data" in envelope, "the HTTP transport returns the canonical data envelope");
    return envelope.data;
}

function mcpData(body: unknown): unknown {
    const result = (
        body as {
            readonly result?: {
                readonly structuredContent?: unknown;
                readonly content?: readonly { readonly type?: string; readonly text?: string }[];
            };
        }
    ).result;
    assert.ok(result, "the MCP transport returns a tool result");
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.find((entry) => entry.type === "text")?.text;
    assert.ok(text, "the MCP tool result carries textual data");
    return JSON.parse(text) as unknown;
}

function workingTask(): Task {
    return {
        taskId: EXECUTION_ID,
        status: "working",
        ttl: 120_000,
        createdAt: "2026-12-28T00:00:00.000Z",
        lastUpdatedAt: "2026-12-28T00:00:00.000Z",
        pollInterval: 150
    };
}

function cancelledTask(): Task {
    return {
        taskId: EXECUTION_ID,
        status: "cancelled",
        ttl: 120_000,
        createdAt: "2026-12-28T00:00:00.000Z",
        lastUpdatedAt: "2026-12-28T00:01:00.000Z",
        pollInterval: 150,
        statusMessage: "Client cancelled task execution."
    };
}

interface RecordedSession {
    readonly session: CommandExecutionTaskSession;
    readonly calls: { readonly operation: string; readonly argument: string | undefined }[];
    readonly cancellations: number;
}

function createSession(
    options: {
        readonly failure?: Error | undefined;
        readonly tasks?: readonly Task[] | undefined;
    } = {}
): RecordedSession {
    const calls: { operation: string; argument: string | undefined }[] = [];
    const state = { cancellations: 0 };
    const session: CommandExecutionTaskSession = {
        get: (executionId) => {
            calls.push({ operation: "get", argument: executionId });
            if (options.failure) return Promise.reject(options.failure);
            return Promise.resolve(options.tasks?.[0] ?? workingTask());
        },
        result: (executionId) => {
            calls.push({ operation: "result", argument: executionId });
            if (options.failure) return Promise.reject(options.failure);
            return Promise.resolve({
                content: [{ type: "text", text: "the command finished" }],
                isError: false,
                structuredContent: { commandId: "run_script", status: "succeeded" }
            });
        },
        list: (cursor) => {
            calls.push({ operation: "list", argument: cursor });
            if (options.failure) return Promise.reject(options.failure);
            return Promise.resolve({
                tasks: options.tasks ?? [workingTask()],
                ...(cursor === undefined && { nextCursor: "next-page" })
            });
        },
        cancel: (executionId) => {
            calls.push({ operation: "cancel", argument: executionId });
            if (options.failure) return Promise.reject(options.failure);
            if (state.cancellations === 0) state.cancellations += 1;
            return Promise.resolve(cancelledTask());
        }
    };
    return {
        session,
        calls,
        get cancellations() {
            return state.cancellations;
        }
    };
}

test("the canonical execution operations share one handler and schema across CLI, MCP and HTTP", async () => {
    const recorded = createSession();
    const contexts: CommandExecutionTaskTransportContext[] = [];
    const cli = createCommandExecutionTaskOperations((context) => {
        contexts.push(context);
        return recorded.session;
    });

    const commands = Cli.toCommands.get(cli);
    assert.ok(commands, "the operations register one Incur command map");
    assert.deepEqual(
        commands.keys().toArray().toSorted(NAME_COLLATOR.compare),
        [...COMMAND_EXECUTION_TASK_OPERATIONS].toSorted(NAME_COLLATOR.compare),
        "the surface registers exactly the canonical execution operations"
    );

    const schemaFor = (name: string) =>
        (commands.get(name) as { readonly options?: Parameters<typeof AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get>[0] } | undefined)?.options;
    const readPolicy = AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(schemaFor("execution_get")!);
    const cancelPolicy = AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(schemaFor("execution_cancel")!);
    assert.equal(readPolicy?.readOnly, true, "task reads carry explicit read-only API policy");
    assert.equal(readPolicy?.requiredRole, "operator", "task reads require an authenticated operator");
    assert.equal(cancelPolicy?.requiredRole, "operator", "task cancellation is restricted to operators");
    assert.equal(cancelPolicy?.audit?.action, "cancel_command_execution", "task cancellation is audited");

    const tools = Mcp.collectTools(commands, []);
    assert.deepEqual(
        tools.map((tool) => tool.name).toSorted(NAME_COLLATOR.compare),
        [...COMMAND_EXECUTION_TASK_OPERATIONS].toSorted(NAME_COLLATOR.compare),
        "every canonical operation is exposed as one MCP tool"
    );
    for (const tool of tools) {
        const entry = commands.get(tool.name);
        assert.ok(entry, "the MCP tool names a canonical command");
        assert.equal(tool.command, entry, "the MCP tool runs the canonical CLI handler and schema");
        assert.equal(tool.inputSchema.type, "object", "the MCP tool publishes the canonical input schema");
        assert.ok(tool.outputSchema, "the MCP tool publishes the canonical output schema");
    }

    const cliResult = await captureCli(cli, ["execution_get", "--execution-id", EXECUTION_ID, "--json"]);
    assert.equal(cliResult.status, 0, cliResult.output);
    const cliPayload = cliData(cliResult.output);

    const httpResponse = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${EXECUTION_ID}`));
    assert.equal(httpResponse.status, 200);
    const httpPayload = httpData(await httpResponse.json());

    const mcpResponse = await cli.fetch(mcpRequest({ name: "execution_get", arguments: { executionId: EXECUTION_ID } }, 1));
    assert.equal(mcpResponse.status, 200);
    const mcpPayload = mcpData(await mcpResponse.json());

    assert.deepEqual(cliPayload, workingTask());
    assert.deepEqual(httpPayload, cliPayload, "HTTP returns the same operation data as the CLI");
    assert.deepEqual(mcpPayload, cliPayload, "MCP returns the same operation data as the CLI");
    assert.deepEqual(
        recorded.calls,
        [
            { operation: "get", argument: EXECUTION_ID },
            { operation: "get", argument: EXECUTION_ID },
            { operation: "get", argument: EXECUTION_ID }
        ],
        "every surface runs the same handler with the same canonical input"
    );

    const listResponse = await cli.fetch(new Request("http://autodev.test/execution_list"));
    assert.equal(listResponse.status, 200);
    assert.deepEqual(httpData(await listResponse.json()), { tasks: [workingTask()], nextCursor: "next-page" });

    const nativeResult = {
        content: [{ type: "text", text: "the command finished" }],
        isError: false,
        structuredContent: { commandId: "run_script", status: "succeeded" }
    };
    const resultCli = await captureCli(cli, ["execution_result", "--execution-id", EXECUTION_ID, "--json"]);
    assert.equal(resultCli.status, 0, resultCli.output);
    const resultHttp = await cli.fetch(new Request(`http://autodev.test/execution_result?executionId=${EXECUTION_ID}`));
    assert.equal(resultHttp.status, 200);
    const resultMcp = await cli.fetch(mcpRequest({ name: "execution_result", arguments: { executionId: EXECUTION_ID } }, 2));
    assert.equal(resultMcp.status, 200);
    assert.deepEqual(cliData(resultCli.output), nativeResult, "the native result shape is preserved");
    assert.deepEqual(httpData(await resultHttp.json()), nativeResult, "HTTP preserves the native result shape");
    assert.deepEqual(mcpData(await resultMcp.json()), nativeResult, "MCP preserves the native result shape");
});

test("the resolver receives only the trusted transport context", async () => {
    const recorded = createSession();
    const contexts: CommandExecutionTaskTransportContext[] = [];
    const cli = createCommandExecutionTaskOperations((context) => {
        contexts.push(context);
        return recorded.session;
    });

    await captureCli(cli, ["execution_get", "--execution-id", EXECUTION_ID, "--json"]);
    assert.equal(contexts.length, 1);
    assert.deepEqual(
        Object.keys(contexts[0]!).toSorted(NAME_COLLATOR.compare),
        ["metadata", "request", "signal"],
        "the resolver receives the transport context and nothing else"
    );
    assert.equal(contexts[0]!.metadata, undefined, "the CLI transport supplies no request metadata");
    assert.equal(contexts[0]!.request, undefined, "the CLI transport supplies no HTTP request");
    assert.equal(contexts[0]!.signal, undefined, "the CLI transport supplies no cancellation signal");
    assert.equal(JSON.stringify(contexts[0]).includes(EXECUTION_ID), false, "the operation input never reaches the resolver as authority");

    const httpResponse = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${EXECUTION_ID}`));
    assert.equal(httpResponse.status, 200);
    assert.ok(contexts[1]!.request instanceof Request, "the HTTP transport supplies the inbound request");
    assert.ok(contexts[1]!.signal instanceof AbortSignal, "the HTTP transport supplies the request signal");
    assert.equal(contexts[1]!.metadata, undefined, "the HTTP transport supplies no MCP metadata");

    const mcpResponse = await cli.fetch(mcpRequest({ name: "execution_get", arguments: { executionId: EXECUTION_ID } }, 1));
    assert.equal(mcpResponse.status, 200);
    assert.deepEqual(contexts[2]!.metadata, MCP_CALLER_METADATA, "the MCP transport supplies the caller's request metadata");
    assert.ok(contexts[2]!.signal instanceof AbortSignal, "the MCP transport supplies the cancellation signal");
    assert.equal(JSON.stringify(contexts[2]!.metadata).includes(EXECUTION_ID), false, "the operation input never reaches the resolver as authority");

    const before = contexts.length;
    const rejectedCli = await captureCli(cli, ["execution_get", "--execution-id", EXECUTION_ID, "--owner", "another-session", "--json"]);
    assert.notEqual(rejectedCli.status, 0, "the CLI refuses a caller-named scope");
    const rejectedHttp = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${EXECUTION_ID}&owner=another-session`));
    assert.equal(rejectedHttp.status, 400, "HTTP refuses a caller-named scope");
    const rejectedMcp = await cli.fetch(mcpRequest({ name: "execution_get", arguments: { executionId: EXECUTION_ID, workspace: "/elsewhere" } }, 2));
    assert.equal(rejectedMcp.status, 200);
    const rejectedEnvelope = (await rejectedMcp.json()) as { readonly result?: { readonly isError?: boolean } };
    assert.equal(rejectedEnvelope.result?.isError, true, "MCP refuses a caller-named scope");
    assert.equal(contexts.length, before, "a refused scope never reaches the resolver");
});

test("a foreign-scope failure propagates instead of falling back to another scope", async () => {
    const recorded = createSession({
        failure: new AutoDevelopmentDiagnosticsError("autodev_control_api_task_session_mismatch", "That execution did not run in this session.")
    });
    const cli = createCommandExecutionTaskOperations(() => recorded.session);

    const cliResult = await captureCli(cli, ["execution_get", "--execution-id", EXECUTION_ID, "--json"]);
    assert.notEqual(cliResult.status, 0, "the CLI reports the foreign-scope failure");
    const cliFailure = JSON.parse(cliResult.output) as { readonly code?: string; readonly message?: string };
    assert.equal(cliFailure.code, "autodev_control_api_task_session_mismatch", "the canonical failure code propagates");
    assert.equal(cliFailure.message, "That execution did not run in this session.");

    const httpResponse = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${EXECUTION_ID}`));
    assert.ok(httpResponse.status >= 400, "HTTP reports the foreign-scope failure");
    const httpFailure = JSON.parse(await httpResponse.text()) as {
        readonly error?: { readonly code?: string; readonly message?: string };
    };
    assert.equal(httpFailure.error?.code, "autodev_control_api_task_session_mismatch", "the canonical failure code propagates");
    assert.equal(httpFailure.error?.message, "That execution did not run in this session.");

    const mcpResponse = await cli.fetch(mcpRequest({ name: "execution_get", arguments: { executionId: EXECUTION_ID } }, 1));
    assert.equal(mcpResponse.status, 200);
    const envelope = (await mcpResponse.json()) as {
        readonly result?: {
            readonly isError?: boolean;
            readonly structuredContent?: unknown;
            readonly _meta?: { readonly error?: { readonly code?: string } };
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    assert.equal(envelope.result?.isError, true, "MCP reports the foreign-scope failure as a tool error");
    assert.equal(envelope.result?._meta?.error?.code, "autodev_control_api_task_session_mismatch", "the canonical failure code propagates");
    assert.equal(
        envelope.result?.content?.find((entry) => entry.type === "text")?.text,
        "That execution did not run in this session.",
        "the foreign-scope failure message propagates"
    );
    assert.equal(envelope.result?.structuredContent, undefined, "a failed operation returns no fallback data");
});

test("cancellation is idempotent through the adapter result", async () => {
    const recorded = createSession();
    const cli = createCommandExecutionTaskOperations(() => recorded.session);

    const first = await captureCli(cli, ["execution_cancel", "--execution-id", EXECUTION_ID, "--json"]);
    assert.equal(first.status, 0, first.output);
    const second = await captureCli(cli, ["execution_cancel", "--execution-id", EXECUTION_ID, "--json"]);
    assert.equal(second.status, 0, second.output);

    assert.deepEqual(cliData(first.output), cancelledTask(), "the first cancellation reports the settled execution");
    assert.deepEqual(cliData(second.output), cliData(first.output), "repeating the cancellation reports the same settled execution");
    assert.equal(recorded.cancellations, 1, "the adapter settles the physical cancellation only once");
    assert.deepEqual(
        recorded.calls,
        [
            { operation: "cancel", argument: EXECUTION_ID },
            { operation: "cancel", argument: EXECUTION_ID }
        ],
        "each public call reaches the adapter, which owns cancellation idempotence"
    );
});
