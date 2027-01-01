import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";

import { drainOpencliProxy } from "../src/platform/opencli-maintenance.ts";
import { createOpencliHealthServer, processRunner } from "../src/providers/opencli.ts";
import { opencliRefusalFailureClass } from "../src/providers/opencli-readiness.ts";
import {
    buildOpencliRoleTaskSpec,
    composeOpencliRolePrompt,
    executeOpencliRoleTurn,
    OPENCLI_ROLE_BINDING_TIMEOUT_SECONDS,
    OPENCLI_ROLE_TURN_PATH,
    OPENCLI_ROLE_TURNS_PREFIX,
    OPENCLI_ROUTER_AUTH_VARIABLE,
    type OpencliRoleBindings,
    type OpencliRoleTaskSpec,
    opencliRoleTurnBudgetSeconds,
    OpencliRoleTurnRejected,
    resolveOpencliServiceEndpoint,
    runOpencliRoleTurn
} from "../src/providers/opencli-role.ts";
import { OpencliCommandError, parseOpencliOutput } from "../src/providers/opencli-turn.ts";
import { type ChatgptConversationRoleBinding, roleBindingPrompt } from "../src/shared/chatgpt-conversation-roles.ts";
import type { OpencliBrowserBridgeReadiness } from "../src/shared/opencli-bridge-readiness.ts";
import { type OpencliMaintenanceClaim, queryOpencliMaintenance, requestOpencliMaintenance } from "../src/shared/opencli-maintenance.ts";
import { roleSubagent } from "../src/shared/role-subagents.ts";
import { providerPhasesFromResponse } from "../src/telemetry/provider-phases.ts";
import { installControlApiCredential } from "./support/control-api-harness.ts";

/**
A stand-in for a Node child process. A real ChildProcess reports its lifecycle
through emitter events, so the fixture models the same notifications with the
standard EventTarget and adapts the emitter calls the runner makes.
*/
class FakeChildProcess extends EventTarget {
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly stdio: [null, PassThrough, PassThrough, PassThrough] = [null, this.stdout, this.stderr, new PassThrough()];

    once(event: string, listener: (...arguments_: unknown[]) => void): this {
        const handler = (dispatched: Event): void => {
            listener(...((dispatched as CustomEvent<unknown[]>).detail ?? []));
        };
        this.addEventListener(event, handler, { once: true });
        return this;
    }

    emit(event: string, ...arguments_: unknown[]): boolean {
        return this.dispatchEvent(new CustomEvent(event, { detail: arguments_ }));
    }

    kill(): boolean {
        return true;
    }
}

