import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { agentActivity, createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import { classifyAntigravityOperationCategory, nativeHookObservation, nativeHookResponse, transcriptServing } from "../src/hooks/native-session.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { RouterEventRecorder, setDefaultRouterEventRecorder } from "../src/router/events.ts";
import { didHandleObservationRoute } from "../src/router/observation-routes.ts";
import { UsageTracker } from "../src/router/usage.ts";
import { createChatgptConversationRoleStore } from "../src/shared/chatgpt-conversation-roles.ts";
import { localAdmissionPaths, mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import {
    NATIVE_SESSION_EVENTS_PATH,
    nativeSessionIdentity,
    nativeSessionObservationSchema,
    observedProjectId
} from "../src/shared/native-session-observation.ts";

const nativeWorkspace = mkdtempSync(path.join(tmpdir(), "autodev-native-workspace-"));
const nativeProjectId = observedProjectId(nativeWorkspace);
test.after(() => rmSync(nativeWorkspace, { recursive: true, force: true }));

const input = JSON.stringify({
    session_id: "session-123",
    cwd: nativeWorkspace,
    model: "fixture-model",
    agent_type: "worker",
    prompt: "must not be retained"
});

test("native lifecycle hook projects only bounded observation fields and excludes managed sessions", () => {
    const claude = nativeHookObservation(input, "start", { CLAUDECODE: "1" }, []);
    assert.deepEqual(claude, {
        client: "claude_code",
        sessionId: "session-123",
        event: "start",
        model: "fixture-model",
        // The payload names no transcript, so no provider is reported.
        provider: null,
        workspace: nativeProjectId,
        // Only that the host named an agent, never which.
        hasHostAgent: true
    });
    assert.equal(nativeSessionIdentity(claude!), "native:claude_code:session-123");
    assert.equal(nativeHookObservation(input, "start", {}, []), null);
    assert.equal(
        nativeHookObservation(
            input,
            "start",
            {
                CLAUDECODE: "1",
                AUTODEV_SESSION_ID: "managed-session",
                AUTODEV_AGENT_ROLE: "worker"
            },
            []
        ),
        null
    );
    assert.equal(
        nativeHookObservation(
            input,
            "start",
            {
                CLAUDECODE: "1",
                AUTODEV_SESSION_ID: "managed-session"
            },
            []
        ),
        null
    );
    const minimax = nativeHookObservation(input, "start", {}, ["--client=mcode"]);
    assert.equal(minimax?.client, "minimax_code");
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...claude,
            role: "orchestrator"
        }).success,
        false
    );
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...claude,
            sessionId: "../private"
        }).success,
        false
    );
});

test("Antigravity IDE generic and explicit lifecycle hooks map all documented events and modelName", () => {
    const sessionId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
    const artifactDirectoryPath = `/home/test/.gemini/antigravity-ide/brain/${sessionId}`;
    const makePayload = (fields: Record<string, unknown>) =>
        JSON.stringify({
            conversationId: sessionId,
            cwd: nativeWorkspace,
            artifactDirectoryPath,
            modelName: "gemini-2.5-pro",
            ...fields
        });

    const start = nativeHookObservation(makePayload({ hookEventName: "SessionStart" }), undefined, {}, []);
    assert.deepEqual(start, {
        client: "antigravity_ide",
        sessionId,
        event: "start",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: nativeProjectId
    });
    assert.equal(nativeSessionObservationSchema.safeParse(start).success, true);
    assert.equal(nativeSessionIdentity(start!), `native:antigravity_ide:${sessionId}`);
    assert.deepEqual(nativeHookObservation(makePayload({ hookEventName: "SessionStart" }), "start", {}, []), start);

    const preInvocation = nativeHookObservation(makePayload({ hookEventName: "PreInvocation" }), undefined, {}, []);
    assert.deepEqual(preInvocation, {
        client: "antigravity_ide",
        sessionId,
        event: "prompt",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: nativeProjectId,
        turnBoundary: "invocation_start"
    });

    const preTool = nativeHookObservation(
        makePayload({
            hookEventName: "PreToolUse",
            stepIdx: 4,
            toolCall: { name: "run_command", id: "call-1", arguments: { CommandLine: "echo secret" } }
        }),
        undefined,
        {},
        []
    );
    assert.deepEqual(preTool, {
        client: "antigravity_ide",
        sessionId,
        event: "tool_start",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: nativeProjectId,
        operationCategory: "shell"
    });

    const postTool = nativeHookObservation(
        makePayload({
            hookEventName: "PostToolUse",
            stepIdx: 4,
            toolCall: { name: "call_mcp_tool", id: "call-2", arguments: { ServerName: "filesystem", ToolName: "read_text_file" }, result: "secret" }
        }),
        undefined,
        {},
        []
    );
    assert.deepEqual(postTool, {
        client: "antigravity_ide",
        sessionId,
        event: "tool_stop",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: nativeProjectId,
        operationCategory: "mcp"
    });

    const postInvocation = nativeHookObservation(makePayload({ hookEventName: "PostInvocation" }), undefined, {}, []);
    assert.deepEqual(postInvocation, {
        client: "antigravity_ide",
        sessionId,
        event: "stop",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: nativeProjectId,
        turnBoundary: "invocation_end"
    });

    // Stop ends one turn; the session goes on until its next message.
    const turnEnd = nativeHookObservation(makePayload({ hookEventName: "Stop" }), undefined, {}, []);
    assert.deepEqual(turnEnd, {
        client: "antigravity_ide",
        sessionId,
        event: "stop",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: nativeProjectId
    });
    assert.deepEqual(nativeHookObservation(makePayload({ hookEventName: "Stop" }), "stop", {}, []), turnEnd);
    // Mismatched explicit event arguments are rejected rather than remapped.
    assert.equal(nativeHookObservation(makePayload({ hookEventName: "Stop" }), "end", {}, []), null);
    assert.equal(nativeHookObservation(makePayload({ hookEventName: "PreInvocation" }), "start", {}, []), null);
    // Invalid modelName labels are cleared to null.
    assert.equal(
        nativeHookObservation(makePayload({ hookEventName: "SessionStart", modelName: "bad model name with spaces" }), undefined, {}, [])?.model,
        null
    );
});

