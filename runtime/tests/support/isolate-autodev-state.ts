/**
Keeps every test run away from the maintainer's live AutoDev/provider state under `$CODEX_HOME`.

The router, opencli, and default workspace repositories persist state beneath
`$CODEX_HOME`, which defaults to `~/.codex` on an operator's machine. Tests
that use those default owners must not chmod or write the operator's live
workspace approvals, playtest targets, or router policy.

Loaded with `--import` by every test script, before any test module, so
each test process gets an isolated AutoDev state home and router state file
unless the test explicitly supplies its own.

The state this module creates belongs to the process that created it, so it
is removed when that process ends, except the module compile cache, which
the processes of one run share and the last of them removes. A test run
leaves the operating system's temporary directory as it found it.
*/
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { enableRuntimeCompileCache } from "../../src/shared/compile-cache.ts";

function canonicalPath(value: string): string {
    try {
        return realpathSync(value);
    } catch {
        return resolve(value);
    }
}

function isWithinOrEqual(root: string, candidate: string): boolean {
    const base = canonicalPath(root);
    const target = canonicalPath(candidate);
    return target === base || target.startsWith(`${base}/`);
}

const liveHome = homedir();
const liveCodexHome = join(liveHome, ".codex");
const liveAutodevHome = join(liveHome, ".autodev");
const isPreserveLiveEnvironment = process.env.AUTODEV_TEST_PRESERVE_STATE === "1";

const isolatedDirectories: string[] = [];

/**
Create a private temporary directory that this process owns and removes.

The directory is the process's own state: nothing outside it may read it, and
nothing outlives the process that made it.
*/
function isolatedDirectory(prefix: string): string {
    const template = join(tmpdir(), prefix);
    const directory = realpathSync(mkdtempSync(template));
    isolatedDirectories.push(directory);
    return directory;
}

/**
Whether a process is still running.

A process that was killed leaves its mark in the compile cache behind, and a
mark whose process is gone is what keeps the cache of a finished run alive.
*/
function isProcessAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

function makeDirectoryTreeWritable(directory: string): void {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(directory, (info.mode & 0o777) | 0o700);
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) makeDirectoryTreeWritable(join(directory, entry.name));
    }
}

process.once("exit", () => {
    for (const directory of [...isolatedDirectories].reverse()) {
        try {
            makeDirectoryTreeWritable(directory);
            rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {
            // A directory a child process still holds open cannot be removed
            // here; it is left for the operating system to reclaim.
        }
    }
    try {
        for (const user of readdirSync(compileCacheUsersDirectory)) {
            if (user !== String(process.pid) && !isProcessAlive(Number(user))) {
                rmSync(join(compileCacheUsersDirectory, user), { force: true });
            }
        }
        rmSync(join(compileCacheUsersDirectory, String(process.pid)), { force: true });
        if (readdirSync(compileCacheUsersDirectory).length === 0) {
            rmSync(compileCacheDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    } catch {
        // The cache of a run whose last process was killed is left for the
        // operating system to reclaim.
    }
});

// Every test process compiles the Runtime's modules again, and the tests
// start processes of their own that compile them again as well. Node can
// keep the compiled form on disk, so the work is done once per run instead
// of once per process.
//
// The runner starts every test file as its own process, and they all
// descend from the same runner, so the runner's process id names the run:
// the cache is shared by every test file of one run and by every process
// those tests start. Each process marks itself in the cache while it runs,
// and the last one to leave takes the cache with it, so a run still leaves
// the operating system's temporary directory as it found it.
const compileCacheDirectory = join(tmpdir(), `autodev-test-compile-cache-${process.ppid}`);
const compileCacheUsersDirectory = join(compileCacheDirectory, "users");
if (process.env.NODE_COMPILE_CACHE === undefined) {
    try {
        mkdirSync(compileCacheUsersDirectory, { recursive: true });
        writeFileSync(join(compileCacheUsersDirectory, String(process.pid)), "");
        process.env.NODE_COMPILE_CACHE = compileCacheDirectory;
    } catch {
        // A cache that cannot be created costs a compilation, never a run.
    }
}
enableRuntimeCompileCache();

if (!isPreserveLiveEnvironment && (!process.env.CODEX_HOME?.trim() || isWithinOrEqual(liveCodexHome, process.env.CODEX_HOME))) {
    process.env.CODEX_HOME = isolatedDirectory("autodev-test-codex-home-");
}

if (
    !isPreserveLiveEnvironment &&
    (!process.env.AUTODEV_HOME?.trim() ||
        isWithinOrEqual(liveAutodevHome, process.env.AUTODEV_HOME) ||
        isWithinOrEqual(liveCodexHome, process.env.AUTODEV_HOME))
) {
    process.env.AUTODEV_HOME = isolatedDirectory("autodev-test-autodev-home-");
}

if (
    !isPreserveLiveEnvironment &&
    (process.env.CODEX_ROUTER_STATE_FILE === undefined || isWithinOrEqual(liveCodexHome, process.env.CODEX_ROUTER_STATE_FILE))
) {
    const routerStateDirectory = isolatedDirectory("autodev-test-router-state-");
    process.env.CODEX_ROUTER_STATE_FILE = join(routerStateDirectory, "codex-router-state.json");
}

// Strip inherited live Runtime identity, listener, socket, control-plane, and
// telemetry variables so tests never run as the invoking agent, bind live
// sockets, alter live journals, or export fixture spans to OpenLIT.
if (!isPreserveLiveEnvironment) {
    const inheritedLiveVariables = [
        "AUTODEV_SESSION_ID",
        "AUTODEV_AGENT_ROLE",
        "AUTODEV_XACPX_ORCHESTRATION_SOCKET",
        "AUTODEV_WORKER_XACPX_SOCKET",
        "AUTODEV_ROUTER_CONTROL_SOCKET",
        "AUTODEV_ROUTER_SHARED_STATE_SOCKET",
        "AUTODEV_ROUTER_WORKER_GENERATION",
        "AUTODEV_CONTROL_API_TOKEN",
        "AUTODEV_CONTROL_API_LISTEN_HOST",
        "AUTODEV_CONTROL_API_LISTEN_PORT",
        "AUTODEV_CONTROL_VIEWERS",
        "AUTODEV_CONTROL_OPERATORS",
        "AUTODEV_OPENLIT_USAGE_TOKEN",
        "AUTODEV_OPENLIT_SECRET_FILE",
        "AUTODEV_MCP_POOL_PORT",
        "AUTODEV_MCP_POOL_TOKEN",
        "AUTODEV_MCP_GATEWAY_URL",
        "CODEX_ROUTER_CONFIG_FILE",
        "CODEX_ROUTER_CODEX_CONFIG_FILE",
        "CODEX_MODEL_ROUTER_HOST",
        "CODEX_MODEL_ROUTER_PORT"
    ];
    for (const name of inheritedLiveVariables) {
        delete process.env[name];
    }
}

for (const name of Object.keys(process.env)) {
    if (name.startsWith("OTEL_EXPORTER_OTLP_")) delete process.env[name];
}

// Keep unit tests isolated from the operator's live macOS Keychain items;
// tests that exercise Keychain integration explicitly opt back in.
if (process.env.AUTODEV_DISABLE_KEYCHAIN === undefined) {
    process.env.AUTODEV_DISABLE_KEYCHAIN = "1";
}