test("managed web role prompts project the exact canonical shared-main policy without changing role scope", () => {
    const baseline = readFileSync(new URL("../../.rulesync/global/rules/agent-baseline.md", import.meta.url), "utf8");
    const start = baseline.indexOf("## Shared main checkout\n");
    const end = baseline.indexOf("\n## ", start + 1);
    assert.ok(start !== -1 && end > start);
    const collaboration = baseline.slice(start, end).trimEnd();
    const systemPrompt = roleSubagent("worker").prompt.trim();
    const options = {
        role: "worker",
        systemPrompt,
        repository: "Fixture",
        task: "Add one function comment.",
        mcpApp: "AutoDev"
    };
    const prompt = composeOpencliRolePrompt(options);
    assert.ok(prompt.startsWith(systemPrompt));
    assert.equal(prompt.split(collaboration).length, 2);
    assert.match(prompt, /Act only through the "AutoDev" app's tools/u);
    assert.ok(prompt.endsWith(options.task));
    assert.equal(composeOpencliRolePrompt({ ...options, systemPrompt: systemPrompt + "\n\n" + collaboration }).split(collaboration).length, 2);

    const external = composeOpencliRolePrompt({ ...options, role: "github-worker", systemPrompt: roleSubagent("github-worker").prompt });
    assert.ok(!external.includes(collaboration));
    assert.match(external, /connected GitHub integration\/tools directly/u);
});

const roleBinding = { id: "0b5c2f1e-8d7a-4c3b-9e2f-1a2b3c4d5e6f", challenge: "c".repeat(32) };
const BOUND_CONVERSATION = "0123456789abcdef01234567";
const EXECUTION_ID = "8f1f4d0c-9a6b-4d2e-8f3a-1b2c3d4e5f60";

const task = buildOpencliRoleTaskSpec({
    executionId: EXECUTION_ID,
    role: "explorer",
    provider: "opencli-chatgpt",
    model: "opencli-chatgpt-balanced",
    sessionId: "opencli-role-regression",
    coordinatorSession: "opencli-coordinator-regression",
    workspace: process.cwd(),
    mcpApp: "AutoDev",
    roleBinding,
    systemPrompt: "",
    task: "Reply exactly PONG."
});

/**
The binding a browser conversation produces when it presents the challenge the
Runtime issued for this turn. The browser service stamps the challenge with
the execution it admitted, so the binding names that execution.
*/
const delegatedBinding = (executionId: string | null): ChatgptConversationRoleBinding | null =>
    executionId === null
        ? null
        : {
              conversationKey: BOUND_CONVERSATION,
              role: task.role,
              boundAt: new Date(0).toISOString(),
              delegation: {
                  executionId,
                  workerSession: task.sessionId,
                  coordinatorSession: task.coordinatorSession,
                  workspace: task.workspace
              }
          };

/**
Every turn runs under its own execution: the execution id is the turn's
idempotency key, so a second turn never reads the first turn's result.
*/
const nextTask = (): OpencliRoleTaskSpec => ({ ...task, executionId: randomUUID() });

test("delegation uses the authenticated browser owner with native role argv and errors", async (t) => {
    const token = "fixture-token";
    const calls: string[][] = [];
    let error: OpencliCommandError | undefined;
    let isPresented = true;
    let stampedExecutionId: string | null = null;
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        roleBindings: {
            presentedBy: (id) => (isPresented && id === roleBinding.id ? BOUND_CONVERSATION : null),
            bindingOf: (id) => (isPresented && id === roleBinding.id ? delegatedBinding(stampedExecutionId) : null),
            stampExecution: (id, executionId) => {
                if (id !== roleBinding.id) return false;
                stampedExecutionId = executionId;
                return true;
            }
        },
        run: async ({ args }) => {
            calls.push([...args]);
            if (error) throw error;
            return [{ response: "PONG", conversationId: "test-conversation" }];
        }
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const port = (server.address() as AddressInfo).port;
    const variables = {
        [OPENCLI_ROUTER_AUTH_VARIABLE]: token,
        CODEX_OPENCLI_PROXY_HOST: "127.0.0.1",
        CODEX_OPENCLI_PROXY_PORT: String(port)
    };
    const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
    Object.assign(process.env, variables);
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const endpoint = `http://127.0.0.1:${port}${OPENCLI_ROLE_TURN_PATH}`;
    const request = {
        executionId: EXECUTION_ID,
        role: task.role,
        provider: task.provider,
        model: task.model,
        sessionId: task.sessionId,
        coordinatorSession: task.coordinatorSession,
        workspace: task.workspace,
        conversationId: null,
        mcpApp: task.mcpApp,
        roleBinding,
        prompt: task.prompt,
        timeoutSeconds: task.timeoutSeconds
    };
    const unauthorized = await fetch(endpoint, { method: "POST", body: "{}" });
    assert.equal(unauthorized.status, 401);
    const invalid = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...request, args: ["arbitrary"] })
    });
    assert.equal(invalid.status, 400);
    assert.equal(calls.length, 0);
    const oversized = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...request, padding: "x".repeat(512 * 1024) })
    });
    assert.equal(oversized.status, 400);
    assert.equal(calls.length, 0, "oversized role turns cannot reach the runner");
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = "incorrect-token";
    await assert.rejects(runOpencliRoleTurn(task), OpencliRoleTurnRejected);
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = token;
    await assert.rejects(runOpencliRoleTurn({ ...task, role: "unknown-role" }), OpencliRoleTurnRejected);
    await assert.rejects(runOpencliRoleTurn({ ...task, prompt: "" }), OpencliRoleTurnRejected);
    await assert.rejects(runOpencliRoleTurn(task, AbortSignal.abort()), OpencliRoleTurnRejected);
    // A new conversation on the gateway's app must carry its role binding.
    await assert.rejects(runOpencliRoleTurn({ ...task, roleBinding: null }), OpencliRoleTurnRejected);
    assert.equal(calls.length, 0, "definitive admission rejections cannot run a browser turn");

    assert.deepEqual(await runOpencliRoleTurn(nextTask()), {
        outputText: "PONG",
        exitCode: 0,
        conversationId: "test-conversation",
        // The fake adapter never reported submitting, so no phase was measured.
        phases: null
    });
    // The new conversation first binds itself to the role, then receives the
    // task. The handshake carries its own bounded budget: it must not spend
    // the coding turn's budget.
    assert.deepEqual(calls[0], [
        "chatgpt",
        "ask",
        roleBindingPrompt(roleBinding.challenge),
        "--model",
        "balanced",
        "--app",
        "AutoDev",
        "--new",
        "true",
        "--timeout",
        String(Math.min(task.timeoutSeconds, OPENCLI_ROLE_BINDING_TIMEOUT_SECONDS)),
        "-f",
        "json"
    ]);
    assert.deepEqual(calls[1], [
        "chatgpt",
        "ask",
        task.prompt,
        "--model",
        "balanced",
        "--app",
        "AutoDev",
        "--conversation",
        "test-conversation",
        "--timeout",
        String(task.timeoutSeconds),
        "-f",
        "json"
    ]);
    // A conversation that never presented its challenge never receives the task,
    // and the refusal settles before the task started, so another route may serve it.
    isPresented = false;
    calls.length = 0;
    await assert.rejects(
        runOpencliRoleTurn(nextTask()),
        (cause: unknown) =>
            cause instanceof OpencliRoleTurnRejected && cause.code === "ROLE_UNBOUND" && cause.settlementReason === "rejected_before_start"
    );
    assert.equal(calls.length, 1);
    isPresented = true;
    error = new OpencliCommandError("App unavailable (Connect the role app)", "APP_NOT_FOUND", 1);
    await assert.rejects(
        runOpencliRoleTurn(nextTask()),
        (cause: unknown) =>
            cause instanceof OpencliCommandError &&
            !(cause instanceof OpencliRoleTurnRejected) &&
            cause.code === "APP_NOT_FOUND" &&
            cause.exitCode === 1 &&
            cause.message === error?.message
    );
    error = new OpencliCommandError("ChatGPT reasoning effort did not switch to Fast.", "COMMAND_EXEC", 1, {
        settled: true,
        settlementReason: "rejected_before_start"
    });
    await assert.rejects(
        runOpencliRoleTurn(nextTask()),
        (cause: unknown) => cause instanceof OpencliRoleTurnRejected && cause.settled === true && cause.settlementReason === "rejected_before_start"
    );
    error = new OpencliCommandError("ChatGPT composer unavailable after submission.", "COMMAND_EXEC", 1, {
        settled: false,
        settlementReason: "cleanup_unverified"
    });
    await assert.rejects(
        runOpencliRoleTurn(nextTask()),
        (cause: unknown) => cause instanceof OpencliCommandError && !(cause instanceof OpencliRoleTurnRejected) && cause.settled === false
    );
    error = new OpencliCommandError("OpenCLI could not start process: ENOENT", "COMMAND_EXEC", null);
    await assert.rejects(
        runOpencliRoleTurn(nextTask()),
        (cause: unknown) => cause instanceof OpencliCommandError && cause.exitCode === null && /ENOENT/u.test(cause.message)
    );
});

