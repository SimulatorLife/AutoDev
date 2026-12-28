import assert from "node:assert/strict";
import { type ChildProcess, type spawn, spawn as spawnChild } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { createCocoIndexDaemonSupervisor } from "../src/mcp/cocoindex-daemon.ts";
import {
    cocoIndexDaemonSocketPath,
    cocoIndexHostDaemonEnvironment,
    cocoIndexRuntimeDirectory,
    isCocoIndexDaemonCommandCompatible,
    isCocoIndexDaemonProcess,
    readCocoIndexDaemonPid,
    readProcessCommand
} from "../src/mcp/cocoindex-daemon-identity.ts";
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

/**
Whether a live process is the daemon this host would start.
*/
function isCocoIndexDaemonCompatible(pid: number, expectedBinary: string): boolean {
    const command = readProcessCommand(pid);
    return command !== null && isCocoIndexDaemonCommandCompatible(command, expectedBinary);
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
                isDaemonCompatible: () => true,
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
                isDaemonCompatible: () => true,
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

test("createCocoIndexDaemonSupervisor replaces an incompatible recorded daemon even while its socket is listening", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-stale-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    let isListening = true;
    const order: string[] = [];
    const expectedBinary = "/new/venv/bin/ccc";
    try {
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => expectedBinary,
                isListening: async () => isListening,
                findDaemonOwner: () => (order.includes("stop 4242") ? null : 4242),
                isDaemonCompatible: (pid, binary) => {
                    order.push(`check ${String(pid)} ${binary}`);
                    return false;
                },
                stopDaemon: async (pid) => {
                    order.push(`stop ${String(pid)}`);
                    isListening = false;
                },
                pollIntervalMs: 10,
                startTimeoutMs: 1000,
                spawnProcess: ((command: string) => {
                    order.push(`spawn ${command}`);
                    setTimeout(() => {
                        isListening = true;
                    }, 20);
                    return fakeChild();
                }) as unknown as typeof spawn
            }
        );
        await supervisor.ensureRunning();
        assert.deepEqual(order, [`check 4242 ${expectedBinary}`, "stop 4242", `spawn ${expectedBinary}`]);
        await supervisor.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("createCocoIndexDaemonSupervisor reuses a compatible recorded daemon when its socket is listening", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-match-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    let spawnCalls = 0;
    const stopped: number[] = [];
    const checked: Array<{ pid: number; binary: string }> = [];
    try {
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => "/current/venv/bin/ccc",
                isListening: async () => true,
                findDaemonOwner: () => 4242,
                isDaemonCompatible: (pid, binary) => {
                    checked.push({ pid, binary });
                    return true;
                },
                stopDaemon: async (pid) => {
                    stopped.push(pid);
                },
                spawnProcess: (() => {
                    spawnCalls += 1;
                    return fakeChild();
                }) as unknown as typeof spawn
            }
        );
        await supervisor.ensureRunning();
        assert.deepEqual(checked, [{ pid: 4242, binary: "/current/venv/bin/ccc" }]);
        assert.equal(spawnCalls, 0);
        assert.deepEqual(stopped, []);
        await supervisor.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("createCocoIndexDaemonSupervisor replaces its own live child when the resolved binary changes", async () => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-upgrade-owned-");
    const root = realpathSync(mkdtempSync(temporaryDirectory));
    let activeBinary = "/venv-a/bin/ccc";
    let isListening = false;
    const spawned: string[] = [];
    const children: FakeChildProcess[] = [];
    try {
        const supervisor = createCocoIndexDaemonSupervisor(
            { HOME: root, PATH: "/usr/bin:/bin" },
            {
                resolveBinary: () => activeBinary,
                isListening: async () => isListening,
                pollIntervalMs: 10,
                startTimeoutMs: 1000,
                spawnProcess: ((command: string) => {
                    spawned.push(command);
                    const child = new FakeChildProcess();
                    children.push(child);
                    isListening = false;
                    setTimeout(() => {
                        isListening = true;
                    }, 20);
                    return child as unknown as ChildProcess;
                }) as unknown as typeof spawn
            }
        );

        await supervisor.ensureRunning();
        assert.deepEqual(spawned, ["/venv-a/bin/ccc"]);
        assert.equal(children[0]?.exitCode, null);

        activeBinary = "/venv-b/bin/ccc";
        await supervisor.ensureRunning();
        assert.equal(children[0]?.exitCode, 0, "the previous owned child must be stopped before starting the replacement");
        assert.deepEqual(spawned, ["/venv-a/bin/ccc", "/venv-b/bin/ccc"]);
        await supervisor.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("isCocoIndexDaemonCommandCompatible matches expected binaries across macOS, Linux, and Windows formats", () => {
    const expectedPosix = "/Users/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/ccc";
    const stalePosix = "/Users/example/.autodev/tools/cocoindex-code/0941be0e3723524b/bin/ccc";

    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                commandLine: `/Users/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/python ${expectedPosix} run-daemon`
            },
            expectedPosix,
            "darwin"
        ),
        true
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                commandLine: `/Users/example/.autodev/tools/cocoindex-code/0941be0e3723524b/bin/python ${stalePosix} run-daemon`
            },
            expectedPosix,
            "darwin"
        ),
        false
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                commandLine:
                    "/Users/My User/.autodev/tools/cocoindex-code/abc/bin/python /Users/My User/.autodev/tools/cocoindex-code/abc/bin/ccc run-daemon"
            },
            "/Users/My User/.autodev/tools/cocoindex-code/abc/bin/ccc",
            "darwin"
        ),
        true
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                argv: [
                    "/home/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/python",
                    "/home/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/ccc",
                    "run-daemon"
                ],
                commandLine:
                    "/home/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/python /home/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/ccc run-daemon"
            },
            "/home/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/ccc",
            "linux"
        ),
        true
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                argv: [
                    "/home/example/.autodev/tools/cocoindex-code/0941be0e3723524b/bin/python",
                    "/home/example/.autodev/tools/cocoindex-code/0941be0e3723524b/bin/ccc",
                    "run-daemon"
                ],
                commandLine:
                    "/home/example/.autodev/tools/cocoindex-code/0941be0e3723524b/bin/python /home/example/.autodev/tools/cocoindex-code/0941be0e3723524b/bin/ccc run-daemon"
            },
            "/home/example/.autodev/tools/cocoindex-code/551a073ab62980bc/bin/ccc",
            "linux"
        ),
        false
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                commandLine: String.raw`"C:\Users\My User\.autodev\tools\cocoindex-code\551a073ab62980bc\Scripts\ccc.exe" run-daemon`
            },
            String.raw`c:\users\my user\.autodev\tools\cocoindex-code\551a073ab62980bc\scripts\ccc.exe`,
            "win32"
        ),
        true
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible(
            {
                commandLine: String.raw`"C:\Users\My User\.autodev\tools\cocoindex-code\0941be0e3723524b\Scripts\ccc.exe" run-daemon`
            },
            String.raw`C:\Users\My User\.autodev\tools\cocoindex-code\551a073ab62980bc\Scripts\ccc.exe`,
            "win32"
        ),
        false
    );
    assert.equal(
        isCocoIndexDaemonCommandCompatible({ commandLine: `${expectedPosix} mcp` }, expectedPosix, "darwin"),
        false,
        "non-daemon processes must never be treated as a daemon"
    );
});

