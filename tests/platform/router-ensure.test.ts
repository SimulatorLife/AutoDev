import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { compareStrings, resolveDurationMs, resolveServiceHost, resolveServicePort } from "@simulatorlife/autodev-core";
import { type BoundedLogTailPartialReason, DEFAULT_LOG_TAIL_MAX_BYTES, extractBoundedLogTail } from "@simulatorlife/autodev-data/files";
import { LaunchdClient, launchdJobPid } from "@simulatorlife/autodev-runtime/platform/launchd";
import {
    __testing,
    createDefaultRouterEnsureDependencies,
    resolveRouterEnsureOptions,
    type RouterEnsureDependencies,
    type RouterEnsureOptions,
    type RouterEnsureResult,
    runRouterEnsure
} from "@simulatorlife/autodev-runtime/platform/router-ensure";

import { observed, unavailable } from "../../runtime/src/shared/os-observation.ts";
import { temporaryDirectory } from "../../runtime/tests/support/temporary-directory.ts";

function withTemporaryHome<T>(callback: (home: string) => T): T {
    const previous = process.env.CODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "autodev-router-ensure-"));
    process.env.CODEX_HOME = home;
    try {
        return callback(home);
    } finally {
        if (previous === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previous;
        rmSync(home, { recursive: true, force: true });
    }
}

function defaultPaths(home: string): RouterEnsureOptions["paths"] {
    const runDirectory = join(home, "run");
    const ensureLock = join(runDirectory, "codex-model-router.ensure.lock");
    return {
        codexHome: home,
        runDir: runDirectory,
        launchdRunDir: runDirectory,
        ensureLock,
        lockDir: `${ensureLock}.d`,
        fallbackLog: join(runDirectory, "codex-model-router.fallback.log"),
        fallbackPidFile: join(runDirectory, "codex-model-router.fallback.pid"),
        launcher: join(home, "hooks", "run-autodev-model-router.sh"),
        plistLink: join(home, "Library", "LaunchAgents", "com.codex.model-router.plist"),
        launchdLogOut: join(runDirectory, "codex-model-router.launchd.out.log"),
        launchdLogErr: join(runDirectory, "codex-model-router.launchd.err.log")
    };
}

type RouterEnsureOptionOverrides = Omit<Partial<RouterEnsureOptions>, "routerHost" | "routerPort" | "readyTimeoutMs"> & {
    routerHost?: string;
    routerPort?: string | number;
    readyTimeoutMs?: string | number;
};

function defaultOptions(home: string, overrides: RouterEnsureOptionOverrides = {}): RouterEnsureOptions {
    const { routerHost = "127.0.0.1", routerPort = 4100, readyTimeoutMs = 200, ...otherOverrides } = overrides;
    return {
        paths: defaultPaths(home),
        label: "com.codex.model-router",
        domain: "gui/501",
        fallbackLogMaxBytes: 10 * 1024 * 1024,
        initialBackoffMs: 5,
        maxBackoffMs: 20,
        myPid: process.pid,
        ...otherOverrides,
        routerHost: resolveServiceHost(routerHost, "127.0.0.1", "test router host"),
        routerPort: resolveServicePort(routerPort, {
            kind: "client-address",
            name: "test router port",
            fallback: 4100,
            minimum: 1,
            maximum: 65_535
        }),
        readyTimeoutMs: resolveDurationMs(readyTimeoutMs, {
            name: "test router readiness timeout",
            fallback: 200,
            minimum: 0,
            maximum: 2_147_483_647
        })
    };
}

interface FakeLaunchd {
    calls: string[][];
    loaded: boolean;
    printOutput: string;
    throwOnPrint?: boolean;
    throwOnKickstart?: boolean;
    throwOnBootstrap?: boolean;
}

function fakeLaunchdClient(fake: FakeLaunchd): LaunchdClient {
    const runner = (command: string, arguments_: string[]): { stdout: string; stderr: string; status: number | null } => {
        fake.calls.push(arguments_);
        if (arguments_[0] === "print" && arguments_[1]) {
            if (fake.throwOnPrint) return { stdout: "", stderr: "denied", status: 1 };
            return {
                stdout: fake.printOutput,
                stderr: "",
                status: fake.loaded ? 0 : 1
            };
        }
        if (arguments_[0] === "kickstart" && fake.throwOnKickstart) return { stdout: "", stderr: "kickstart failed", status: 1 };
        if (arguments_[0] === "bootstrap" && fake.throwOnBootstrap) return { stdout: "", stderr: "bootstrap failed", status: 1 };
        if (arguments_[0] === "bootstrap" || arguments_[0] === "kickstart") fake.loaded = true;
        return { stdout: "", stderr: "", status: 0 };
    };
    return new LaunchdClient({ runner, uid: 501 });
}

type FileState = { kind: "dir" } | { kind: "file"; data: string } | { kind: "symlink" };

class FakeFs {
    /**
  The fake filesystem's contents; tests seed and inspect them directly.
  */
    readonly files = new Map<string, FileState>();
    readonly calls: { name: string; args: unknown[] }[] = [];

    private entries(path: string): { name: string; state: FileState }[] {
        const out: { name: string; state: FileState }[] = [];
        for (const [key, value] of this.files) {
            if (key === path) out.push({ name: key, state: value });
        }
        return out;
    }

    has(path: string): boolean {
        return this.files.has(path);
    }
    get(path: string): FileState | undefined {
        return this.files.get(path);
    }

