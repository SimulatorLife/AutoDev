import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { sanitizeCommandHead } from "../src/hooks/hook-log.ts";
import { extractHookToolCall } from "../src/hooks/hook-payload.ts";
import { evaluateRoleSandboxHook, runRoleSandboxHook } from "../src/hooks/role-sandbox.ts";
import { CODEX_HOST_ARGUMENT } from "../src/shared/codex-host-argument.ts";

/**
The arguments AutoDev's Codex hook projection gives every hook.
*/
const CODEX = [CODEX_HOST_ARGUMENT];

/**
The role sandbox as it runs in Codex, under AutoDev's Codex projection.
*/
function evaluateInCodex(raw: string, environment: NodeJS.ProcessEnv = {}): ReturnType<typeof evaluateRoleSandboxHook> {
    return evaluateRoleSandboxHook(raw, environment, CODEX);
}

/**
A `PreToolUse` payload as Codex sends it.

Codex sends the tool name, the tool's own input, and the role the thread
that made the call is: the role is what the policy is read under.
*/
function payload(input: {
    readonly agentType?: string | null;
    readonly model?: string;
    readonly toolName: string;
    readonly toolInput?: unknown;
}): string {
    return JSON.stringify({
        session_id: "session",
        cwd: "/Users/henrykirk/AutoDev",
        hook_event_name: "PreToolUse",
        model: input.model ?? "gpt-6-luna",
        permission_mode: "default",
        tool_name: input.toolName,
        tool_input: input.toolInput ?? {},
        tool_use_id: "call",
        transcript_path: null,
        turn_id: "turn",
        ...(input.agentType !== undefined && { agent_type: input.agentType })
    });
}

test("a read-only role may not write a file", () => {
    const outcome = evaluateInCodex(
        payload({
            agentType: "explorer",
            toolName: "apply_patch",
            toolInput: { input: "*** Begin Patch" }
        })
    );
    assert.equal(outcome.denied, true);
    assert.match(outcome.reason ?? "", /read-only sandbox/u);
});

test("a read-only role may not run a command that writes", () => {
    const outcome = evaluateInCodex(
        payload({
            agentType: "explorer",
            toolName: "exec_command",
            toolInput: { cmd: "rm -rf build" }
        })
    );
    assert.equal(outcome.denied, true);
});

test("a read-only role may read", () => {
    const outcome = evaluateInCodex(
        payload({
            agentType: "explorer",
            toolName: "exec_command",
            toolInput: { cmd: "ls -la" }
        })
    );
    assert.equal(outcome.denied, false);
    assert.equal(outcome.reason, null);
});

test("a role that declares no read-only sandbox is left to the session's own", () => {
    for (const agentType of ["worker", "orchestrator", "smart", "validator"]) {
        const outcome = evaluateInCodex(
            payload({
                agentType,
                toolName: "exec_command",
                toolInput: { cmd: "rm -rf build" }
            })
        );
        assert.equal(outcome.denied, false, `${agentType} was denied`);
    }
});

test("the root session's own turns are left to the session's sandbox", () => {
    // The root session runs in the policy's sandbox, and nothing here narrows
    // it. A payload with no role at all is the root session's.
    const outcome = evaluateInCodex(
        payload({
            toolName: "exec_command",
            toolInput: { cmd: "rm -rf build" }
        })
    );
    assert.equal(outcome.denied, false);
});

/**
The environment the Runtime gives a provider process it launched.
*/
function runtimeEnvironment(role: string): NodeJS.ProcessEnv {
    return {
        AUTODEV_SESSION_ID: "runtime-session",
        AUTODEV_AGENT_ROLE: role,
        AUTODEV_PROVIDER: "claude"
    };
}

test("explicit orchestrator roles and the enrolled Codex root may not read git history", () => {
    // A Codex session under AutoDev's projection is the orchestrator whatever
    // model it runs; elsewhere a model is an orchestrator only in a process
    // the Runtime launched as one.
    for (const [agentType, model, environment] of [
        [undefined, "gpt-6-luna", {}],
        ["orchestrator", "gpt-5.5", runtimeEnvironment("orchestrator")],
        ["orchestrator", "claude-opus", runtimeEnvironment("orchestrator")],
        [undefined, "claude-opus", runtimeEnvironment("orchestrator")]
    ] as const) {
        for (const command of [
            "git log -p -- src/a.ts",
            "git show abc123",
            "git -C /repo blame src/a.ts",
            "cd /repo && git log --oneline | head -40",
            "GIT_PAGER=cat git log",
            "bash -lc 'git reflog'"
        ]) {
            const outcome = evaluateInCodex(
                payload({
                    ...(agentType !== undefined && { agentType }),
                    model,
                    toolName: "exec_command",
                    toolInput: { cmd: command }
                }),
                environment
            );
            assert.equal(outcome.denied, true, `${model}: ${command} was allowed`);
            assert.match(outcome.reason ?? "", /does not read git history/u);
            assert.match(outcome.reason ?? "", /delegate/u);
        }
    }
});