test("Antigravity IDE hooks classify bounded operation categories, redact sensitive fields, and never read transcripts", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-antigravity-no-transcript-"));
    const transcript = path.join(directory.path, "session.jsonl");
    writeFileSync(
        transcript,
        [
            JSON.stringify({ type: "api-request-route", provider: "google" }),
            JSON.stringify({ type: "assistant", message: { model: "transcript-model-must-not-be-read" } })
        ].join("\n")
    );

    assert.equal(classifyAntigravityOperationCategory("view_file"), "file_read");
    assert.equal(classifyAntigravityOperationCategory("replace_file_content"), "file_write");
    assert.equal(classifyAntigravityOperationCategory("run_command"), "shell");
    assert.equal(classifyAntigravityOperationCategory("grep_search"), "search");
    assert.equal(classifyAntigravityOperationCategory("search_web"), "web");
    assert.equal(classifyAntigravityOperationCategory("call_mcp_tool"), "mcp");
    assert.equal(classifyAntigravityOperationCategory("mcp__filesystem__read_text_file"), "mcp");
    assert.equal(classifyAntigravityOperationCategory("invoke_subagent"), "agent");
    assert.equal(classifyAntigravityOperationCategory("task_boundary"), "planning");
    assert.equal(classifyAntigravityOperationCategory("custom_unlisted_tool"), "other");
    assert.equal(classifyAntigravityOperationCategory(""), null);
    assert.equal(classifyAntigravityOperationCategory(null), null);

    const sessionId = "9a699f76-2237-4d71-9b0c-54d3b617efa5";
    const sensitivePayload = JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: sessionId,
        artifactDirectoryPath: `/home/test/.gemini/antigravity-ide/brain/${sessionId}`,
        transcriptPath: transcript,
        transcript_path: transcript,
        workspacePaths: ["/Users/private/secret-workspace"],
        lastUserInput: "super secret user prompt",
        stepIdx: 12,
        toolCall: {
            name: "custom_secret_tool_name",
            id: "tool-call-id-secret-99",
            arguments: { token: "top-secret-arg" },
            result: "top-secret-result"
        }
    });
    const observation = nativeHookObservation(sensitivePayload, undefined, {}, []);
    assert.deepEqual(observation, {
        client: "antigravity_ide",
        sessionId,
        event: "tool_stop",
        model: null,
        provider: null,
        workspace: null,
        operationCategory: "other"
    });
    const serialized = JSON.stringify(observation);
    for (const forbidden of [
        "custom_secret_tool_name",
        "tool-call-id-secret-99",
        "top-secret-arg",
        "top-secret-result",
        "super secret user prompt",
        "secret-workspace",
        "transcript-model-must-not-be-read",
        "transcriptPath",
        "workspacePaths",
        "lastUserInput",
        "stepIdx"
    ]) {
        assert.equal(serialized.includes(forbidden), false, `serialized observation must not retain ${forbidden}`);
    }
});

test("the directory Antigravity keeps a session in names its app, CLI or IDE", () => {
    const sessionId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
    for (const [directory, client] of [
        ["antigravity", "antigravity_app"],
        ["antigravity-cli", "antigravity_cli"],
        ["antigravity-ide", "antigravity_ide"]
    ] as const) {
        for (const separator of ["/", "\\"]) {
            const artifactDirectoryPath = ["", "home", "test", ".gemini", directory, "brain", sessionId].join(separator);
            const payload = JSON.stringify({ hookEventName: "PreInvocation", conversationId: sessionId, artifactDirectoryPath });
            const observation = nativeHookObservation(payload, undefined, {}, []);
            assert.equal(observation?.client, client);
            assert.equal(nativeSessionIdentity(observation), `native:${client}:${sessionId}`);
        }
    }
});

