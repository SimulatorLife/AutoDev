import assert from "node:assert/strict";
import { type ChildProcess, type spawn, spawn as spawnChild } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import {
    cocoIndexDaemonSocketPath,
    cocoIndexHostDaemonEnvironment,
    cocoIndexRuntimeDirectory,
    createCocoIndexDaemonSupervisor,
    isCocoIndexDaemonProcess,
    readCocoIndexDaemonPid
} from "../src/mcp/cocoindex-daemon.ts";
import { resolveCocoIndexBinary } from "../src/shared/executables.ts";
import { MCP_SERVER_COCOINDEX } from "../src/shared/tool-names.ts";

/**
The live AutoDev installation's environment: the test isolation module points
`AUTODEV_HOME` away from it, and these host checks run the CocoIndex Code it
installed.
*/
const liveInstallationEnvironment = { ...process.env, AUTODEV_HOME: path.join(homedir(), ".autodev") };

const repository = realpathSync(path.resolve(import.meta.dirname, "../.."));

/**
A stand-in for a Node child process. A real ChildProcess reports its lifecycle
through emitter events, so the fixture models the same notifications with the
standard EventTarget and adapts the emitter calls the supervisor makes.
*/
class FakeChildProcess extends EventTarget {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null = null;
    readonly pid = 999_999;

    constructor(exitCode: number | null = null) {
        super();
        this.exitCode = exitCode;
    }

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
        this.exitCode = 0;
        this.emit("exit", 0, null);
        return true;
    }
}

function fakeChild(exitCode: number | null = null): ChildProcess {
    return new FakeChildProcess(exitCode) as unknown as ChildProcess;
}

test("cocoIndexRuntimeDirectory and cocoIndexDaemonSocketPath match upstream path rules", () => {
    assert.equal(cocoIndexRuntimeDirectory({ HOME: "/Users/example" }), "/Users/example/.cocoindex_code");
    assert.equal(
        cocoIndexRuntimeDirectory({
            HOME: "/Users/example",
            COCOINDEX_CODE_DIR: "/custom/dir"
        }),
        "/custom/dir"
    );
    assert.equal(
        cocoIndexRuntimeDirectory({
            HOME: "/Users/example",
            COCOINDEX_CODE_DIR: "/custom/dir",
            COCOINDEX_CODE_RUNTIME_DIR: "/custom/runtime"
        }),
        "/custom/runtime"
    );

    assert.equal(
        cocoIndexDaemonSocketPath({
            environment: { HOME: "/Users/example" },
            platform: "darwin",
            tmpDir: "/tmp",
            uid: 501
        }),
        "/Users/example/.cocoindex_code/daemon.sock"
    );

    // When <runtimeDir>/daemon.sock reaches macOS's 104-byte sun_path limit,
    // upstream falls back to <tmpDir>/ccc-<uid>-<md5(runtimeDir)[:12]>.sock.
    const deepHome = "/private/var/folders/aa/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/T/autodev-very-long-home-dir";
    const fallback = cocoIndexDaemonSocketPath({
        environment: { HOME: deepHome },
        platform: "darwin",
        tmpDir: "/tmp",
        uid: 501
    });
    assert.match(fallback, /^\/tmp\/ccc-501-[0-9a-f]{12}\.sock$/u);
});

test("cocoIndexHostDaemonEnvironment sets supervised flag and strips workspace and secret vars", () => {
    const environment = cocoIndexHostDaemonEnvironment({
        HOME: "/Users/example",
        PATH: "/usr/bin:/bin",
        AUTODEV_MCP_WORKSPACE: "/Users/example/AutoDev",
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_XACPX_WORKSPACE: "/Users/example/AutoDev",
        AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt:orchestrator:AutoDev",
        OPENAI_ADMIN_KEY: "secret-key",
        HF_HOME: "/Users/example/.cache/huggingface"
    });

    assert.equal(environment.COCOINDEX_CODE_DAEMON_SUPERVISED, "1");
    assert.equal(environment.HOME, "/Users/example");
    assert.equal(environment.PATH, "/usr/bin:/bin");
    assert.equal(environment.HF_HOME, "/Users/example/.cache/huggingface");
    assert.equal(environment.AUTODEV_MCP_WORKSPACE, undefined);
    assert.equal(environment.AUTODEV_AGENT_ROLE, undefined);
    assert.equal(environment.AUTODEV_XACPX_WORKSPACE, undefined);
    assert.equal(environment.AUTODEV_XACPX_COORDINATOR_SESSION, undefined);
    assert.equal(environment.OPENAI_ADMIN_KEY, undefined);
});