test("the root orchestrator still integrates and delegates", () => {
    for (const [toolName, toolInput] of [
        ["exec_command", { cmd: "git status --short && git diff --stat" }],
        ["exec_command", { cmd: "git add -A && git commit -m 'fix: lint'" }],
        ["exec_command", { cmd: "pnpm test" }],
        ["exec_command", { cmd: "grep -rn 'git log' docs" }],
        ["mcp__xacpx__delegate_request", { role: "worker", prompt: "git log -p" }]
    ] as const) {
        const outcome = evaluateInCodex(payload({ toolName, toolInput }));
        assert.equal(outcome.denied, false, `${toolName} ${JSON.stringify(toolInput)} was denied`);
    }
});

test("leaf roles and unrelated standalone sessions may read git history", () => {
    const gitLog = (agentType?: string) =>
        payload({
            ...(agentType !== undefined && { agentType }),
            toolName: "exec_command",
            toolInput: { cmd: "git log -p -5 -- src/a.ts" }
        });
    for (const role of ["worker", "explorer"]) {
        assert.equal(evaluateRoleSandboxHook(gitLog(), runtimeEnvironment(role)).denied, false, `${role} was denied`);
    }
    // Outside AutoDev's Codex projection and the Runtime, a session with no
    // role, whatever its model, is not an AutoDev role.
    for (const model of ["", "gpt-5.5", "unrecognized-native-model"]) {
        const outcome = evaluateRoleSandboxHook(
            payload({
                model,
                toolName: "exec_command",
                toolInput: { cmd: "git log" }
            }),
            {},
            []
        );
        assert.equal(outcome.denied, false, `${model} was denied`);
    }
});

test("unrelated native chats sharing the projected hooks are never governed", () => {
    // A Claude Code or Copilot chat in this repository: no Runtime environment
    // and no AutoDev Codex projection. Its agent types are the host's own subagent
    // names, including ones that collide with AutoDev role names.
    for (const agentType of [undefined, "Explore", "general-purpose", "explorer", "orchestrator"]) {
        for (const command of ["rm -rf build", "git log -p -5"]) {
            const raw = JSON.stringify({
                session_id: "native-session",
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                tool_input: { command },
                ...(agentType && { agent_type: agentType })
            });
            assert.equal(evaluateRoleSandboxHook(raw, {}, []).denied, false, `${agentType ?? "root"}: ${command} was denied`);
        }
    }
});

test("a Runtime-assigned read-only role is enforced without a host-reported role", () => {
    const outcome = evaluateRoleSandboxHook(
        JSON.stringify({
            session_id: "host-session",
            tool_name: "Bash",
            tool_input: { command: "rm -rf build" }
        }),
        runtimeEnvironment("explorer")
    );
    assert.equal(outcome.denied, true);
});

test("a child thread cannot widen a Runtime-launched read-only session", () => {
    const outcome = evaluateInCodex(
        payload({
            agentType: "worker",
            model: "claude-opus",
            toolName: "exec_command",
            toolInput: { cmd: "rm -rf build" }
        }),
        runtimeEnvironment("explorer")
    );
    assert.equal(outcome.denied, true);
});

test("a Runtime-assigned role the contract does not describe fails closed", () => {
    const outcome = evaluateRoleSandboxHook(
        JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "rm -rf build" }
        }),
        runtimeEnvironment("no-such-role")
    );
    assert.equal(outcome.denied, true);
});

test("a payload that cannot be read is left alone rather than refused blindly", () => {
    for (const raw of ["", "not json", "[]", "null", '"text"']) {
        const outcome = evaluateInCodex(raw);
        assert.equal(outcome.denied, false, `"${raw}" was denied`);
    }
});

test("a role the contract does not describe fails closed as read-only", () => {
    const outcome = evaluateInCodex(
        payload({
            agentType: "no-such-role",
            toolName: "exec_command",
            toolInput: { cmd: "rm -rf build" }
        })
    );
    assert.equal(outcome.denied, true);
});