test("an Antigravity hook is answered with JSON, and no other host's is", () => {
    const artifactDirectoryPath = "/home/test/.gemini/antigravity-cli/brain/session";
    assert.equal(nativeHookResponse(JSON.stringify({ hookEventName: "Stop", artifactDirectoryPath })), "{}");
    assert.equal(nativeHookResponse(JSON.stringify({ hook_event_name: "Stop", session_id: "session" })), "");
    assert.equal(nativeHookResponse("not json"), "");
});

test("Antigravity IDE hooks reject missing/invalid identity, wrong artifact path, missing tool name, and managed sessions", () => {
    const sessionId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
    const validArtifact = `/home/test/.gemini/antigravity-ide/brain/${sessionId}`;

    for (const payload of [
        { hookEventName: "SessionStart", artifactDirectoryPath: validArtifact },
        { hookEventName: "SessionStart", conversationId: " ".repeat(3), artifactDirectoryPath: validArtifact },
        { hookEventName: "SessionStart", conversationId: "../private", artifactDirectoryPath: validArtifact },
        { hookEventName: "SessionStart", conversationId: sessionId },
        {
            hookEventName: "SessionStart",
            conversationId: sessionId,
            artifactDirectoryPath: `/home/test/.gemini/autodev-acp-${"a".repeat(64)}/brain/${sessionId}`
        },
        { hookEventName: "SessionStart", conversationId: sessionId, artifactDirectoryPath: `/home/test/antigravity-cli/brain/${sessionId}` },
        { hookEventName: "UnknownEvent", conversationId: sessionId, artifactDirectoryPath: validArtifact },
        { hookEventName: "PreToolUse", conversationId: sessionId, artifactDirectoryPath: validArtifact },
        {
            hookEventName: "PostToolUse",
            conversationId: sessionId,
            artifactDirectoryPath: validArtifact,
            toolCall: { name: " ".repeat(3), id: "call-1" }
        }
    ]) {
        assert.equal(nativeHookObservation(JSON.stringify(payload), undefined, {}, []), null);
    }

    const validStart = JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: sessionId,
        artifactDirectoryPath: validArtifact,
        cwd: nativeWorkspace
    });
    assert.equal(nativeHookObservation(validStart, undefined, { AUTODEV_SESSION_ID: "managed-session" }, []), null);
    assert.equal(nativeHookObservation(validStart, undefined, { AUTODEV_AGENT_ROLE: "worker" }, []), null);
    // Relative cwd is never accepted as an authorized workspace key.
    assert.equal(
        nativeHookObservation(
            JSON.stringify({ hookEventName: "SessionStart", conversationId: sessionId, artifactDirectoryPath: validArtifact, cwd: "relative/dir" }),
            undefined,
            {},
            []
        )?.workspace,
        null
    );
});

test("nativeSessionObservationSchema restricts turnBoundary and operationCategory to valid Antigravity IDE event combinations", () => {
    const baseAntigravity = {
        client: "antigravity_ide" as const,
        sessionId: "8f699f76-2237-4d71-9b0c-54d3b617efa5",
        model: "gemini-2.5-pro",
        provider: null,
        workspace: "AutoDev"
    };

    for (const valid of [
        { ...baseAntigravity, event: "start" as const },
        { ...baseAntigravity, event: "prompt" as const, turnBoundary: "invocation_start" as const },
        { ...baseAntigravity, event: "stop" as const, turnBoundary: "invocation_end" as const },
        { ...baseAntigravity, event: "stop" as const },
        { ...baseAntigravity, client: "antigravity_app" as const, event: "prompt" as const, turnBoundary: "invocation_start" as const },
        { ...baseAntigravity, client: "antigravity_cli" as const, event: "tool_stop" as const, operationCategory: "shell" as const },
        { ...baseAntigravity, event: "tool_start" as const, operationCategory: "shell" as const },
        { ...baseAntigravity, event: "tool_stop" as const, operationCategory: "file_read" as const },
        { ...baseAntigravity, event: "end" as const }
    ]) {
        assert.equal(nativeSessionObservationSchema.safeParse(valid).success, true);
    }

    for (const invalid of [
        { ...baseAntigravity, event: "start", turnBoundary: "invocation_start" },
        { ...baseAntigravity, event: "end", turnBoundary: "invocation_end" },
        { ...baseAntigravity, event: "prompt", turnBoundary: "invocation_end" },
        { ...baseAntigravity, event: "stop", turnBoundary: "invocation_start" },
        { ...baseAntigravity, event: "prompt", operationCategory: "shell" },
        { ...baseAntigravity, event: "tool_start" },
        { ...baseAntigravity, event: "tool_stop" },
        { ...baseAntigravity, event: "tool_start", operationCategory: "shell", turnBoundary: "invocation_start" },
        { ...baseAntigravity, event: "tool_start", operationCategory: "raw_tool_name" },
        { ...baseAntigravity, event: "start", workspaceBinding: { role: "orchestrator", session: "binding-1" } },
        {
            client: "claude_code",
            sessionId: "session-1",
            event: "prompt",
            model: null,
            provider: null,
            workspace: null,
            turnBoundary: "invocation_start"
        },
        {
            client: "copilot_cli",
            sessionId: "session-2",
            event: "stop",
            model: null,
            provider: null,
            workspace: null,
            turnBoundary: "invocation_end"
        },
        {
            client: "claude_code",
            sessionId: "session-3",
            event: "tool_start",
            model: null,
            provider: null,
            workspace: null,
            operationCategory: "shell"
        },
        {
            client: "chatgpt",
            sessionId: "a".repeat(24),
            event: "tool_start",
            model: null,
            provider: null,
            workspace: null,
            operationCategory: "shell"
        },
        {
            client: "chatgpt",
            sessionId: "a".repeat(24),
            event: "tool_stop",
            model: null,
            provider: null,
            workspace: null,
            turnBoundary: "invocation_end"
        }
    ]) {
        assert.equal(nativeSessionObservationSchema.safeParse(invalid).success, false);
    }
});