/**
Start the browser service a role turn talks to, with an authenticated role
binding store the fixture controls.
*/
const startFixtureService = async (
    t: TestContext,
    token: string,
    roleBindings: OpencliRoleBindings,
    run: (request: { readonly args: readonly string[] }) => Promise<Record<string, unknown>[]>
): Promise<{ readonly port: number; readonly calls: string[][] }> => {
    const calls: string[][] = [];
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        roleBindings,
        run: async (request) => {
            calls.push([...request.args]);
            return run(request);
        }
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        server.closeAllConnections();
        server.close();
    });
    const port = (server.address() as AddressInfo).port;
    const variables = {
        [OPENCLI_ROUTER_AUTH_VARIABLE]: token,
        CODEX_OPENCLI_PROXY_HOST: "127.0.0.1",
        CODEX_OPENCLI_PROXY_PORT: String(port)
    };
    const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
    Object.assign(process.env, variables);
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    return { port, calls };
};

test("a binding that belongs to another delegation never receives the task", async (t) => {
    const token = "fixture-cross-delegation-token";
    const { calls } = await startFixtureService(
        t,
        token,
        {
            presentedBy: () => BOUND_CONVERSATION,
            // The conversation was bound to a different worker's delegation.
            bindingOf: () => ({
                conversationKey: BOUND_CONVERSATION,
                role: task.role,
                boundAt: new Date(0).toISOString(),
                delegation: {
                    executionId: "3a2b1c0d-9e8f-4a7b-8c9d-0e1f2a3b4c5d",
                    workerSession: "another-worker-session",
                    coordinatorSession: task.coordinatorSession,
                    workspace: task.workspace
                }
            }),
            stampExecution: () => true
        },
        async () => [{ response: "PONG", conversationId: "test-conversation" }]
    );
    await assert.rejects(
        runOpencliRoleTurn(nextTask()),
        (cause: unknown) =>
            cause instanceof OpencliRoleTurnRejected && cause.code === "ROLE_UNBOUND" && cause.settlementReason === "rejected_before_start"
    );
    assert.equal(calls.length, 1, "only the role binding prompt ran; the task was never sent");
});