/**
Run the hook and capture what it wrote.

The hook writes its decision to stdout and its reason to stderr, so both
are captured; the status is the hook's exit code, which is what Codex reads
as a blocking refusal.
*/
function runHookCapturing(
    raw: string,
    codexHome?: string
): {
    readonly status: number;
    readonly output: string;
} {
    const ownedTemporary = codexHome ? null : mkdtempSync(path.join(tmpdir(), "autodev-hook-test-"));
    const targetHome = codexHome ?? ownedTemporary!;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousAutodevHome = process.env.AUTODEV_HOME;
    process.env.CODEX_HOME = targetHome;
    process.env.AUTODEV_HOME = targetHome;
    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    const originalError = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
    }) as typeof process.stderr.write;
    try {
        return {
            status: runRoleSandboxHook(raw, process.env, CODEX),
            output: chunks.join("")
        };
    } finally {
        process.stdout.write = originalWrite;
        process.stderr.write = originalError;
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
        if (previousAutodevHome === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previousAutodevHome;
        if (ownedTemporary) rmSync(ownedTemporary, { recursive: true, force: true });
    }
}

test("the hook denies the call with the reason Codex reads", () => {
    const { status, output } = runHookCapturing(
        payload({
            agentType: "explorer",
            toolName: "apply_patch",
            toolInput: { input: "*** Begin Patch" }
        })
    );
    assert.equal(status, 2);
    assert.match(output, /permissionDecision/u);
    assert.match(output, /"deny"/u);
    assert.match(output, /read-only sandbox/u);
});

test("the hook allows the call silently when the role may make it", () => {
    const { status, output } = runHookCapturing(
        payload({
            agentType: "explorer",
            toolName: "exec_command",
            toolInput: { cmd: "ls" }
        })
    );
    assert.equal(status, 0);
    assert.equal(output, "");
});

test("the hook denies a root orchestrator's git-history call with the reason Codex reads", () => {
    const { status, output } = runHookCapturing(
        payload({
            toolName: "exec_command",
            toolInput: { cmd: "git show HEAD~3" }
        })
    );
    assert.equal(status, 2);
    assert.match(output, /"deny"/u);
    assert.match(output, /git show/u);
});