test("a hook reads the host's own transcript for the served model and provider", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-transcript-"));
    const transcript = path.join(directory.path, "session.jsonl");
    writeFileSync(
        transcript,
        [
            JSON.stringify({ type: "assistant", message: { model: "older-model" } }),
            JSON.stringify({
                type: "api-request-route",
                provider: "anthropic",
                credential: "login"
            }),
            JSON.stringify({ type: "user", message: { content: "hi" } }),
            JSON.stringify({
                type: "assistant",
                message: { model: "claude-opus-5-5" }
            }),
            "{ truncated"
        ].join("\n")
    );
    assert.deepEqual(transcriptServing(transcript), {
        model: "claude-opus-5-5",
        provider: "claude"
    });
    // The prompt payload names no model, so the transcript supplies it.
    const observation = nativeHookObservation(
        JSON.stringify({
            session_id: "session-456",
            cwd: "/tmp/project",
            transcript_path: transcript
        }),
        "prompt",
        { CLAUDECODE: "1" },
        []
    );
    assert.equal(observation?.model, "claude-opus-5-5");
    assert.equal(observation?.provider, "claude");
    // A relative path or a missing file is not read and reports nothing.
    assert.deepEqual(transcriptServing("session.jsonl"), {
        model: null,
        provider: null
    });
    assert.deepEqual(transcriptServing(path.join(directory.path, "missing.jsonl")), { model: null, provider: null });
});

test("compacting a conversation does not restart its session", () => {
    const start = (source: string) =>
        nativeHookObservation(
            JSON.stringify({ session_id: "session-789", hook_event_name: "SessionStart", source }),
            "start",
            { CLAUDECODE: "1" },
            []
        );
    for (const source of ["startup", "resume", "clear"]) assert.equal(start(source)?.event, "start", source);
    assert.equal(start("compact"), null);
});

test("only a request under the user's own Claude login occupies the claude provider", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-route-"));
    const transcript = path.join(directory.path, "session.jsonl");
    const providerOf = (...routes: readonly object[]): string | null => {
        writeFileSync(transcript, routes.map((route) => JSON.stringify({ type: "api-request-route", ...route })).join("\n"));
        return transcriptServing(transcript).provider;
    };
    const login = { provider: "anthropic", credential: "login" };
    assert.equal(providerOf(login), "claude");
    assert.equal(providerOf({ provider: "anthropic", credential: "api-key" }), "anthropic");
    assert.equal(providerOf({ provider: "anthropic" }), "anthropic");
    assert.equal(providerOf({ provider: "bedrock", credential: "login" }), "bedrock");
    // A route the host did not record says nothing, so the last known one stands.
    assert.equal(providerOf({ provider: "unrecorded", credential: "unrecorded" }), null);
    assert.equal(providerOf(login, { provider: "unrecorded", credential: "unrecorded" }), "claude");
});

test("native transcript observation refuses redirected file leaves and nonregular files", { skip: process.platform === "win32" }, () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-transcript-"));
    const transcript = path.join(directory.path, "other-session.jsonl");
    const link = path.join(directory.path, "redirected.jsonl");
    const folder = path.join(directory.path, "folder.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { model: "other-session-model" } }));
    symlinkSync(transcript, link);
    mkdirSync(folder);
    const unavailable = { model: null, provider: null };
    assert.equal(transcriptServing(transcript).model, "other-session-model");
    assert.deepEqual(transcriptServing(link), unavailable);
    assert.deepEqual(transcriptServing(folder), unavailable);
});