    async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
        this.calls.push({ name: "mkdir", args: [path] });
        const existing = this.files.get(path);
        if (existing && existing.kind === "file") throw new Error(`EEXIST: ${path}`);
        if (existing && existing.kind === "dir" && !options?.recursive) throw new Error(`EEXIST: ${path}`);
        this.files.set(path, { kind: "dir" });
    }

    async chmod(path: string, mode: number): Promise<void> {
        this.calls.push({ name: "chmod", args: [path, mode] });
        if (!this.files.has(path)) throw new Error(`ENOENT: ${path}`);
        this.files.set(`${path}__mode`, { kind: "file", data: mode.toString(8) });
    }

    async lstat(path: string): Promise<{ isSymbolicLink(): boolean } | null> {
        this.calls.push({ name: "lstat", args: [path] });
        const v = this.files.get(path);
        if (!v) return null;
        if (v.kind === "symlink") return { isSymbolicLink: () => true };
        return { isSymbolicLink: () => false };
    }

    async writeFile(path: string, data: string, mode?: number): Promise<void> {
        this.calls.push({ name: "writeFile", args: [path, data] });
        this.files.set(path, { kind: "file", data });
        // A file the Runtime creates with its final mode carries it from the
        // start, so the mode belongs to the write rather than to a later chmod.
        if (mode !== undefined) this.files.set(`${path}__mode`, { kind: "file", data: mode.toString(8) });
    }

    async readFile(path: string): Promise<string> {
        this.calls.push({ name: "readFile", args: [path] });
        const v = this.files.get(path);
        if (!v || v.kind === "dir" || v.kind === "symlink") return "";
        return v.data;
    }

    async unlink(path: string): Promise<void> {
        this.calls.push({ name: "unlink", args: [path] });
        this.files.delete(path);
        this.files.delete(`${path}__mode`);
    }

    async rename(from: string, to: string): Promise<void> {
        this.calls.push({ name: "rename", args: [from, to] });
        if (!this.files.has(from)) throw new Error(`ENOENT: ${from}`);
        const v = this.files.get(from);
        if (v === undefined) {
            return;
        }

        this.files.delete(from);
        this.files.set(to, v);
    }

    async stat(path: string): Promise<{ size: number } | null> {
        this.calls.push({ name: "stat", args: [path] });
        const v = this.files.get(path);
        if (!v || v.kind === "dir" || v.kind === "symlink") return null;
        return { size: v.data.length };
    }
}

interface MakeDependenciesOptions {
    home: string;
    fake: FakeLaunchd;
    fs: FakeFs;
    probeResult?: boolean | (() => boolean);
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    observeProcessExists?: RouterEnsureDependencies["observeProcessExists"];
    observeProcessStart?: RouterEnsureDependencies["observeProcessStart"];
    observeCommandLine?: RouterEnsureDependencies["observeCommandLine"];
    observeListeners?: RouterEnsureDependencies["observeListeners"];
    startLauncher?: RouterEnsureDependencies["startLauncher"];
    nextLauncherPid?: () => number;
    nextLauncherPids?: number[];
    launcherAppends?: string[];
}

function makeDependencies(options: MakeDependenciesOptions): RouterEnsureDependencies & { fake: FakeLaunchd; fs: FakeFs } {
    const probeFunction: RouterEnsureDependencies["probe"] = async () => {
        const value = options.probeResult;
        if (typeof value === "function") return Boolean(value());
        return value ?? false;
    };
    const startLauncher: RouterEnsureDependencies["startLauncher"] =
        options.startLauncher ??
        ((_command, _arguments, logPath) => {
            const pid = options.nextLauncherPid ? options.nextLauncherPid() : (options.nextLauncherPids?.shift() ?? 8888);
            if (options.launcherAppends) {
                const current = options.fs.files.get(logPath);
                const base = current && current.kind === "file" ? current.data : "";
                const next = base + (base === "" || base.endsWith("\n") ? "" : "\n") + options.launcherAppends.join("\n") + "\n";
                options.fs.files.set(logPath, { kind: "file", data: next });
            }
            return { pid };
        });
    return {
        launchd: fakeLaunchdClient(options.fake),
        launchdAvailable: () => true,
        fake: options.fake,
        fs: options.fs,
        probe: probeFunction,
        observeProcessExists: options.observeProcessExists ?? ((pid) => observed(pid > 0)),
        observeProcessStart: options.observeProcessStart ?? ((pid) => observed(pid > 0 ? "start" : null)),
        observeCommandLine: options.observeCommandLine ?? (() => observed("")),
        observeListeners: options.observeListeners ?? (() => observed([])),
        startLauncher,
        sleep:
            options.sleep ??
            (async () => {
                /*
      no-op
      */
            }),
        now: options.now ?? (() => Date.now()),
        mkdir: (path, o) => options.fs.mkdir(path, o),
        chmod: (path, mode) => options.fs.chmod(path, mode),
        lstat: (path) => options.fs.lstat(path),
        writeFile: (path, data, mode) => options.fs.writeFile(path, data, mode),
        readFile: (path) => options.fs.readFile(path),
        logTail: (filePath, lines, afterByte) => {
            const entry = options.fs.get(filePath);
            if (!entry || entry.kind !== "file") {
                return {
                    lines: [],
                    coverage: {
                        status: "missing",
                        fileBytes: 0,
                        startOffset: 0,
                        endOffset: 0,
                        scannedBytes: 0,
                        droppedLines: 0,
                        reasons: []
                    }
                };
            }
            const raw = Buffer.from(entry.data, "utf8");
            const isAfterByteReset = afterByte !== undefined && (afterByte < 0 || afterByte > raw.length);
            const minOffset = afterByte !== undefined && afterByte >= 0 && afterByte <= raw.length ? afterByte : 0;
            const isByteLimited = raw.length - minOffset > DEFAULT_LOG_TAIL_MAX_BYTES;
            const startOffset = isByteLimited ? raw.length - DEFAULT_LOG_TAIL_MAX_BYTES : minOffset;
            const isStartedMidLine = startOffset > 0 && raw[startOffset - 1] !== 0x0a;
            const extracted = extractBoundedLogTail(raw.subarray(startOffset), { maxLines: lines, startedMidLine: isStartedMidLine });
            const reasons: BoundedLogTailPartialReason[] = [];
            if (isAfterByteReset) reasons.push("after_byte_reset");
            if (isByteLimited) reasons.push("byte_budget");
            if (extracted.omittedPartialFirstLine) reasons.push("partial_first_line_omitted");
            if (extracted.droppedLines > 0) reasons.push("line_budget");
            return {
                lines: extracted.lines,
                coverage: {
                    status: reasons.length === 0 ? "complete" : "partial",
                    fileBytes: raw.length,
                    startOffset,
                    endOffset: raw.length,
                    scannedBytes: raw.length - startOffset,
                    droppedLines: extracted.droppedLines,
                    reasons
                }
            };
        },
        unlink: (path) => options.fs.unlink(path),
        rename: (from, to) => options.fs.rename(from, to),
        stat: (path) => options.fs.stat(path),
        setExitHandler: () => () => {
            /*
      no-op for tests
      */
        }
    };
}