test("PreToolUse denials append structured records to hooks.log and allowed calls stay silent", () => {
    const home = mkdtempSync(path.join(tmpdir(), "autodev-hook-denial-log-"));
    try {
        const allowed = runHookCapturing(
            payload({
                agentType: "explorer",
                toolName: "exec_command",
                toolInput: { cmd: "ls -la" }
            }),
            home
        );
        assert.equal(allowed.status, 0);
        const logPath = path.join(home, "hooks", "hooks.log");
        assert.equal(existsSync(logPath), false);

        runHookCapturing(
            payload({
                agentType: "explorer",
                toolName: "exec_command",
                toolInput: { cmd: "python3 -c 'print(1)'" }
            }),
            home
        );
        runHookCapturing(
            payload({
                agentType: "explorer",
                toolName: "apply_patch",
                toolInput: { input: "*** Begin Patch\nSECRET PATCH BODY" }
            }),
            home
        );
        runHookCapturing(
            payload({
                toolName: "exec_command",
                toolInput: { cmd: "git show HEAD~3" }
            }),
            home
        );

        const entries = readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.equal(entries.length, 3);

        assert.equal(entries[0]?.event, "PreToolUse");
        assert.equal(entries[0]?.hook, "role-sandbox");
        assert.equal(entries[0]?.decision, "deny");
        assert.equal(entries[0]?.policy, "read-only");
        assert.equal(entries[0]?.role, "explorer");
        assert.equal(entries[0]?.commandHead, "python3 -c 'print(1)'");

        assert.equal(entries[1]?.policy, "read-only");
        assert.equal(entries[1]?.tool, "apply_patch");
        assert.equal("commandHead" in (entries[1] ?? {}), false);

        assert.equal(entries[2]?.policy, "orchestrator-git-history");
        assert.equal(entries[2]?.role, "root");
        assert.equal(entries[2]?.commandHead, "git show HEAD~3");
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("sanitizeCommandHead redacts credentials and truncates long commands", () => {
    const sanitized = sanitizeCommandHead(
        "API_KEY=supersecretvalue curl -H 'Authorization: Bearer tok_123.abc' --token=mysecret123 https://example.com/sk-abcdefghijklmno " +
            "x".repeat(150)
    );
    assert.doesNotMatch(sanitized, /supersecretvalue/u);
    assert.doesNotMatch(sanitized, /tok_123\.abc/u);
    assert.doesNotMatch(sanitized, /mysecret123/u);
    assert.doesNotMatch(sanitized, /sk-abcdefghijklmno/u);
    assert.match(sanitized, /API_KEY=\[REDACTED\]/u);
    assert.match(sanitized, /Bearer \[REDACTED\]/u);
    assert.match(sanitized, /--token=\[REDACTED\]/u);
    assert.ok(sanitized.length <= 120);
});

test("call_mcp_tool provider aliases unwrap valid identities and deny invalid wrappers in managed sessions without promoting bare names", () => {
    const aliasCall = extractHookToolCall({
        toolCall: {
            name: "Call-Mcp-Tool",
            arguments: {
                ServerName: "code-graph",
                ToolName: "find_symbols",
                Arguments: { query: "parseMcpToolName" }
            }
        }
    });
    assert.equal(aliasCall?.toolName, "mcp__code-graph__find_symbols");
    assert.equal(aliasCall?.invalidMcpIdentity, undefined);

    const invalidWrapper = JSON.stringify({
        toolCall: {
            name: "call-mcp-tool",
            arguments: {
                ServerName: "bad__server",
                ToolName: "read_file",
                Arguments: { path: "README.md" }
            }
        }
    });
    const invalidExtracted = extractHookToolCall(JSON.parse(invalidWrapper));
    assert.equal(invalidExtracted?.invalidMcpIdentity, true);
    assert.notEqual(invalidExtracted?.toolName, "read_file");

    // Denied in every managed session (read-only runtime, non-read-only runtime, and enrolled Codex root).
    assert.equal(
        evaluateRoleSandboxHook(invalidWrapper, {
            AUTODEV_SESSION_ID: "runtime-1",
            AUTODEV_AGENT_ROLE: "explorer",
            AUTODEV_PROVIDER: "antigravity"
        }).denied,
        true
    );
    assert.equal(
        evaluateRoleSandboxHook(invalidWrapper, {
            AUTODEV_SESSION_ID: "runtime-2",
            AUTODEV_AGENT_ROLE: "worker",
            AUTODEV_PROVIDER: "antigravity"
        }).denied,
        true
    );
    assert.equal(evaluateInCodex(invalidWrapper).denied, true);

    // Malformed mcp__ tool names are also denied in managed sessions.
    const malformedDirect = payload({ agentType: "worker", toolName: "mcp__code-graph__bad__tool", toolInput: {} });
    assert.equal(evaluateInCodex(malformedDirect).denied, true);

    // Unmanaged native chats are left alone.
    assert.equal(evaluateRoleSandboxHook(invalidWrapper, {}).denied, false);
});

test("a pull-request workspace refuses a shell push or merge for every role, linked worktrees included", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-publication-"));
    const root = realpathSync(temporary.path);
    const checkout = path.join(root, "checkout");
    const linked = path.join(root, "linked");
    const other = path.join(root, "other");
    const git = (directory: string, ...arguments_: string[]) => execFileSync("git", ["-C", directory, ...arguments_], { stdio: "ignore" });
    for (const directory of [checkout, other]) {
        mkdirSync(directory);
        git(directory, "init", "--quiet", "--initial-branch=main");
        git(directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
    }
    git(checkout, "worktree", "add", "--detach", linked);
    const catalogPath = path.join(root, "workspaces.json");
    const entry = { baseBranch: "main", enabled: true, agentRoles: null };
    const workspaces = [
        { ...entry, id: "fixture/project", localPath: checkout, delivery: "github-pr" },
        { ...entry, id: "fixture/other", localPath: other }
    ];
    writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces }));
    const environment = { AUTODEV_WORKSPACES_FILE: catalogPath, HOME: root };
    const run = (cwd: string, command: string, agentType?: string) => {
        const body = { ...(JSON.parse(payload({ toolName: "exec_command", toolInput: { cmd: command } })) as object), cwd };
        return evaluateInCodex(JSON.stringify(agentType === undefined ? body : { ...body, agent_type: agentType }), environment);
    };

    for (const cwd of [checkout, linked]) {
        for (const role of [undefined, "worker", "validator"]) {
            const push = run(cwd, "git commit -m x && bash -c 'git -C . push origin HEAD:main'", role);
            assert.equal(push.denied, true, `${role} in ${cwd}`);
            assert.match(push.reason ?? "", /git_push/u);
        }
    }
    assert.match(run(checkout, "gh pr merge 7 --squash").reason ?? "", /merge_pull_request/u);
    for (const allowed of ["git status", "git commit -m 'push later'", "gh pr view 7", "echo git push"]) {
        assert.equal(run(checkout, allowed).denied, false, allowed);
    }
    assert.equal(run(other, "git push origin main").denied, false, "a workspace that commits to its base branch is left alone");

    writeFileSync(catalogPath, "{");
    assert.match(run(checkout, "git push").reason ?? "", /catalogue is invalid/u);
    assert.equal(run(checkout, "git status").denied, false, "only a publishing command needs the setting");
});