test("a FIFO-shaped transcript path cannot block native lifecycle observation", { skip: process.platform === "win32" }, () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-transcript-"));
    const fifo = path.join(directory.path, "session.jsonl");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const entrypoint = new URL("../src/hooks/native-session.ts", import.meta.url).href;
    const script =
        "import { transcriptServing } from " + JSON.stringify(entrypoint) + "; console.log(JSON.stringify(transcriptServing(process.argv[1])));";
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, fifo], { timeout: 10_000, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { model: null, provider: null });
});

test("a host's declared client marker names the client it projects for", () => {
    assert.equal(nativeHookObservation(input, "start", {}, ["--client=mcode"])?.client, "minimax_code");
    // A declaration outranks the launch environment: it names the host the
    // projection was written for.
    assert.equal(nativeHookObservation(input, "start", { CLAUDECODE: "1" }, ["--client=mcode"])?.client, "minimax_code");
    // An unrecognised marker names no client rather than guessing one.
    assert.equal(nativeHookObservation(input, "start", {}, ["--client=unknown"])?.client ?? null, null);
});

test("Copilot CLI lifecycle payloads produce content-free native session observations", () => {
    const observation = nativeHookObservation(
        JSON.stringify({
            sessionId: "copilot-session-123",
            cwd: nativeWorkspace,
            prompt: "private prompt text"
        }),
        "prompt",
        {},
        ["--client=copilot_cli"]
    );
    assert.deepEqual(observation, {
        client: "copilot_cli",
        sessionId: "copilot-session-123",
        event: "prompt",
        model: null,
        provider: null,
        workspace: nativeProjectId
    });
    assert.equal(JSON.stringify(observation).includes("private prompt text"), false);
    assert.equal(nativeSessionIdentity(observation!), "native:copilot_cli:copilot-session-123");
});

test("Copilot CLI lifecycle observations appear in the shared live-session view", () => {
    const tracker = createAgentActivityTracker();
    const usage = new UsageTracker({ activityTracker: tracker });
    const sessionId = "copilot-session-456";
    const observe = (event: "start" | "prompt" | "stop" | "end") => {
        const eventPayload = {
            start: { source: "new", initialPrompt: "not retained" },
            prompt: { prompt: "not retained" },
            stop: {
                transcriptPath: "/workspace/copilot-project/transcript.jsonl",
                stopReason: "end_turn"
            },
            end: { reason: "complete" }
        }[event];
        const observation = nativeHookObservation(
            JSON.stringify({
                sessionId,
                cwd: nativeWorkspace,
                ...eventPayload
            }),
            event,
            {},
            ["--client=copilot_cli"]
        );
        assert.ok(observation);
        tracker.observeNativeSession(observation);
        return nativeSessionIdentity(observation);
    };

    const identity = observe("prompt");
    const row = usage.listLiveSessions()?.identitiesObserved.find((item) => item.sessionId === identity);
    assert.equal(row?.clientSurface, "copilot_cli");
    assert.equal(row?.state, "active");
    assert.equal(tracker.getRecord(identity!)?.workspace, nativeProjectId);
    assert.equal(tracker.getRecord(identity!)?.model, null);
    observe("stop");
    assert.equal(tracker.getState(identity!), "user_wait");
    observe("end");
    assert.equal(tracker.getState(identity!), "finished");
});

test("standalone sessions share the live projection without becoming managed requests", () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const claude = nativeHookObservation(input, "start", { CLAUDECODE: "1" }, [])!;
    const minimax = nativeHookObservation(input, "start", {}, ["--client=mcode"])!;
    tracker.observeNativeSession(claude);
    tracker.observeNativeSession(minimax);
    assert.deepEqual(
        usage.listLiveSessions(now)?.identitiesObserved.map((row) => [row.clientSurface, row.state, row.provider, row.role]),
        [
            ["claude_code", "user_wait", null, null],
            ["minimax_code", "user_wait", null, null]
        ]
    );
    now += 1;
    tracker.observeNativeSession({ ...claude, event: "prompt", model: null });
    const id = nativeSessionIdentity(claude)!;
    assert.equal(tracker.getRecord(id)?.model, "fixture-model");
    assert.equal(tracker.getState(id), "active");
    tracker.observeNativeSession({ ...claude, event: "stop" });
    assert.equal(tracker.getState(id), "user_wait");
    tracker.observeNativeSession({ ...claude, event: "end" });
    assert.equal(tracker.getState(id), "finished");
    tracker.observeNativeSession({ ...claude, event: "stop" });
    assert.equal(tracker.getState(id), "finished");
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 1);
    now += 100;
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 0);
    tracker.observeNativeSession({ ...claude, event: "start" });
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 1);
});

