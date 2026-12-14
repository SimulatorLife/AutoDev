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
is removed when that process ends. A test run leaves the operating system's
temporary directory as it found it.
*/
import { chmodSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
});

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

// Strip inherited live Runtime listener, socket, control-plane, and telemetry
// variables so running tests inside an operator or agent session never binds
// live sockets, alters live journals, or exports fixture spans to OpenLIT.
if (!isPreserveLiveEnvironment) {
    const inheritedLiveVariables = [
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