test("parses launchd pid output ignoring label and surrounding whitespace", () => {
    assert.equal(launchdJobPid("com.codex.model-router\n    state = running\n    pid = 4242\n    program = /bin/bash"), 4242);
    assert.equal(launchdJobPid("state = running"), null);
});

test("acquireLock succeeds when no lock is held and writes a private pid marker", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs
        });
        const options = defaultOptions(home);
        const ok = await __testing.acquireLock(dependencies, options);
        assert.equal(ok, true);
        const pidFile = fs.get(`${options.paths.lockDir}/pid`);
        assert.ok(pidFile && pidFile.kind === "file", "pid file is written");
        const pidFileData = pidFile.kind === "file" ? pidFile.data : "";
        assert.match(pidFileData, /^[0-9]+/);
        const lockMode = fs.get(`${options.paths.lockDir}__mode`);
        assert.equal(lockMode && lockMode.kind === "file" ? lockMode.data : null, "700");
        const pidMode = fs.get(`${options.paths.lockDir}/pid__mode`);
        assert.equal(pidMode && pidMode.kind === "file" ? pidMode.data : null, "600");
    });
});

test("acquireLock refuses when a live lock is held by another process", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.lockDir, { kind: "dir" });
        fs.files.set(`${paths.lockDir}/pid`, { kind: "file", data: "9999" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            observeProcessExists: (pid) => observed(pid === 9999)
        });
        const ok = await __testing.acquireLock(dependencies, defaultOptions(home));
        assert.equal(ok, false);
        const pidFile = fs.get(`${paths.lockDir}/pid`);
        assert.ok(pidFile && pidFile.kind === "file" && pidFile.data === "9999");
    });
});

test("acquireLock recovers from a stale lock whose owner is no longer alive", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.lockDir, { kind: "dir" });
        fs.files.set(`${paths.lockDir}/pid`, { kind: "file", data: "9999" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            observeProcessExists: (pid) => observed(pid !== 9999)
        });
        const ok = await __testing.acquireLock(dependencies, defaultOptions(home));
        assert.equal(ok, true);
        const pidFile = fs.get(`${paths.lockDir}/pid`);
        assert.ok(pidFile && pidFile.kind === "file");
        const pidFileData = pidFile.kind === "file" ? pidFile.data : "";
        assert.match(pidFileData, /^[0-9]+/);
        const pidFileData2 = pidFile.kind === "file" ? pidFile.data : "";
        assert.notEqual(pidFileData2, "9999");
    });
});

test("secureLogFile creates an empty log file with mode 0600 when missing", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs
        });
        const logPath = join(home, "plain.log");
        await __testing.secureLogFile(dependencies, logPath);
        const created = fs.get(logPath);
        assert.ok(created && created.kind === "file" && created.data === "");
        const mode = fs.get(`${logPath}__mode`);
        assert.ok(mode && mode.kind === "file" && mode.data === "600");
    });
});

test("secureLogFile refuses to use a symlinked log path", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const logPath = join(home, "linked.log");
        fs.files.set(logPath, { kind: "symlink" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs
        });
        await assert.rejects(async () => __testing.secureLogFile(dependencies, logPath), /symlinked/);
        assert.equal(fs.has(`${logPath}__mode`), false);
    });
});