test("a session the user opened is the orchestrator's, and a host's named agent never is", () => {
    const observe = (fields: Record<string, unknown>) =>
        nativeHookObservation(JSON.stringify({ session_id: "own", cwd: nativeWorkspace, ...fields }), "prompt", { CLAUDECODE: "1" }, [])!;
    const tracker = createAgentActivityTracker();
    const role = (fields: Record<string, unknown>) => tracker.observeNativeSession(observe(fields))?.role;
    assert.equal(role({ session_id: "agent", agent_type: "orchestrator" }), null, "a name the host reports assigns nothing");
    assert.equal(role({}), "orchestrator");
    assert.equal(role({ agent_type: "Explore", agent_id: "1" }), "orchestrator", "its subagent's event leaves the session's role alone");
    const chatgpt = { client: "chatgpt", sessionId: "a".repeat(24), event: "tool_start", model: null, provider: null, workspace: null };
    assert.equal(nativeSessionObservationSchema.safeParse(chatgpt).success, true);
    assert.equal(nativeSessionObservationSchema.safeParse({ ...chatgpt, hasHostAgent: true }).success, false);
});

test("external ChatGPT tool activity is correlated across overlapping calls, isolated and TTL-bound", async () => {
    let now = 100;
    const tracker = createAgentActivityTracker({ now: () => now, ttlMs: 50 });
    const usage = new UsageTracker({ activityTracker: tracker });
    const events: string[] = [];
    const observer = createChatgptSessionObserver(async (observation) => {
        events.push(observation.event);
        tracker.observeNativeSession(nativeSessionObservationSchema.parse(observation));
    });
    const key = "a".repeat(24);
    const first = observer.begin(key)!;
    const second = observer.begin(key)!;
    const other = observer.begin("b".repeat(24))!;
    assert.equal(observer.begin("raw-private-identifier"), undefined);
    await setImmediate();
    assert.equal(first.sessionId, "native:chatgpt:" + key);
    assert.equal(second.sessionId, first.sessionId);
    assert.notEqual(other.sessionId, first.sessionId);
    const row = usage.listLiveSessions(now)?.identitiesObserved.find((candidate) => candidate.sessionId === first.sessionId);
    assert.equal(row?.provider, "opencli-chatgpt");
    assert.equal(row?.clientSurface, "chatgpt");
    assert.equal(row?.state, "active");
    assert.equal(row?.model, null);
    first.finish();
    first.finish();
    await setImmediate();
    assert.equal(tracker.getState(first.sessionId), "active");
    second.finish();
    await setImmediate();
    assert.equal(tracker.getState(first.sessionId), "user_wait");
    assert.equal(tracker.getState(other.sessionId), "active");
    other.finish();
    await setImmediate();
    assert.deepEqual(events, ["tool_start", "tool_start", "tool_stop", "tool_stop"]);
    now += 100;
    assert.equal(usage.listLiveSessions(now)?.identifiedSessionCount, 0);
    const resumed = observer.begin(key)!;
    await setImmediate();
    assert.equal(tracker.getState(resumed.sessionId), "active");
    resumed.finish();
    await setImmediate();
});

test("ChatGPT workspace observations preserve ordering, enrich overlapping calls, and follow explicit switches", async () => {
    const tracker = createAgentActivityTracker();
    const events: Array<[string, string | null]> = [];
    const observer = createChatgptSessionObserver(async (observation) => {
        const validated = nativeSessionObservationSchema.parse(observation);
        events.push([validated.event, validated.workspace]);
        tracker.observeNativeSession(validated);
    });
    const key = "c".repeat(24);
    const control = observer.begin(key)!;
    const admitted = observer.begin(key, "AutoDev")!;
    await setImmediate();
    assert.equal(tracker.getRecord(admitted.sessionId)?.workspace, "AutoDev");
    admitted.finish();
    control.finish();
    await setImmediate();
    const racing = observer.begin(key, "RacingGame")!;
    await setImmediate();
    assert.equal(racing.sessionId, admitted.sessionId);
    assert.equal(tracker.getRecord(racing.sessionId)?.workspace, "RacingGame");
    racing.finish();
    await setImmediate();
    const invalid = observer.begin("d".repeat(24), "/private/project")!;
    invalid.finish();
    await setImmediate();
    assert.deepEqual(events, [
        ["tool_start", null],
        ["tool_start", "AutoDev"],
        ["tool_stop", "AutoDev"],
        ["tool_start", "RacingGame"],
        ["tool_stop", "RacingGame"],
        ["tool_start", null],
        ["tool_stop", null]
    ]);
});

test("a verified binding snapshot clears unknown project and prevents bare overlapping heartbeats restoring it", async () => {
    const tracker = createAgentActivityTracker();
    const key = "e".repeat(24);
    const { promise: firstPosted, resolve: releaseFirst } = Promise.withResolvers<void>();
    const observer = createChatgptSessionObserver(async (observation) => {
        if (observation.workspace === "original" && observation.event === "tool_start") await firstPosted;
        tracker.observeNativeSession(nativeSessionObservationSchema.parse(observation));
    });
    const original = observer.begin(key, "original", { role: "orchestrator", session: "binding-original" })!;
    const changed = observer.begin(key, null, { role: "orchestrator", session: "binding-unknown" })!;
    const heartbeat = observer.begin(key, "original")!;
    original.finish();
    changed.finish();
    heartbeat.finish();
    releaseFirst();
    await setImmediate();
    assert.equal(tracker.getRecord(original.sessionId)?.workspace, null);
    const later = observer.begin(key)!;
    await setImmediate();
    assert.equal(tracker.getRecord(later.sessionId)?.workspace, null);
    later.finish();
    await setImmediate();
    const assigned = observer.begin(key, "next", { role: "orchestrator", session: "binding-next" })!;
    await setImmediate();
    assert.equal(tracker.getRecord(assigned.sessionId)?.workspace, "next");
    assigned.finish();
    await setImmediate();
});