test("a challenge the browser service cannot stamp refuses the turn before any browser call", async (t) => {
    const token = "fixture-unstamped-token";
    const { calls, port } = await startFixtureService(
        t,
        token,
        {
            presentedBy: () => BOUND_CONVERSATION,
            bindingOf: () => null,
            // The challenge carries no admitted execution, so nothing may be
            // bound to it.
            stampExecution: () => false
        },
        async () => [{ response: "PONG", conversationId: "test-conversation" }]
    );
    const turn = nextTask();
    await assert.rejects(
        runOpencliRoleTurn(turn),
        (cause: unknown) => cause instanceof OpencliRoleTurnRejected && cause.code === "EXECUTION_CONFLICT" && cause.settled === true
    );
    assert.equal(calls.length, 0, "an unstamped challenge never reaches the browser");
    // The refused turn settles the execution it admitted, so nothing is left
    // open behind it.
    const record = (await (
        await fetch(`http://127.0.0.1:${String(port)}${OPENCLI_ROLE_TURNS_PREFIX}${String(turn.executionId)}`, {
            headers: { authorization: `Bearer ${token}` }
        })
    ).json()) as { execution: { state: string; settled: boolean; settlementReason: string | null } };
    assert.equal(record.execution.state, "failed");
    assert.equal(record.execution.settled, true);
    assert.equal(record.execution.settlementReason, "rejected_before_start");
    // A retry reads that settlement instead of an execution still in progress.
    await assert.rejects(
        runOpencliRoleTurn(turn),
        (cause: unknown) => cause instanceof OpencliRoleTurnRejected && cause.code === "EXECUTION_CONFLICT" && cause.settled === true
    );
    assert.equal(calls.length, 0);
});

test("a turn that binds its role carries the handshake budget on both sides", () => {
    // The browser service and the transport that waits for it agree on the
    // deadline: a client that gave up at the coding budget would report an
    // uncertain outcome while the browser turn was still running.
    assert.equal(opencliRoleTurnBudgetSeconds({ timeoutSeconds: 300, roleBinding: null }), 300);
    assert.equal(opencliRoleTurnBudgetSeconds({ timeoutSeconds: 300, roleBinding }), 300 + OPENCLI_ROLE_BINDING_TIMEOUT_SECONDS);
    assert.ok(opencliRoleTurnBudgetSeconds({ timeoutSeconds: 300, roleBinding }) > 300, "a binding turn's deadline exceeds the coding budget");
});

test("pre-submit adapter errors retain rejection evidence, but unknown outcomes do not", () => {
    const message = "ChatGPT reasoning effort did not switch to Fast.";
    const parse = (code: string, outcome?: string) =>
        parseOpencliOutput(JSON.stringify({ ok: false, error: { code, message, ...(outcome && { outcome }) } }), 1);
    assert.throws(
        () => parse("PRE_SUBMIT_REJECTED"),
        (error: unknown) => error instanceof OpencliCommandError && error.settled === true && error.settlementReason === "rejected_before_start"
    );
    assert.throws(
        () => parse("PRE_SUBMIT_AUTH_REQUIRED"),
        (error: unknown) =>
            error instanceof OpencliCommandError && error.code === "AUTH_REQUIRED" && error.settlementReason === "rejected_before_start"
    );
    assert.throws(
        () => parse("PRE_SUBMIT_REJECTED", "unknown"),
        (error: unknown) => error instanceof OpencliCommandError && error.settled === false && error.settlementReason === "cleanup_unverified"
    );
    // Only the adapter's proof that nothing was submitted narrows a failure.
    for (const [code, outcome, failureClass] of [
        ["PRE_SUBMIT_MODEL_UNAVAILABLE", undefined, "model_unavailable"],
        ["PRE_SUBMIT_REJECTED", undefined, "model_unavailable"],
        ["PRE_SUBMIT_AUTH_REQUIRED", undefined, "sign_in_required"],
        ["PRE_SUBMIT_MODEL_UNAVAILABLE", "unknown", null],
        ["PRE_SUBMIT_AUTH_REQUIRED", "unknown", null],
        ["MODEL_UNAVAILABLE", undefined, null],
        ["COMMAND_EXEC", undefined, null]
    ] as const)
        assert.throws(
            () => parse(code, outcome),
            (error) => opencliRefusalFailureClass(error) === failureClass,
            `${code} ${outcome ?? "settled"}`
        );
    assert.throws(
        () => parse("COMMAND_EXEC"),
        (error: unknown) => error instanceof OpencliCommandError && error.settlementReason === null
    );
});