test("fallback ownership requires a recognized command line and a stable start identity", () => {
    const dependenciesA = makeDependencies({
        home: "/tmp/x",
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        observeCommandLine: () => observed("bash /Users/test/.codex/hooks/run-autodev-model-router.sh")
    });
    const dependenciesB = makeDependencies({
        home: "/tmp/x",
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        observeCommandLine: () => observed("/usr/local/bin/node /Users/test/.codex/scripts/codex-model-router.mjs")
    });
    const dependenciesC = makeDependencies({
        home: "/tmp/x",
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        observeCommandLine: () => observed("vim")
    });
    assert.deepEqual(__testing.proveFallbackOwner(dependenciesA, 1), { kind: "owned", start: "start" });
    assert.deepEqual(__testing.proveFallbackOwner(dependenciesB, 2), { kind: "owned", start: "start" });
    assert.deepEqual(__testing.proveFallbackOwner(dependenciesC, 3), { kind: "foreign" });
    const ingress = makeDependencies({
        home: "/tmp/x",
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        observeCommandLine: () => observed("/usr/local/bin/node /Users/test/.codex/.src-0123456789abcdef/router/ingress-main.ts")
    });
    assert.deepEqual(__testing.proveFallbackOwner(ingress, 4), { kind: "owned", start: "start" });
});

test("isSoleRouterListener requires both the launchd child pid and the listening pid to match", () => {
    const dependencies1 = makeDependencies({
        home: "/tmp/x",
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        observeListeners: () => observed([4242])
    });
    const dependencies2 = makeDependencies({
        home: "/tmp/x",
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        observeListeners: () => observed([9999])
    });
    const options = defaultOptions("/tmp/x");
    assert.equal(__testing.isSoleRouterListener(dependencies1, options, 4242), true);
    assert.equal(__testing.isSoleRouterListener(dependencies2, options, 4242), false);
    assert.equal(__testing.isSoleRouterListener(dependencies1, options, null), false);
});

test("ensureViaLaunchd returns 0 when the loaded job owns a healthy listener", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: true,
                printOutput: "state = running\n    pid = 4242"
            },
            fs,
            probeResult: true,
            observeListeners: () => observed([4242])
        });
        const result = await __testing.ensureViaLaunchd(dependencies, defaultOptions(home));
        assert.equal(result, 0);
    });
});

test("ensureViaLaunchd returns 1 when the loaded job is healthy but does not own the listener", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: true,
                printOutput: "state = running\n    pid = 4242"
            },
            fs,
            probeResult: true,
            observeListeners: () => observed([9999])
        });
        const result = await __testing.ensureViaLaunchd(dependencies, defaultOptions(home));
        assert.equal(result, 1);
    });
});

test("ensureViaLaunchd returns 1 when kickstart fails to produce a healthy owner", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: true,
                printOutput: "state = running\n    pid = 4242",
                throwOnKickstart: true
            },
            fs,
            probeResult: false,
            observeListeners: () => observed([4242])
        });
        const result = await __testing.ensureViaLaunchd(dependencies, defaultOptions(home));
        assert.equal(result, 1);
    });
});

test("unhealthy loaded Router receives a non-replacing kickstart, never kickstart -k", async () => {
    await withTemporaryHome(async (home) => {
        const fake = { calls: [] as string[][], loaded: true, printOutput: "state = running\n    pid = 4242" };
        const dependencies = makeDependencies({ home, fake, fs: new FakeFs(), probeResult: false, observeListeners: () => observed([4242]) });
        assert.equal(await __testing.ensureViaLaunchd(dependencies, defaultOptions(home)), 1);
        assert.ok(fake.calls.some((arguments_) => arguments_[0] === "kickstart" && !arguments_.includes("-k")));
        assert.ok(fake.calls.every((arguments_) => arguments_[0] !== "kickstart" || !arguments_.includes("-k")));
    });
});

test("ensureViaLaunchd returns 2 when not loaded and no plist exists", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false
        });
        const result = await __testing.ensureViaLaunchd(dependencies, defaultOptions(home));
        assert.equal(result, 2);
    });
});

test("ensureViaLaunchd returns 2 when not loaded but a healthy untracked port is serving", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        fs.files.set(defaultPaths(home).plistLink, {
            kind: "file",
            data: "<plist/>"
        });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: true
        });
        const result = await __testing.ensureViaLaunchd(dependencies, defaultOptions(home));
        assert.equal(result, 2);
    });
});

test("ensureViaLaunchd bootstraps and returns 0 when the plist exists and the listener is owned", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        fs.files.set(defaultPaths(home).plistLink, {
            kind: "file",
            data: "<plist/>"
        });
        let probeCalls = 0;
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: false,
                printOutput: "state = running\n    pid = 7777"
            },
            fs,
            probeResult: () => {
                probeCalls += 1;
                return probeCalls >= 2;
            },
            observeListeners: () => observed(probeCalls >= 2 ? [7777] : [])
        });
        const result = await __testing.ensureViaLaunchd(dependencies, defaultOptions(home));
        assert.equal(result, 0);
        assert.equal(
            dependencies.fake.calls.some((c) => c[0] === "bootstrap"),
            true
        );
    });
});

test("ensureViaFallback returns 0 immediately when a tracked, owned pid is still healthy", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.fallbackPidFile, { kind: "file", data: "7777" });
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: true,
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
            observeListeners: () => observed([7777])
        });
        const result = await __testing.ensureViaFallback(dependencies, defaultOptions(home));
        assert.equal(result, 0);
        assert.equal(fs.has(paths.fallbackPidFile), true);
    });
});