test("ChatGPT observations accept bounded workspace labels but not native lifecycle, model or raw paths", () => {
    const observation = {
        client: "chatgpt",
        sessionId: "a".repeat(24),
        event: "tool_start",
        model: null,
        provider: null,
        workspace: null
    };
    assert.equal(nativeSessionObservationSchema.safeParse(observation).success, true);
    assert.equal(
        nativeSessionObservationSchema.safeParse({
            ...observation,
            workspace: "project"
        }).success,
        true
    );
    for (const override of [
        { event: "prompt" },
        { event: "end" },
        { model: "gpt-6" },
        { provider: "openai" },
        { workspace: "/private/project" },
        { workspace: "x".repeat(129) },
        { sessionId: "raw" },
        { client: "claude_code" }
    ]) {
        assert.equal(nativeSessionObservationSchema.safeParse({ ...observation, ...override }).success, false);
    }
});

test("authenticated native observations persist the same observed provider as the live session", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-provider-"));
    const key = "a".repeat(64);
    const files = localAdmissionPaths(root.path);
    mkdirSync(mcpGatewayDirectory(root.path), { mode: 0o700 });
    writeFileSync(files.keyFile, key, { mode: 0o600 });
    writeFileSync(files.secretFile, "b".repeat(64), { mode: 0o600 });
    const log = path.join(root.path, "router.log");
    setDefaultRouterEventRecorder(new RouterEventRecorder({ logger: (event) => appendFileSync(log, `${JSON.stringify(event)}\n`) }));
    const server = createServer((request, response) => {
        void didHandleObservationRoute(NATIVE_SESSION_EVENTS_PATH, request, response, {
            codexHome: root.path,
            async readRequestBody(request_) {
                const chunks: Buffer[] = [];
                for await (const chunk of request_) chunks.push(Buffer.from(chunk));
                return Buffer.concat(chunks).toString("utf8");
            },
            recordLiveFeedEvent() {}
        });
    });
    try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const url = `http://127.0.0.1:${address.port}${NATIVE_SESSION_EVENTS_PATH}`;
        const observe = async (sessionId: string, provider: string | null, event: "prompt" | "stop", authorization = key) => {
            const response = await fetch(url, {
                method: "POST",
                headers: { authorization: `Bearer ${authorization}`, "content-type": "application/json" },
                body: JSON.stringify({ client: "claude_code", sessionId, event, model: "fixture-model", provider, workspace: "fixture" })
            });
            return response.status;
        };
        assert.equal(await observe("provider-observed", "anthropic", "prompt"), 200);
        assert.equal(await observe("provider-observed", null, "stop"), 200);
        assert.equal(await observe("provider-unknown", null, "prompt"), 200);
        assert.equal(await observe("provider-forged", "fixture-provider", "prompt", "0".repeat(64)), 401);
        // A conversation the user opened, and one bound to a delegated role.
        const roles = createChatgptConversationRoleStore(root.path);
        const [own, bound] = ["a".repeat(24), "b".repeat(24)];
        assert.ok(roles.confirm(roles.issueChallenge("worker").challenge, bound));
        const observeChatgpt = async (sessionId: string) => {
            const body = JSON.stringify({ client: "chatgpt", sessionId, event: "tool_start", model: null, provider: null, workspace: null });
            const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
            assert.equal((await fetch(url, { method: "POST", headers, body })).status, 200);
        };
        await observeChatgpt(own);
        await observeChatgpt(bound);
        const live = agentActivity.listLiveSessions().identitiesObserved;
        assert.equal(live.find((row) => row.sessionId === `native:chatgpt:${own}`)?.role, "orchestrator");
        assert.equal(live.find((row) => row.sessionId === `native:chatgpt:${bound}`)?.role, "worker");
        assert.equal(live.find((row) => row.sessionId === "native:claude_code:provider-observed")?.provider, "anthropic");
        assert.equal(live.find((row) => row.sessionId === "native:claude_code:provider-unknown")?.provider, null);
        const events = readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { phase: string; thread: string; provider?: string | null; role?: string });
        assert.ok(events.every((row) => row.phase === "native_session"));
        assert.deepEqual(
            events.map((row) => [row.thread, row.provider, row.role]),
            [
                ["native:claude_code:provider-observed", "anthropic", "orchestrator"],
                ["native:claude_code:provider-observed", null, "orchestrator"],
                ["native:claude_code:provider-unknown", null, "orchestrator"],
                [`native:chatgpt:${own}`, "opencli-chatgpt", "orchestrator"],
                [`native:chatgpt:${bound}`, "opencli-chatgpt", "worker"]
            ]
        );
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        agentActivity.reset();
        setDefaultRouterEventRecorder(null);
    }
});