test(
    "cocoindex Seatbelt profile confines writes to workspace .cocoindex_code and denies home .cocoindex_code writes",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    () => {
        const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-sb-");
        const root = realpathSync(mkdtempSync(temporaryDirectory));
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspace = path.join(root, "workspace");
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(workspace, { recursive: true });
        try {
            const backend = externalMcpBackend(MCP_SERVER_COCOINDEX, repository, workspace, process.execPath, home, codexHome);
            assert.equal(backend.command, "/usr/bin/sandbox-exec");
            const profile = backend.args[1] ?? "";
            const workspaceCodePath = JSON.stringify(path.join(workspace, ".cocoindex_code"));
            const homeCodePath = JSON.stringify(path.join(home, ".cocoindex_code"));
            assert.ok(profile.includes(workspaceCodePath), "workspace .cocoindex_code must remain writable for project init/settings");
            assert.ok(!profile.includes(homeCodePath), "home .cocoindex_code must NOT be writable from a workspace-confined ccc mcp sandbox");
            assert.ok(profile.includes("(allow network* (remote unix-socket))"), "Unix-socket IPC to the host daemon must remain allowed");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("createCocoIndexDaemonSupervisor reuses an existing host daemon without spawning or stopping it", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-reuse-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    let spawnCalls = 0;
    try {
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => "/fake/ccc",
                isListening: async () => true,
                spawnProcess: (() => {
                    spawnCalls += 1;
                    return fakeChild();
                }) as unknown as typeof spawn
            }
        );
        await supervisor.ensureRunning();
        assert.equal(spawnCalls, 0);
        await supervisor.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("createCocoIndexDaemonSupervisor coalesces concurrent starts, runs unsandboxed run-daemon, and fails fast on early exit", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-sup-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    try {
        let isListening = false;
        let spawnCalls = 0;
        const spawned: Array<{
            command: string;
            args: readonly string[];
            env: NodeJS.ProcessEnv | undefined;
        }> = [];
        const child = fakeChild();
        const supervisor = createCocoIndexDaemonSupervisor(
            {
                HOME: root,
                PATH: "/usr/bin:/bin",
                AUTODEV_MCP_WORKSPACE: "/should/not/leak"
            },
            {
                resolveBinary: () => "/fake/ccc",
                isListening: async () => isListening,
                pollIntervalMs: 10,
                startTimeoutMs: 1000,
                spawnProcess: ((command: string, arguments_: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
                    spawnCalls += 1;
                    spawned.push({ command, args: arguments_, env: options.env });
                    setTimeout(() => {
                        isListening = true;
                    }, 25);
                    return child;
                }) as unknown as typeof spawn
            }
        );

        await Promise.all([supervisor.ensureRunning(), supervisor.ensureRunning()]);
        assert.equal(spawnCalls, 1);
        assert.equal(spawned[0]?.command, "/fake/ccc");
        assert.deepEqual(spawned[0]?.args, ["run-daemon"]);
        assert.equal(spawned[0]?.env?.COCOINDEX_CODE_DAEMON_SUPERVISED, "1");
        assert.equal(spawned[0]?.env?.AUTODEV_MCP_WORKSPACE, undefined);
        await supervisor.close();

        // Early exit fails fast instead of waiting for full startTimeoutMs.
        const failing = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => "/fake/ccc",
                isListening: async () => false,
                pollIntervalMs: 10,
                startTimeoutMs: 5000,
                spawnProcess: (() => fakeChild(1)) as unknown as typeof spawn
            }
        );
        await assert.rejects(() => failing.ensureRunning(), /CocoIndex host daemon exited before becoming ready/u);
        await failing.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("createCocoIndexDaemonSupervisor detects a real Unix socket listener", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-sock-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    const runtimeDirectory = path.join(root, ".cocoindex_code");
    mkdirSync(runtimeDirectory, { recursive: true });
    const sockPath = cocoIndexDaemonSocketPath({ environment: { HOME: root } });
    const server = createServer();
    let spawnCalls = 0;
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(sockPath, () => resolve());
        });
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => "/fake/ccc",
                spawnProcess: (() => {
                    spawnCalls += 1;
                    return fakeChild();
                }) as unknown as typeof spawn
            }
        );
        await supervisor.ensureRunning();
        assert.equal(spawnCalls, 0);
        await supervisor.close();
    } finally {
        server.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("createCocoIndexDaemonSupervisor waits for a live daemon that refuses connections instead of starting a second one", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-busy-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    let isListening = false;
    let spawnCalls = 0;
    const stopped: number[] = [];
    try {
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => "/fake/ccc",
                // Upstream listens with a backlog of one: a busy daemon refuses
                // connections until it accepts its pending client.
                isListening: async () => isListening,
                findDaemonOwner: () => 4242,
                stopDaemon: async (pid) => {
                    stopped.push(pid);
                },
                pollIntervalMs: 10,
                startTimeoutMs: 2000,
                spawnProcess: (() => {
                    spawnCalls += 1;
                    return fakeChild();
                }) as unknown as typeof spawn
            }
        );
        setTimeout(() => {
            isListening = true;
        }, 50);
        await supervisor.ensureRunning();
        assert.equal(spawnCalls, 0, "a second daemon would unlink the socket and orphan the live one");
        assert.deepEqual(stopped, []);
        await supervisor.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("createCocoIndexDaemonSupervisor stops an owner that never accepts before starting its replacement", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-wedged-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    let isListening = false;
    const order: string[] = [];
    try {
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => "/fake/ccc",
                isListening: async () => isListening,
                findDaemonOwner: () => (order.includes("stop 4242") ? null : 4242),
                stopDaemon: async (pid) => {
                    order.push(`stop ${String(pid)}`);
                },
                pollIntervalMs: 10,
                startTimeoutMs: 100,
                spawnProcess: (() => {
                    order.push("spawn");
                    setTimeout(() => {
                        isListening = true;
                    }, 20);
                    return fakeChild();
                }) as unknown as typeof spawn
            }
        );
        await supervisor.ensureRunning();
        assert.deepEqual(order, ["stop 4242", "spawn"]);
        await supervisor.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] the recorded daemon owner is a live run-daemon process, never a reused PID", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-pid-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    const daemon = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "run-daemon"], { stdio: "ignore" });
    try {
        assert.equal(readCocoIndexDaemonPid(root), null);
        writeFileSync(path.join(root, "daemon.pid"), `${String(daemon.pid)}\n`);
        assert.equal(readCocoIndexDaemonPid(root), daemon.pid);
        writeFileSync(path.join(root, "daemon.pid"), "not-a-pid");
        assert.equal(readCocoIndexDaemonPid(root), null);
        assert.ok(daemon.pid !== undefined);
        if (process.platform !== "win32") {
            assert.equal(isCocoIndexDaemonProcess(daemon.pid), true);
            assert.equal(isCocoIndexDaemonProcess(process.pid), false, "a live process that is not run-daemon is not the owner");
        }
    } finally {
        daemon.kill("SIGKILL");
        rmSync(root, { recursive: true, force: true });
    }
});