test("a tracked healthy response without sole listener ownership preserves evidence but is not ready", async () => {
    for (const listeners of [observed([]), observed([9999]), observed([7777, 9999]), unavailable("access-denied", "test observation unavailable")]) {
        await withTemporaryHome(async (home) => {
            const fs = new FakeFs();
            const paths = defaultPaths(home);
            fs.files.set(paths.fallbackPidFile, { kind: "file", data: "7777" });
            fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
            const dependencies = makeDependencies({
                home,
                fake: { calls: [], loaded: false, printOutput: "" },
                fs,
                probeResult: true,
                observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
                observeListeners: () => listeners,
                startLauncher: () => {
                    throw new Error("must preserve live fallback");
                }
            });
            assert.equal(await __testing.ensureViaFallback(dependencies, defaultOptions(home)), 4);
            assert.deepEqual(fs.get(paths.fallbackPidFile), { kind: "file", data: "7777" });
        });
    }
});

test("a tracked PID reused across the health probe cannot establish fallback readiness", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.fallbackPidFile, { kind: "file", data: "7777" });
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        let identity = "first";
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: () => {
                identity = "replacement";
                return true;
            },
            observeProcessStart: () => observed(identity),
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
            observeListeners: () => observed([7777])
        });
        assert.equal(await __testing.ensureViaFallback(dependencies, defaultOptions(home)), 4);
        assert.deepEqual(fs.get(paths.fallbackPidFile), { kind: "file", data: "7777" });
    });
});

test("ensureViaFallback refuses to start a duplicate beside an untracked healthy port", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: true
        });
        const result = await __testing.ensureViaFallback(dependencies, defaultOptions(home));
        assert.equal(result, 3);
    });
});

test("unhealthy listeners and unavailable port observations never authorize a cold start", async () => {
    for (const listeners of [observed([7777]), unavailable("access-denied", "test observation unavailable")]) {
        await withTemporaryHome(async (home) => {
            const fs = new FakeFs();
            const paths = defaultPaths(home);
            fs.files.set(paths.plistLink, { kind: "file", data: "<plist/>" });
            fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
            const dependencies = makeDependencies({
                home,
                fake: { calls: [], loaded: false, printOutput: "" },
                fs,
                probeResult: false,
                observeListeners: () => listeners
            });
            assert.equal(await __testing.ensureViaLaunchd(dependencies, defaultOptions(home)), 2);
            assert.ok(dependencies.fake.calls.every((arguments_) => arguments_[0] !== "bootstrap"));
            assert.equal(await __testing.ensureViaFallback(dependencies, defaultOptions(home)), listeners.status === "observed" ? 3 : 4);
            assert.equal(fs.has(paths.fallbackPidFile), false);
        });
    }
});

test("ensureViaFallback returns 2 when the launcher is missing", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false
        });
        const result = await __testing.ensureViaFallback(dependencies, defaultOptions(home));
        assert.equal(result, 2);
    });
});

test("ensureViaFallback preserves an active tracked Router on a failed health probe", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.fallbackPidFile, { kind: "file", data: "7777" });
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false,
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
            nextLauncherPids: [8888]
        });
        assert.equal(await __testing.ensureViaFallback(dependencies, defaultOptions(home)), 4);
        assert.deepEqual(fs.get(paths.fallbackPidFile), { kind: "file", data: "7777" });
        assert.ok(fs.calls.every((call) => !call.name.startsWith("signal-")));
    });
});

test("ensureViaFallback retains a newly started live Router when readiness cannot be verified", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false,
            nextLauncherPids: [8888],
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh")
        });
        assert.equal(await __testing.ensureViaFallback(dependencies, defaultOptions(home)), 4);
        assert.deepEqual(fs.get(paths.fallbackPidFile), { kind: "file", data: "8888\n" });
        assert.ok(fs.calls.every((call) => !call.name.startsWith("signal-")));
    });
});

test("ensureViaFallback rotates the fallback log when it exceeds the size budget", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        const oversized = "x".repeat(64);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        fs.files.set(paths.fallbackLog, { kind: "file", data: oversized });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false,
            nextLauncherPids: [8888],
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh")
        });
        const options = defaultOptions(home, { fallbackLogMaxBytes: 32 });
        const result = await __testing.ensureViaFallback(dependencies, options);
        assert.equal(result, 4);
        assert.equal(fs.has(`${paths.fallbackLog}.1`), true);
        const rotated = fs.get(paths.fallbackLog);
        const rotatedData = rotated && rotated.kind === "file" ? rotated.data : null;
        assert.notEqual(rotatedData, oversized);
    });
});

test("runRouterEnsure returns lock-contended without touching launchd or the fallback", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.lockDir, { kind: "dir" });
        fs.files.set(`${paths.lockDir}/pid`, { kind: "file", data: "9999" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            observeProcessExists: (pid) => observed(pid === 9999)
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "lock-contended");
        assert.equal(result.exitCode, 1);
        assert.match(result.message ?? "", /another ensure invocation is in progress/);
        assert.equal(dependencies.fake.calls.length, 0);
    });
});