test("authorized Gemini turns publish the observed model list without a separate discovery command", async (t) => {
    const token = "fixture-model-observation-token";
    const calls: string[][] = [];
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        run: async ({ args }) => {
            calls.push([...args]);
            return [{ response: "💬 OK", url: "https://gemini.google.com/app/gem-123", models: ["3.1-pro", "3.8-flash"] }];
        }
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        server.closeAllConnections();
        server.close();
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const listUrl = `${baseUrl}/v1/models?provider=opencli-gemini`;
    assert.equal((await fetch(listUrl)).status, 503);
    const response = await fetch(`${baseUrl}${OPENCLI_ROLE_TURN_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
            role: "github-worker",
            provider: "opencli-gemini",
            model: "opencli-gemini-3.1-pro",
            sessionId: "gemini-role-test",
            coordinatorSession: "gemini-role-test",
            workspace: process.cwd(),
            conversationId: null,
            mcpApp: null,
            roleBinding: null,
            prompt: "Return OK.",
            timeoutSeconds: 30
        })
    });
    assert.equal(response.status, 200);
    const first = await fetch(listUrl);
    assert.equal(first.status, 200);
    assert.ok(first.headers.get("x-autodev-model-observed-at"));
    const payload = (await first.json()) as { data: { id: string }[] };
    assert.deepEqual(
        payload.data.map((entry) => entry.id),
        ["opencli-gemini-3.1-pro", "opencli-gemini-3.8-flash"]
    );
    const second = await fetch(listUrl);
    assert.equal(second.headers.get("x-autodev-model-observed-at"), first.headers.get("x-autodev-model-observed-at"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[1], "ask");
});

test("a role turn reports the wait for a site tab apart from the time on the site", async (t) => {
    const token = "fixture-phase-token";
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        run: async ({ onProgress }) => {
            // The adapter holds a tab and has sent the prompt: the queue ends here.
            await new Promise((resolve) => setTimeout(resolve, 30));
            onProgress?.({ phase: "submitted", conversationId: "gem-123" });
            await new Promise((resolve) => setTimeout(resolve, 30));
            return [{ response: "💬 OK", url: "https://gemini.google.com/app/gem-123", models: [] }];
        }
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        server.closeAllConnections();
        server.close();
    });
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${OPENCLI_ROLE_TURN_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
            role: "github-worker",
            provider: "opencli-gemini",
            model: "opencli-gemini-3.1-pro",
            sessionId: "gemini-role-test",
            coordinatorSession: "gemini-role-test",
            workspace: process.cwd(),
            conversationId: null,
            mcpApp: null,
            roleBinding: null,
            prompt: "Return OK.",
            timeoutSeconds: 30
        })
    });
    assert.equal(response.status, 200);
    const phases = providerPhasesFromResponse(await response.json());
    assert.ok(phases, "the response reports the turn's phases");
    assert.ok(phases.queuedMs >= 25, `queued ${String(phases.queuedMs)}ms`);
    assert.ok(phases.onSiteMs >= 25, `on site ${String(phases.onSiteMs)}ms`);
});

test("a role turn the adapter never submitted reports no phases rather than zero", async (t) => {
    const token = "fixture-unsubmitted-token";
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        run: async () => [{ response: "💬 OK", url: "https://gemini.google.com/app/gem-123", models: [] }]
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        server.closeAllConnections();
        server.close();
    });
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${OPENCLI_ROLE_TURN_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
            role: "github-worker",
            provider: "opencli-gemini",
            model: "opencli-gemini-3.1-pro",
            sessionId: "gemini-role-test",
            coordinatorSession: "gemini-role-test",
            workspace: process.cwd(),
            conversationId: null,
            mcpApp: null,
            roleBinding: null,
            prompt: "Return OK.",
            timeoutSeconds: 30
        })
    });
    assert.equal(response.status, 200);
    assert.equal(providerPhasesFromResponse(await response.json()), null);
});

test("Gemini role turns forward model and thinking level, handle fallbacks, strip prefix, and map quota errors", async () => {
    const calls: string[][] = [];
    const geminiTask = buildOpencliRoleTaskSpec({
        role: "explorer",
        provider: "opencli-gemini",
        model: "opencli-gemini-3.1-pro",
        reasoningEffort: "high",
        sessionId: "gemini-role-test",
        workspace: process.cwd(),
        systemPrompt: "",
        task: "Return OK."
    });
    let mode: "ok" | "thinking-fail" | "limit" | "mismatch" = "ok";
    const result = await executeOpencliRoleTurn(
        geminiTask,
        async ({ args }) => {
            calls.push([...args]);
            if (mode === "thinking-fail" && args.includes("--thinking")) {
                throw new OpencliCommandError("--thinking 'high' is not available", "COMMAND_EXEC", 1);
            }
            if (mode === "limit") {
                throw new OpencliCommandError('Gemini model "3.1-pro" is out of usage: Limit resets Nov 9, 9:26 PM', "MODEL_LIMIT", 1);
            }
            if (mode === "mismatch") {
                return [{ response: "💬 hi", url: "https://gemini.google.com/app/other-chat" }];
            }
            return [{ response: "💬 OK", url: "https://gemini.google.com/app/gem-123" }];
        },
        AbortSignal.timeout(5000)
    );
    assert.deepEqual(result, {
        outputText: "OK",
        exitCode: 0,
        conversationId: "gem-123"
    });
    assert.ok(calls[0]?.includes("--model"));
    assert.ok(calls[0]?.includes("3.1-pro"));
    assert.ok(calls[0]?.includes("--thinking"));
    assert.ok(calls[0]?.includes("high"));

    mode = "thinking-fail";
    const fallback = await executeOpencliRoleTurn(
        geminiTask,
        async ({ args }) => {
            calls.push([...args]);
            if (args.includes("--thinking")) {
                throw new OpencliCommandError("--thinking 'high' is not available", "COMMAND_EXEC", 1);
            }
            return [
                {
                    response: "💬 Fallback OK",
                    url: "https://gemini.google.com/app/gem-123"
                }
            ];
        },
        AbortSignal.timeout(5000)
    );
    assert.equal(fallback.outputText, "Fallback OK");

    mode = "limit";
    await assert.rejects(
        executeOpencliRoleTurn(
            geminiTask,
            async () => {
                throw new OpencliCommandError('Gemini model "3.1-pro" is out of usage: Limit resets Nov 9, 9:26 PM', "MODEL_LIMIT", 1);
            },
            AbortSignal.timeout(5000)
        ),
        (error: unknown) => error instanceof OpencliCommandError && error.code === "MODEL_LIMIT"
    );
});

test("Gemini operator-action failures do not resubmit with a different model or thinking level", async () => {
    const geminiTask = buildOpencliRoleTaskSpec({
        role: "explorer",
        provider: "opencli-gemini",
        model: "opencli-gemini-3.1-pro",
        reasoningEffort: "high",
        sessionId: "gemini-operator-action",
        workspace: process.cwd(),
        systemPrompt: "",
        task: "Return OK."
    });
    for (const failure of [
        new OpencliCommandError("Gemini model selection: human verification required", "COMMAND_EXEC", 1),
        new OpencliCommandError("Could not select thinking level", "AUTH_REQUIRED", 1),
        new OpencliCommandError("Gemini model selection outcome unknown", "command_result_unknown", 1, {
            settled: false,
            settlementReason: "cleanup_unverified"
        })
    ]) {
        let calls = 0;
        await assert.rejects(
            executeOpencliRoleTurn(
                geminiTask,
                async () => {
                    calls += 1;
                    throw failure;
                },
                AbortSignal.timeout(5000)
            ),
            (error: unknown) => error === failure
        );
        assert.equal(calls, 1);
    }
});

const bridgeReady = async (): Promise<OpencliBrowserBridgeReadiness> => ({
    state: "ready",
    contextId: "fixture-profile",
    detail: "connected"
});

test("processRunner uses the native bridge and sanitizes child environment", async () => {
    const previousToken = process.env[OPENCLI_ROUTER_AUTH_VARIABLE];
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = "super-secret-opencli-key";
    const restoreCredential = installControlApiCredential({ token: "super-secret-control-token" });
    let seenEnvironment: NodeJS.ProcessEnv | undefined;
    try {
        const runner = processRunner(() => ({ command: "opencli", args: [] }), { chatgpt: 1, gemini: 1 }, new Set(), bridgeReady, ((
            _command: string,
            _arguments: readonly string[],
            options: { env: NodeJS.ProcessEnv }
        ) => {
            seenEnvironment = options.env;
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.end(
                    JSON.stringify({
                        ok: true,
                        data: [{ response: "ok", conversationId: "c1" }]
                    })
                );
                child.emit("close", 0, null);
            });
            return child as unknown as ChildProcess;
        }) as never);
        await runner({
            args: ["chatgpt", "ask", "hi"],
            signal: AbortSignal.timeout(1000)
        });
        assert.equal(seenEnvironment?.[OPENCLI_ROUTER_AUTH_VARIABLE], undefined);
        assert.equal(seenEnvironment?.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.equal(seenEnvironment?.OPENCLI_CDP_ENDPOINT, undefined);
        assert.equal(seenEnvironment?.PLAYWRIGHT_BROWSERS_PATH, undefined);
        assert.equal(seenEnvironment?.OPENCLI_SITE_SLOTS, "chatgpt:1,gemini:1");
    } finally {
        if (previousToken === undefined) delete process.env[OPENCLI_ROUTER_AUTH_VARIABLE];
        else process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = previousToken;
        restoreCredential();
    }
});

test("processRunner preserves unknown browser outcomes after the child exits", async () => {
    const runner = processRunner(() => ({ command: "opencli", args: [] }), { chatgpt: 1, gemini: 1 }, new Set(), bridgeReady, (() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
            child.stdout.end(
                JSON.stringify({
                    ok: false,
                    error: { code: "command_result_unknown", message: "Command result unknown", outcome: "unknown" }
                })
            );
            child.emit("close", 1, null);
        });
        return child as unknown as ChildProcess;
    }) as never);
    await assert.rejects(
        runner({ args: ["chatgpt", "ask", "hi"], signal: AbortSignal.timeout(1000) }),
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.code === "command_result_unknown" &&
            error.settled === false &&
            error.settlementReason === "cleanup_unverified"
    );
});

test("processRunner cancellation does not claim settlement from child exit", async () => {
    const controller = new AbortController();
    const { promise: spawned, resolve: signalSpawned } = Promise.withResolvers<FakeChildProcess>();
    const runner = processRunner(() => ({ command: "opencli", args: [] }), { chatgpt: 1, gemini: 1 }, new Set(), bridgeReady, (() => {
        const child = new FakeChildProcess();
        signalSpawned(child);
        return child as unknown as ChildProcess;
    }) as never);
    const result = runner({ args: ["chatgpt", "ask", "hi"], signal: controller.signal });
    const rejected = assert.rejects(
        result,
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.code === "CANCELLED" &&
            error.settled === false &&
            error.settlementReason === "cleanup_unverified"
    );
    const child = await spawned;
    controller.abort();
    child.emit("close", null, "SIGTERM");
    await rejected;
});

test("processRunner refuses passive probes and a changed profile without spawning", async () => {
    let calls = 0;
    let selectedContext = "fixture-profile";
    const runner = processRunner(
        () => ({ command: "opencli", args: [] }),
        { chatgpt: 1, gemini: 1 },
        new Set(),
        async () => ({ state: "ready", contextId: selectedContext, detail: "connected" }),
        (() => {
            calls += 1;
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.end(JSON.stringify({ ok: true, data: [{ response: "OK" }] }));
                child.emit("close", 0, null);
            });
            return child as unknown as ChildProcess;
        }) as never
    );
    await assert.rejects(runner({ args: ["gemini", "models"], signal: AbortSignal.timeout(1000), existingPageOnly: true }));
    assert.equal(calls, 0);
    await runner({ args: ["chatgpt", "ask", "hi"], signal: AbortSignal.timeout(1000) });
    selectedContext = "different-profile";
    await assert.rejects(
        runner({ args: ["gemini", "ask", "hi"], signal: AbortSignal.timeout(1000) }),
        (error: unknown) => error instanceof OpencliCommandError && error.code === "BROWSER_UNAVAILABLE"
    );
    assert.equal(calls, 1);
});

test("resolveOpencliServiceEndpoint validates credentials and port/host strictly", () => {
    // Missing credential throws AUTH_REQUIRED
    assert.throws(
        () => resolveOpencliServiceEndpoint({}),
        (error: unknown) => error instanceof OpencliRoleTurnRejected && (error as OpencliRoleTurnRejected).code === "AUTH_REQUIRED"
    );

    // Non-loopback host rejected
    assert.throws(
        () => {
            resolveOpencliServiceEndpoint({
                [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
                CODEX_OPENCLI_PROXY_HOST: "192.168.1.1"
            });
        },
        (error: unknown) =>
            error instanceof OpencliRoleTurnRejected &&
            (error as OpencliRoleTurnRejected).code === "COMMAND_EXEC" &&
            (error as OpencliRoleTurnRejected).message.includes("loopback")
    );

    for (const invalidPort of ["not-a-port", "4100abc", "0x1004", "+4009", "4009.0", "70000", "0"]) {
        assert.throws(
            () =>
                resolveOpencliServiceEndpoint({
                    [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
                    CODEX_OPENCLI_PROXY_PORT: invalidPort
                }),
            (error: unknown) => error instanceof OpencliRoleTurnRejected && error.code === "COMMAND_EXEC",
            invalidPort
        );
    }
});

test("resolveOpencliServiceEndpoint formats IPv6 and returns correct endpoint URL", () => {
    // IPv6 loopback with brackets
    const result1 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
        CODEX_OPENCLI_PROXY_HOST: "[::1]",
        CODEX_OPENCLI_PROXY_PORT: "4005"
    });
    assert.equal(result1.baseUrl, "http://[::1]:4005");
    assert.equal(result1.token, "token");

    // IPv6 loopback without brackets
    const result2 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
        CODEX_OPENCLI_PROXY_HOST: "::1",
        CODEX_OPENCLI_PROXY_PORT: "4006"
    });
    assert.equal(result2.baseUrl, "http://[::1]:4006");

    // IPv4 loopback
    const result3 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
        CODEX_OPENCLI_PROXY_HOST: "127.0.0.1",
        CODEX_OPENCLI_PROXY_PORT: "4007"
    });
    assert.equal(result3.baseUrl, "http://127.0.0.1:4007");

    // localhost hostname
    const result4 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
        CODEX_OPENCLI_PROXY_HOST: "localhost",
        CODEX_OPENCLI_PROXY_PORT: "4008"
    });
    assert.equal(result4.baseUrl, "http://localhost:4008");
});

test("resolveOpencliServiceEndpoint uses defaults for empty/unset values", () => {
    // Unset host defaults to 127.0.0.1
    const result1 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token"
    });
    assert.equal(result1.baseUrl, "http://127.0.0.1:4004");

    // Empty host string defaults to 127.0.0.1
    const result2 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
        CODEX_OPENCLI_PROXY_HOST: ""
    });
    assert.equal(result2.baseUrl, "http://127.0.0.1:4004");

    // Empty port string uses default port
    const result3 = resolveOpencliServiceEndpoint({
        [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
        CODEX_OPENCLI_PROXY_PORT: ""
    });
    assert.equal(result3.baseUrl, "http://127.0.0.1:4004");
});

test("resolveOpencliServiceEndpoint rejects whitespace in configured endpoint values", () => {
    for (const environment of [
        {
            [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
            CODEX_OPENCLI_PROXY_HOST: " 127.0.0.1"
        },
        {
            [OPENCLI_ROUTER_AUTH_VARIABLE]: "token",
            CODEX_OPENCLI_PROXY_PORT: " 4009 "
        }
    ]) {
        assert.throws(
            () => resolveOpencliServiceEndpoint(environment),
            (error: unknown) => error instanceof OpencliRoleTurnRejected && error.code === "COMMAND_EXEC"
        );
    }
});

test("maintenance closes admission only while no browser work runs, and reopens on release", async (t) => {
    const token = "fixture-token";
    const answer = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let liveCommands = 0;
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        liveCommands: () => liveCommands,
        run: async () => {
            started.resolve();
            await answer.promise;
            return [{ response: "PONG", conversationId: "test-conversation" }];
        }
    });
    const server = createServer((request, response) => {
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        server.close();
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const query = () => queryOpencliMaintenance(baseUrl, token);
    const maintain = (action: "drain" | "release", claim: OpencliMaintenanceClaim) => requestOpencliMaintenance(baseUrl, token, action, claim);
    const control = { query, request: maintain };
    const newClaim = async (): Promise<OpencliMaintenanceClaim> => {
        const status = await query();
        assert.ok(status);
        return { incarnation: status.incarnation.id, challenge: status.challenge, nonce: randomUUID() };
    };
    const { site: _site, repository: _repository, ...wireTask } = task;
    const runTurn = async (executionId: string): Promise<{ status: number; body: Record<string, unknown> }> => {
        const response = await fetch(`${baseUrl}${OPENCLI_ROLE_TURN_PATH}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ ...wireTask, roleBinding: null, conversationId: "test-conversation", executionId })
        });
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const claim = await newClaim();

    assert.equal(await queryOpencliMaintenance(baseUrl, "wrong"), null);
    assert.equal(await requestOpencliMaintenance(baseUrl, "wrong", "drain", claim), null, "an unauthenticated caller learns and changes nothing");

    const finishedId = randomUUID();
    const running = runTurn(finishedId);
    await started.promise;
    const busy = await maintain("drain", claim);
    assert.deepEqual([busy?.drainedFor, busy?.activeWork], [null, 1]);
    assert.match(JSON.stringify(await drainOpencliProxy(control)), /1 browser operation\(s\) are running/u);
    answer.resolve();
    assert.equal((await running).status, 200, "a refused drain leaves the running turn alone");

    assert.equal(await maintain("drain", claim), null, "a refused busy claim cannot acquire a later idle service");
    liveCommands = 1;
    const commandClaim = await newClaim();
    assert.equal((await maintain("drain", commandClaim))?.drainedFor, null, "a command that outlived its turn still counts");
    liveCommands = 0;

    const outcome = await drainOpencliProxy(control);
    assert.ok("lease" in outcome);
    assert.equal(outcome.lease.pid, process.pid);
    assert.equal(await outcome.lease.confirm(), true);
    assert.match(JSON.stringify(await drainOpencliProxy(control)), /another maintenance drain is in progress/u);
    await maintain("release", commandClaim);
    assert.equal(await outcome.lease.confirm(), true, "only the holder can release");

    const refusedId = randomUUID();
    const refused = await runTurn(refusedId);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.settlementReason, "rejected_before_start");
    assert.equal((await runTurn(finishedId)).status, 200, "a recorded result stays readable");

    await outcome.lease.release();
    assert.equal(await outcome.lease.confirm(), false, "a released caller lease cannot reacquire admission");
    assert.equal((await runTurn(refusedId)).status, 200, "the refused turn was never admitted, so it can still run");
});