test("authenticated Antigravity IDE observations persist only enum metadata and drive live states", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-native-antigravity-route-"));
    const key = "c".repeat(64);
    const files = localAdmissionPaths(root.path);
    mkdirSync(mcpGatewayDirectory(root.path), { mode: 0o700 });
    writeFileSync(files.keyFile, key, { mode: 0o600 });
    writeFileSync(files.secretFile, "d".repeat(64), { mode: 0o600 });
    const log = path.join(root.path, "router.log");
    setDefaultRouterEventRecorder(new RouterEventRecorder({ logger: (event) => appendFileSync(log, `${JSON.stringify(event)}\n`) }));
    const server = createServer((request, response) => {
        void didHandleObservationRoute(NATIVE_SESSION_EVENTS_PATH, request, response, {
            codexHome: root.path,
            async readRequestBody(request_) {
                const chunks: Buffer[] = [];
                for await (const chunk of request_) chunks.push(Buffer.from(chunk));
                return Buffer.concat(chunks).toString("utf8");
            },
            recordLiveFeedEvent() {}
        });
    });
    try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const url = `http://127.0.0.1:${address.port}${NATIVE_SESSION_EVENTS_PATH}`;
        const sessionId = "7b699f76-2237-4d71-9b0c-54d3b617efa5";
        const identity = `native:antigravity_ide:${sessionId}`;
        const post = async (body: Record<string, unknown>) => {
            const response = await fetch(url, {
                method: "POST",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: JSON.stringify(body)
            });
            return response.status;
        };

        assert.equal(
            await post({ client: "antigravity_ide", sessionId, event: "start", model: "gemini-2.5-pro", provider: null, workspace: "AutoDev" }),
            200
        );
        assert.equal(agentActivity.getState(identity), "user_wait");

        assert.equal(
            await post({
                client: "antigravity_ide",
                sessionId,
                event: "prompt",
                model: "gemini-2.5-pro",
                provider: null,
                workspace: "AutoDev",
                turnBoundary: "invocation_start"
            }),
            200
        );
        assert.equal(agentActivity.getState(identity), "active");

        assert.equal(
            await post({
                client: "antigravity_ide",
                sessionId,
                event: "tool_start",
                model: "gemini-2.5-pro",
                provider: null,
                workspace: "AutoDev",
                operationCategory: "file_read"
            }),
            200
        );
        assert.equal(agentActivity.getState(identity), "active");

        assert.equal(
            await post({
                client: "antigravity_ide",
                sessionId,
                event: "tool_stop",
                model: "gemini-2.5-pro",
                provider: null,
                workspace: "AutoDev",
                operationCategory: "file_read"
            }),
            200
        );
        assert.equal(agentActivity.getState(identity), "active");

        assert.equal(
            await post({
                client: "antigravity_ide",
                sessionId,
                event: "stop",
                model: "gemini-2.5-pro",
                provider: null,
                workspace: "AutoDev",
                turnBoundary: "invocation_end"
            }),
            200
        );
        assert.equal(agentActivity.getState(identity), "active", "a finished model call is not a finished turn");

        assert.equal(
            await post({ client: "antigravity_ide", sessionId, event: "stop", model: "gemini-2.5-pro", provider: null, workspace: "AutoDev" }),
            200
        );
        assert.equal(agentActivity.getState(identity), "user_wait");

        assert.equal(
            await post({ client: "antigravity_ide", sessionId, event: "end", model: "gemini-2.5-pro", provider: null, workspace: "AutoDev" }),
            200
        );
        assert.equal(agentActivity.getState(identity), "finished");

        // Invalid enum/event combination is rejected at ingress.
        assert.equal(
            await post({
                client: "claude_code",
                sessionId: "claude-invalid",
                event: "prompt",
                model: null,
                provider: null,
                workspace: null,
                turnBoundary: "invocation_start"
            }),
            400
        );

        const logged = readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map(
                (line) =>
                    JSON.parse(line) as {
                        phase: string;
                        thread: string;
                        outcome: string;
                        turnBoundary?: string;
                        operationCategory?: string;
                    }
            );
        assert.deepEqual(
            logged.map((row) => [row.outcome, row.turnBoundary ?? null, row.operationCategory ?? null]),
            [
                ["start", null, null],
                ["prompt", "invocation_start", null],
                ["tool_start", null, "file_read"],
                ["tool_stop", null, "file_read"],
                ["stop", "invocation_end", null],
                ["stop", null, null],
                ["end", null, null]
            ]
        );
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        agentActivity.reset();
        setDefaultRouterEventRecorder(null);
    }
});
