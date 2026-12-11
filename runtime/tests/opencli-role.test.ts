import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createOpencliHealthServer, processRunner } from "../src/providers/opencli.ts";
import {
    buildOpencliRoleTaskSpec,
    executeOpencliRoleTurn,
    OPENCLI_ROLE_TURN_PATH,
    OPENCLI_ROUTER_AUTH_VARIABLE,
    OpencliRoleTurnRejected,
    runOpencliRoleTurn
} from "../src/providers/opencli-role.ts";
import { OpencliCommandError, parseOpencliOutput } from "../src/providers/opencli-turn.ts";
import { roleBindingPrompt } from "../src/shared/chatgpt-conversation-roles.ts";
import type { OpencliBrowserBridgeReadiness } from "../src/shared/opencli-bridge-readiness.ts";
import { providerPhasesFromResponse } from "../src/telemetry/provider-phases.ts";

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

const roleBinding = { id: "0b5c2f1e-8d7a-4c3b-9e2f-1a2b3c4d5e6f", challenge: "c".repeat(32) };
const BOUND_CONVERSATION = "0123456789abcdef01234567";

const task = buildOpencliRoleTaskSpec({
    role: "explorer",
    provider: "opencli-chatgpt",
    model: "opencli-chatgpt-balanced",
    sessionId: "opencli-role-regression",
    workspace: process.cwd(),
    mcpApp: "AutoDev",
    roleBinding,
    systemPrompt: "",
    task: "Reply exactly PONG."
});

test("delegation uses the authenticated browser owner with native role argv and errors", async (t) => {
    const token = "fixture-token";
    const calls: string[][] = [];
    let error: OpencliCommandError | undefined;
    let presented: string | null = BOUND_CONVERSATION;
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        roleBindings: { presentedBy: (id) => (id === roleBinding.id ? presented : null) },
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
        role: task.role,
        provider: task.provider,
        model: task.model,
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
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = "incorrect-token";
    await assert.rejects(runOpencliRoleTurn(task), OpencliRoleTurnRejected);
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = token;
    await assert.rejects(runOpencliRoleTurn({ ...task, role: "unknown-role" }), OpencliRoleTurnRejected);
    await assert.rejects(runOpencliRoleTurn({ ...task, prompt: "" }), OpencliRoleTurnRejected);
    await assert.rejects(runOpencliRoleTurn(task, AbortSignal.abort()), OpencliRoleTurnRejected);
    // A new conversation on the gateway's app must carry its role binding.
    await assert.rejects(runOpencliRoleTurn({ ...task, roleBinding: null }), OpencliRoleTurnRejected);
    assert.equal(calls.length, 0, "definitive admission rejections cannot run a browser turn");

    assert.deepEqual(await runOpencliRoleTurn(task), {
        outputText: "PONG",
        exitCode: 0,
        conversationId: "test-conversation",
        // The fake adapter never reported submitting, so no phase was measured.
        phases: null
    });
    // The new conversation first binds itself to the role, then receives the task.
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
        String(task.timeoutSeconds),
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
    presented = null;
    calls.length = 0;
    await assert.rejects(
        runOpencliRoleTurn(task),
        (cause: unknown) =>
            cause instanceof OpencliRoleTurnRejected && cause.code === "ROLE_UNBOUND" && cause.settlementReason === "rejected_before_start"
    );
    assert.equal(calls.length, 1);
    presented = BOUND_CONVERSATION;
    error = new OpencliCommandError("App unavailable (Connect the role app)", "APP_NOT_FOUND", 1);
    await assert.rejects(
        runOpencliRoleTurn(task),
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
        runOpencliRoleTurn(task),
        (cause: unknown) => cause instanceof OpencliRoleTurnRejected && cause.settled === true && cause.settlementReason === "rejected_before_start"
    );
    error = new OpencliCommandError("ChatGPT composer unavailable after submission.", "COMMAND_EXEC", 1, {
        settled: false,
        settlementReason: "cleanup_unverified"
    });
    await assert.rejects(
        runOpencliRoleTurn(task),
        (cause: unknown) => cause instanceof OpencliCommandError && !(cause instanceof OpencliRoleTurnRejected) && cause.settled === false
    );
    error = new OpencliCommandError("OpenCLI could not start process: ENOENT", "COMMAND_EXEC", null);
    await assert.rejects(
        runOpencliRoleTurn(task),
        (cause: unknown) => cause instanceof OpencliCommandError && cause.exitCode === null && /ENOENT/u.test(cause.message)
    );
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
    const previousCustomSecret = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = "super-secret-opencli-key";
    process.env.AUTODEV_CONTROL_API_TOKEN = "super-secret-control-token";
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
        if (previousCustomSecret === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousCustomSecret;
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