test(
    "[host] createCocoIndexDaemonSupervisor stops a real listening daemon from a deleted environment and never kills an unrelated PID",
    { skip: process.platform === "win32" },
    async () => {
        const temporaryDirectory = path.join(tmpdir(), "autodev-ccc-real-stale-");
        const root = realpathSync(mkdtempSync(temporaryDirectory));
        const runtimeDirectory = path.join(root, ".cocoindex_code");
        const oldVenvDirectory = path.join(root, "tools", "cocoindex-code", "0941be0e3723524b");
        const newVenvDirectory = path.join(root, "tools", "cocoindex-code", "551a073ab62980bc");
        const oldBin = path.join(oldVenvDirectory, "bin", "ccc");
        const newBin = path.join(newVenvDirectory, "bin", "ccc");
        mkdirSync(runtimeDirectory, { recursive: true });
        mkdirSync(path.dirname(oldBin), { recursive: true });
        mkdirSync(path.dirname(newBin), { recursive: true });

        const sockPath = cocoIndexDaemonSocketPath({ environment: { HOME: root } });
        const daemonScript = String.raw`
const { createServer } = require("node:net");
const { writeFileSync, rmSync } = require("node:fs");
const sockPath = ${JSON.stringify(sockPath)};
const pidPath = ${JSON.stringify(path.join(runtimeDirectory, "daemon.pid"))};
try { rmSync(sockPath, { force: true }); } catch {}
const server = createServer();
server.listen(sockPath, () => {
    writeFileSync(pidPath, String(process.pid) + "\n");
});
process.on("SIGTERM", () => {
    server.close(() => {
        try { rmSync(sockPath, { force: true }); } catch {}
        process.exit(0);
    });
});
setInterval(() => {}, 30000);
`;
        writeFileSync(oldBin, daemonScript);
        writeFileSync(newBin, daemonScript);

        const oldDaemon = spawnChild(process.execPath, [oldBin, "run-daemon"], {
            detached: true,
            stdio: "ignore"
        });
        const unrelatedProcess = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
            stdio: "ignore"
        });
        const replacement: { child: ChildProcess | null } = { child: null };
        const spawnedCommands: string[] = [];

        try {
            assert.ok(oldDaemon.pid !== undefined);
            assert.ok(unrelatedProcess.pid !== undefined);

            // Wait for the stale daemon to write daemon.pid and listen on daemon.sock.
            const deadline = Date.now() + 5000;
            while (readCocoIndexDaemonPid(runtimeDirectory) !== oldDaemon.pid && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.equal(readCocoIndexDaemonPid(runtimeDirectory), oldDaemon.pid);

            // Simulate installCocoIndex() deleting the superseded uv.lock environment
            // while the old daemon stays alive and keeps serving daemon.sock.
            rmSync(oldVenvDirectory, { recursive: true, force: true });
            assert.equal(isCocoIndexDaemonProcess(oldDaemon.pid), true);
            assert.equal(isCocoIndexDaemonCompatible(oldDaemon.pid, newBin), false);
            assert.equal(isCocoIndexDaemonProcess(unrelatedProcess.pid), false);

            const supervisor = createCocoIndexDaemonSupervisor(
                { HOME: root, PATH: "/usr/bin:/bin" },
                {
                    resolveBinary: () => newBin,
                    pollIntervalMs: 20,
                    startTimeoutMs: 5000,
                    stopGraceMs: 2000,
                    spawnProcess: ((command: string, arguments_: readonly string[], options: Parameters<typeof spawn>[2]) => {
                        spawnedCommands.push(command);
                        // Spawn the replacement script with Node so ps sees `<node> <newBin> run-daemon`.
                        const spawnedChild = spawnChild(process.execPath, [command, ...arguments_], options);
                        replacement.child = spawnedChild;
                        return spawnedChild;
                    }) as unknown as typeof spawn
                }
            );

            await supervisor.ensureRunning();
            assert.deepEqual(spawnedCommands, [newBin]);
            assert.equal(isCocoIndexDaemonProcess(oldDaemon.pid), false, "the stale daemon must be terminated");
            assert.ok(replacement.child?.pid !== undefined);
            assert.equal(isCocoIndexDaemonCompatible(replacement.child.pid, newBin), true);

            // A second ensureRunning() sees the compatible live daemon and does not respawn it.
            await supervisor.ensureRunning();
            assert.deepEqual(spawnedCommands, [newBin]);

            // Even if daemon.pid points at an unrelated live PID while the socket is listening,
            // the supervisor must never terminate that unrelated process.
            writeFileSync(path.join(runtimeDirectory, "daemon.pid"), `${String(unrelatedProcess.pid)}\n`);
            const observer = createCocoIndexDaemonSupervisor(
                { HOME: root, PATH: "/usr/bin:/bin" },
                {
                    resolveBinary: () => newBin,
                    pollIntervalMs: 20,
                    startTimeoutMs: 2000
                }
            );
            await observer.ensureRunning();
            assert.equal(unrelatedProcess.exitCode, null, "an unrelated process must never be terminated");
            await observer.close();
            await supervisor.close();
        } finally {
            try {
                if (oldDaemon.pid) process.kill(-oldDaemon.pid, "SIGKILL");
            } catch {
                // Already exited.
            }
            try {
                if (replacement.child?.pid) process.kill(-replacement.child.pid, "SIGKILL");
            } catch {
                // Already exited.
            }
            unrelatedProcess.kill("SIGKILL");
            rmSync(root, { recursive: true, force: true });
        }
    }
);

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