test("runRouterEnsure returns healthy-launchd when the loaded job owns the listener", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: true,
                printOutput: "state = running\n    pid = 4242"
            },
            fs,
            probeResult: true,
            observeListeners: () => observed([4242])
        });
        const bridgeEnsures: string[] = [];
        const ensureDependencies: RouterEnsureDependencies = {
            ...dependencies,
            ensureOptionalBridges: [
                async () => {
                    bridgeEnsures.push("copilot");
                    return true;
                },
                async () => {
                    bridgeEnsures.push("opencli");
                    throw new Error("an optional bridge failing changes nothing");
                }
            ]
        };
        const result: RouterEnsureResult = await runRouterEnsure(ensureDependencies, defaultOptions(home));
        assert.equal(result.status, "healthy-launchd");
        assert.equal(result.exitCode, 0);
        assert.deepEqual(bridgeEnsures.sort(compareStrings), ["copilot", "opencli"]);
    });
});

test("runRouterEnsure returns launchd-failed when the loaded job is healthy but does not own the listener", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: true,
                printOutput: "state = running\n    pid = 4242"
            },
            fs,
            probeResult: true,
            observeListeners: () => observed([9999])
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "launchd-failed");
        assert.equal(result.exitCode, 1);
        assert.match(result.message ?? "", /failed to start under launchd/);
    });
});

test("launchd-failed reports the launchd error log and its tail", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launchdLogErr, {
            kind: "file",
            data: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module live-feed.ts\n"
        });
        const dependencies = makeDependencies({
            home,
            fake: {
                calls: [],
                loaded: true,
                printOutput: "state = running\n    pid = 4242"
            },
            fs,
            probeResult: true,
            observeListeners: () => observed([9999])
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "launchd-failed");
        assert.match(result.message ?? "", /codex-model-router\.launchd\.err\.log/);
        assert.deepEqual(result.logTail, ["Error [ERR_MODULE_NOT_FOUND]: Cannot find module live-feed.ts"]);
    });
});

test("acquireLock rotates a launchd log that outgrew the size budget", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        const oversized = "x".repeat(64);
        fs.files.set(paths.launchdLogErr, { kind: "file", data: oversized });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs
        });
        const options = defaultOptions(home, { fallbackLogMaxBytes: 32 });
        assert.equal(await __testing.acquireLock(dependencies, options), true);
        assert.equal(fs.has(`${paths.launchdLogErr}.1`), true);
        const current = fs.get(paths.launchdLogErr);
        assert.equal(current && current.kind === "file" ? current.data : null, "");
    });
});

test("runRouterEnsure returns duplicate-detected when fallback sees an untracked healthy port", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: true
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "duplicate-detected");
        assert.equal(result.exitCode, 1);
        assert.match(result.message ?? "", /untracked process/);
    });
});

test("runRouterEnsure returns healthy-fallback when launchd is unavailable and the launcher comes up", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        const probeStates: boolean[] = [false, false, true];
        let probeIndex = 0;
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: () => probeStates[probeIndex++] ?? false,
            nextLauncherPids: [8888],
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
            observeListeners: () => observed(probeIndex >= 3 ? [8888] : [])
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "healthy-fallback");
        assert.equal(result.exitCode, 0);
        const pidFile = fs.get(paths.fallbackPidFile);
        assert.ok(pidFile && pidFile.kind === "file" && pidFile.data.trim() === "8888");
    });
});

test("a new fallback cannot claim healthy readiness from another listener", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        let probeIndex = 0;
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: () => ++probeIndex >= 3,
            nextLauncherPids: [8888],
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
            observeListeners: () => observed(probeIndex >= 3 ? [9999] : [])
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "fallback-preserved");
        assert.equal(result.exitCode, 1);
        assert.deepEqual(fs.get(paths.fallbackPidFile), { kind: "file", data: "8888\n" });
    });
});

test("runRouterEnsure reports preserved current ingress distinctly instead of replacing it on failed readiness", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        fs.files.set(paths.fallbackPidFile, { kind: "file", data: "7777" });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false,
            observeCommandLine: () => observed("/usr/local/bin/node /Users/test/.codex/.src-0123456789abcdef/router/ingress-main.ts"),
            observeListeners: () => observed([7777])
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "fallback-preserved");
        assert.equal(result.exitCode, 1);
        assert.match(result.message ?? "", /preserved existing process/);
        assert.deepEqual(fs.get(paths.fallbackPidFile), { kind: "file", data: "7777" });
    });
});

test("runRouterEnsure returns fallback-failed with a log tail when the launcher cannot bind", async () => {
    await withTemporaryHome(async (home) => {
        const fs = new FakeFs();
        const paths = defaultPaths(home);
        const logLines = ["starting launcher", "bind failed: EADDRINUSE"];
        fs.files.set(paths.launcher, { kind: "file", data: "launcher" });
        fs.files.set(paths.fallbackLog, {
            kind: "file",
            data: `${logLines.join("\n")}\n`
        });
        const dependencies = makeDependencies({
            home,
            fake: { calls: [], loaded: false, printOutput: "" },
            fs,
            probeResult: false,
            nextLauncherPids: [8888],
            observeCommandLine: () => observed("/bin/bash /Users/test/.codex/hooks/run-autodev-model-router.sh"),
            observeProcessExists: (pid) => observed(pid !== 8888),
            launcherAppends: logLines
        });
        const result = await runRouterEnsure(dependencies, defaultOptions(home));
        assert.equal(result.status, "fallback-failed");
        assert.equal(result.exitCode, 1);
        assert.match(result.message ?? "", /fallback failed to start/);
        assert.deepEqual(result.logTail, logLines);
    });
});