async function postPoolRpc(
    port: number,
    token: string,
    route: string,
    body: Record<string, unknown>,
    sessionId?: string
): Promise<{
    status: number;
    sessionId?: string;
    body: Record<string, unknown>;
}> {
    const response = await fetch(`http://127.0.0.1:${String(port)}/mcp/${route}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(sessionId && { "mcp-session-id": sessionId })
        },
        body: JSON.stringify(body)
    });
    const text = await response.text();
    return {
        status: response.status,
        ...(response.headers.get("mcp-session-id") && {
            sessionId: response.headers.get("mcp-session-id")!
        }),
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {}
    };
}

const cocoIndexGlobalSettingsPath = path.join(homedir(), ".cocoindex_code", "global_settings.yml");
const huggingfaceCachePath = path.join(homedir(), ".cache", "huggingface");

test(
    "Seatbelt-confined CocoIndex backends serve two distinct workspaces via the gateway-supervised host daemon without EPERM",
    {
        timeout: 120_000,
        skip:
            process.platform !== "darwin" ||
            !existsSync("/usr/bin/sandbox-exec") ||
            !resolveCocoIndexBinary(liveInstallationEnvironment) ||
            !existsSync(cocoIndexGlobalSettingsPath) ||
            !existsSync(huggingfaceCachePath)
    },
    async () => {
        const cccBinary = resolveCocoIndexBinary(liveInstallationEnvironment)!;
        const userHome = homedir();
        const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-cross-ws-");
        const root = realpathSync(mkdtempSync(temporaryDirectory));
        const home = path.join(root, "home");
        const codexHome = path.join(home, ".codex");
        const workspaceA = path.join(root, "workspace-alpha");
        const workspaceB = path.join(root, "workspace-beta");

        mkdirSync(path.join(home, ".cocoindex_code"), { recursive: true });
        mkdirSync(path.join(home, ".cache"), { recursive: true });
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(path.join(workspaceA, "src"), { recursive: true });
        mkdirSync(path.join(workspaceB, "src"), { recursive: true });

        cpSync(path.join(userHome, ".cocoindex_code", "global_settings.yml"), path.join(home, ".cocoindex_code", "global_settings.yml"));
        symlinkSync(path.join(userHome, ".cache", "huggingface"), path.join(home, ".cache", "huggingface"));

        writeFileSync(
            path.join(workspaceA, "src", "alpha.ts"),
            "export function computeAlphaOrbit(radius: number): number {\n  return radius * 2;\n}\n"
        );
        writeFileSync(
            path.join(workspaceB, "src", "beta.ts"),
            "export function renderRacingTelemetry(speedKmh: number): string {\n  return `${speedKmh} km/h`;\n}\n"
        );

        const backendA = externalMcpBackend(MCP_SERVER_COCOINDEX, repository, workspaceA, process.execPath, home, codexHome);
        const backendB = externalMcpBackend(MCP_SERVER_COCOINDEX, repository, workspaceB, process.execPath, home, codexHome);

        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "alpha.cocoindex-code": {
                        kind: "stdio",
                        server: MCP_SERVER_COCOINDEX,
                        command: backendA.command,
                        args: backendA.args,
                        cwd: workspaceA,
                        env: { AUTODEV_MCP_WORKSPACE: workspaceA },
                        tools: ["search"]
                    },
                    "beta.cocoindex-code": {
                        kind: "stdio",
                        server: MCP_SERVER_COCOINDEX,
                        command: backendB.command,
                        args: backendB.args,
                        cwd: workspaceB,
                        env: { AUTODEV_MCP_WORKSPACE: workspaceB },
                        tools: ["search"]
                    }
                }
            },
            {
                gatewayEnv: {
                    HOME: home,
                    CODEX_HOME: codexHome,
                    PATH: [path.dirname(process.execPath), process.env.PATH ?? "/usr/bin:/bin"].join(":"),
                    AUTODEV_COCOINDEX_BIN: cccBinary,
                    AUTODEV_REPO_ROOT: repository,
                    AUTODEV_NODE_BIN: process.execPath,
                    HF_HUB_OFFLINE: "1",
                    TRANSFORMERS_OFFLINE: "1"
                },
                toolCallTimeoutMs: 90_000
            }
        );

        try {
            // 1. Cold-start workspace A first. The gateway must start `ccc run-daemon`
            //    unsandboxed on the host, NOT inside workspace A's Seatbelt jail.
            const initA = await postPoolRpc(pool.port, pool.token, "alpha.cocoindex-code", {
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "test-alpha", version: "1.0.0" }
                }
            });
            assert.equal(initA.status, 200);
            assert.equal(initA.body.error, undefined, JSON.stringify(initA.body));
            assert.ok(initA.sessionId);

            const searchA = await postPoolRpc(
                pool.port,
                pool.token,
                "alpha.cocoindex-code",
                {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: {
                        name: "search",
                        arguments: {
                            query: "computeAlphaOrbit",
                            limit: 3,
                            refresh_index: true
                        }
                    }
                },
                initA.sessionId
            );
            assert.equal(searchA.status, 200);
            const resultA = searchA.body.result as {
                isError?: boolean;
                content?: Array<{ text?: string }>;
            };
            assert.notEqual(resultA.isError, true, JSON.stringify(searchA.body));
            const parsedA = JSON.parse(resultA.content?.[0]?.text ?? "{}") as {
                success: boolean;
                results: Array<{ file_path: string }>;
                message?: string | null;
            };
            assert.equal(parsedA.success, true, parsedA.message ?? JSON.stringify(parsedA));
            assert.ok(parsedA.results.some((r) => r.file_path.endsWith("alpha.ts")));

            // 2. Now search workspace B with refresh_index: false (the exact failing
            //    call from the RacingGame regression) — must succeed without EPERM.
            const initB = await postPoolRpc(pool.port, pool.token, "beta.cocoindex-code", {
                jsonrpc: "2.0",
                id: 3,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "test-beta", version: "1.0.0" }
                }
            });
            assert.equal(initB.status, 200);
            assert.ok(initB.sessionId);

            const searchBNoRefresh = await postPoolRpc(
                pool.port,
                pool.token,
                "beta.cocoindex-code",
                {
                    jsonrpc: "2.0",
                    id: 4,
                    method: "tools/call",
                    params: {
                        name: "search",
                        arguments: {
                            query: "renderRacingTelemetry",
                            limit: 3,
                            refresh_index: false
                        }
                    }
                },
                initB.sessionId
            );
            assert.equal(searchBNoRefresh.status, 200);
            const resultB = searchBNoRefresh.body.result as {
                isError?: boolean;
                content?: Array<{ text?: string }>;
            };
            assert.notEqual(resultB.isError, true, JSON.stringify(searchBNoRefresh.body));
            const parsedB = JSON.parse(resultB.content?.[0]?.text ?? "{}") as {
                success: boolean;
                results: Array<{ file_path: string }>;
                message?: string | null;
            };
            assert.equal(parsedB.success, true, `Workspace B search failed: ${parsedB.message ?? JSON.stringify(parsedB)}`);
            assert.ok(parsedB.results.some((r) => r.file_path.endsWith("beta.ts")));
            assert.ok(
                parsedB.results.every((r) => !r.file_path.endsWith("alpha.ts")),
                "Workspace B results must stay confined to workspace B"
            );
        } finally {
            await pool.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);