test("resolveRouterEnsureOptions reads override env vars and falls back to defaults", () => {
    const environment: NodeJS.ProcessEnv = {
        CODEX_HOME: "/srv/codex",
        CODEX_MODEL_ROUTER_HOST: "10.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "4200",
        CODEX_MODEL_ROUTER_RUN_DIR: "/srv/codex/run-x",
        CODEX_MODEL_ROUTER_FALLBACK_LOG: "/srv/codex/run-x/fb.log",
        CODEX_MODEL_ROUTER_FALLBACK_PID_FILE: "/srv/codex/run-x/fb.pid",
        CODEX_MODEL_ROUTER_ENSURE_LOCK: "/srv/codex/run-x/ensure.lock",
        CODEX_MODEL_ROUTER_READY_TIMEOUT_MS: "1234"
    };
    const options = resolveRouterEnsureOptions(environment, 9000);
    assert.equal(options.paths.codexHome, "/srv/codex");
    assert.equal(options.paths.runDir, "/srv/codex/run-x");
    assert.equal(options.paths.launchdRunDir, "/srv/codex/run");
    assert.equal(options.paths.fallbackLog, "/srv/codex/run-x/fb.log");
    assert.equal(options.paths.fallbackPidFile, "/srv/codex/run-x/fb.pid");
    assert.equal(options.paths.ensureLock, "/srv/codex/run-x/ensure.lock");
    assert.equal(options.routerHost, "10.0.0.1");
    assert.equal(options.routerPort, 4200);
    assert.equal(options.readyTimeoutMs, 1234);
    assert.equal(options.myPid, 9000);
});

test("Router client port and readiness timeout use explicit defaults and strict bounds", () => {
    const defaults = resolveRouterEnsureOptions({}, 9000);
    const empty = resolveRouterEnsureOptions(
        {
            CODEX_MODEL_ROUTER_HOST: "",
            CODEX_MODEL_ROUTER_PORT: "",
            CODEX_MODEL_ROUTER_READY_TIMEOUT_MS: ""
        },
        9000
    );
    assert.equal(defaults.routerHost, "127.0.0.1");
    assert.equal(defaults.routerPort, 4100);
    assert.equal(defaults.readyTimeoutMs, 5000);
    assert.equal(empty.routerHost, "127.0.0.1");
    assert.equal(empty.routerPort, 4100);
    assert.equal(empty.readyTimeoutMs, 5000);

    assert.equal(resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_PORT: "1" }, 9000).routerPort, 1);
    assert.equal(resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_PORT: "65535" }, 9000).routerPort, 65_535);
    for (const value of ["0", "65536", "4100abc", "0x1004", "+4100", "4100.5", "4.1e3", " 4100", "4100 "]) {
        assert.throws(() => resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_PORT: value }, 9000), RangeError, value);
    }

    for (const host of ["https://localhost", "localhost:4100", "localhost/health", " badhost"]) {
        assert.throws(() => resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_HOST: host }, 9000), RangeError, host);
    }

    assert.equal(resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_READY_TIMEOUT_MS: "0" }, 9000).readyTimeoutMs, 0);
    assert.equal(resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_READY_TIMEOUT_MS: "2147483647" }, 9000).readyTimeoutMs, 2_147_483_647);
    for (const value of ["5000ms", "1.5", "1e3", "+10", "-1", "2147483648"]) {
        assert.throws(() => resolveRouterEnsureOptions({ CODEX_MODEL_ROUTER_READY_TIMEOUT_MS: value }, 9000), RangeError, value);
    }
});

test("createDefaultRouterEnsureDependencies builds and probes the bracketed IPv6 URL", async () => {
    const options = resolveRouterEnsureOptions(
        {
            CODEX_MODEL_ROUTER_HOST: "[::1]",
            CODEX_MODEL_ROUTER_PORT: "4321"
        },
        9000
    );
    assert.equal(options.routerHost, "::1");

    let requestedUrl = "";
    const fetchMock = mock.method(globalThis, "fetch", async (input: unknown) => {
        requestedUrl = String(input);
        return new Response(null, { status: 204 });
    });
    try {
        const dependencies = createDefaultRouterEnsureDependencies(options);
        assert.equal(await dependencies.probe(), true);
    } finally {
        fetchMock.mock.restore();
    }
    assert.equal(requestedUrl, "http://[::1]:4321/health/liveliness");

    const defaults = defaultOptions("/tmp/x", { routerHost: "10.0.0.5", routerPort: 4321 });
    const dependencies = createDefaultRouterEnsureDependencies(defaults);
    assert.ok(dependencies.launchd instanceof LaunchdClient);
    assert.equal(typeof dependencies.probe, "function");
    assert.equal(typeof dependencies.startLauncher, "function");
    assert.equal(typeof dependencies.setExitHandler, "function");
});

test("createDefaultRouterEnsureDependencies probe returns false when the configured port is unreachable", async () => {
    const options = defaultOptions("/tmp/x", {
        routerHost: "127.0.0.1",
        routerPort: 1
    });
    const dependencies = createDefaultRouterEnsureDependencies(options);
    assert.equal(await dependencies.probe(), false);
});

test("lockDirCleanup removes the pid marker and the lock directory when owned", (t) => {
    const lockDirectory = temporaryDirectory(t, "autodev-cleanup-");
    writeFileSync(join(lockDirectory, "pid"), `${process.pid}\n`);
    chmodSync(lockDirectory, 0o700);
    __testing.lockDirCleanup(lockDirectory, true);
    assert.equal(existsSync(join(lockDirectory, "pid")), false);
    assert.equal(existsSync(lockDirectory), false);
    __testing.lockDirCleanup(lockDirectory, false);
});

const PROBE_WAIT_TEST_HOME = "/tmp/router-ensure-probe-test";

interface ProbeWaitHarness {
    readonly dependencies: RouterEnsureDependencies;
    readonly sleeps: number[];
    readonly probeCount: () => number;
}

/**
A probe wait driven by a fake clock: sleeping advances the clock instead of
waiting, so the backoff schedule is observed without real timers.
*/
function probeWaitHarness(isHealthy: () => boolean): ProbeWaitHarness {
    const sleeps: number[] = [];
    let clock = 0;
    let probes = 0;
    const dependencies = makeDependencies({
        home: PROBE_WAIT_TEST_HOME,
        fake: { calls: [], loaded: false, printOutput: "" },
        fs: new FakeFs(),
        probeResult: () => {
            probes += 1;
            return isHealthy();
        },
        sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
        },
        now: () => clock
    });
    return { dependencies, sleeps, probeCount: () => probes };
}

test("probe wait follows capped backoff until the deadline", async () => {
    const harness = probeWaitHarness(() => false);
    const options = defaultOptions(PROBE_WAIT_TEST_HOME, {
        readyTimeoutMs: 100,
        initialBackoffMs: 10,
        maxBackoffMs: 25
    });
    const ready = await __testing.waitForProbe(harness.dependencies, options);
    assert.equal(ready, false);
    assert.deepEqual(harness.sleeps, [10, 20, 25, 25, 25]);
    assert.equal(harness.probeCount(), 6);
});

test("probe wait checks once and does not sleep when the deadline has passed", async () => {
    const harness = probeWaitHarness(() => false);
    const options = defaultOptions(PROBE_WAIT_TEST_HOME, {
        readyTimeoutMs: 0,
        initialBackoffMs: 10,
        maxBackoffMs: 25
    });
    const ready = await __testing.waitForProbe(harness.dependencies, options);
    assert.equal(ready, false);
    assert.equal(harness.probeCount(), 1);
    assert.deepEqual(harness.sleeps, []);
});

test("probe wait stops after the first healthy response", async () => {
    let answers = 0;
    const harness = probeWaitHarness(() => {
        answers += 1;
        return answers >= 3;
    });
    const options = defaultOptions(PROBE_WAIT_TEST_HOME, {
        readyTimeoutMs: 100,
        initialBackoffMs: 10,
        maxBackoffMs: 25
    });
    const ready = await __testing.waitForProbe(harness.dependencies, options);
    assert.equal(ready, true);
    assert.equal(harness.probeCount(), 3);
    assert.deepEqual(harness.sleeps, [10, 20]);
});

test("createDefaultRouterEnsureDependencies logTail enforces byte and line bounds, UTF-8 boundaries, 40x1KiB partial coverage, and afterByte rotation", () => {
    const replacementCharacter = "\u{FFFD}";
    const directory = mkdtempSync(join(tmpdir(), "autodev-router-ensure-tail-"));
    try {
        const logFile = join(directory, "fallback.log");
        const prefix = `${"🚀".repeat(6000)}\n`;
        const trailingLines = Array.from({ length: 50 }, (_, index) => `line-${index + 1}`);
        writeFileSync(logFile, `${prefix}${trailingLines.join("\n")}\n`, "utf8");

        const dependencies = createDefaultRouterEnsureDependencies(defaultOptions(directory));
        const tail = dependencies.logTail(logFile, 40);
        assert.equal(tail.lines.length, 40);
        assert.equal(tail.lines[0], "line-11");
        assert.equal(tail.lines.at(-1), "line-50");
        assert.equal(tail.coverage.status, "partial");
        assert.ok(tail.coverage.reasons.includes("byte_budget"));
        for (const line of tail.lines) assert.equal(line.includes(replacementCharacter), false);

        // 40 x ~1 KiB lines exceed the 16 KiB cap and surface partial coverage instead of silent loss.
        const fortyKibLog = join(directory, "forty-1kib.log");
        const fortyRows = Array.from({ length: 40 }, (_, index) => `ensure-${String(index + 1).padStart(2, "0")}-${"x".repeat(1024)}`);
        writeFileSync(fortyKibLog, `${fortyRows.join("\n")}\n`, "utf8");
        const partialForty = dependencies.logTail(fortyKibLog, 40);
        assert.equal(partialForty.coverage.status, "partial");
        assert.ok(partialForty.coverage.reasons.includes("byte_budget"));
        assert.ok(partialForty.lines.length > 0 && partialForty.lines.length < 40);
        assert.equal(partialForty.lines.at(-1), fortyRows.at(-1));

        const sizeBefore = Buffer.byteLength(`${prefix}${trailingLines.join("\n")}\n`, "utf8");
        const noNew = dependencies.logTail(logFile, 40, sizeBefore);
        assert.deepEqual(noNew.lines, []);
        assert.equal(noNew.coverage.status, "complete");

        writeFileSync(logFile, "rotated-startup-error\n", "utf8");
        const rotated = dependencies.logTail(logFile, 40, sizeBefore);
        assert.deepEqual(rotated.lines, ["rotated-startup-error"]);
        assert.equal(rotated.coverage.status, "partial");
        assert.deepEqual(rotated.coverage.reasons, ["after_byte_reset"]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
