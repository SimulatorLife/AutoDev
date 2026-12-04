import { realpathSync, rmSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

import { findRuntimePackageVersion } from "../shared/executables.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../shared/short-temporary-directory.ts";

/**
The ACP adapters the Runtime installs, as XACPX names them.

XACPX keeps its own catalogue of the adapter versions it will launch, and its
catalogue names the versions it shipped with. The Runtime's manifest owns the
versions AutoDev runs, so it hands XACPX the versions it has installed instead
of letting the two drift: the Runtime launches these adapters itself for a
provider turn, and XACPX launches the same ones for a delegated turn, and
those two must be the same adapter build.
*/
const XACPX_ADAPTER_PACKAGES = {
    claude: "@agentclientprotocol/claude-agent-acp",
    codex: "@agentclientprotocol/codex-acp"
} as const;

/**
The installed version of every ACP adapter, as XACPX's catalogue names them.

A missing adapter is a failed launch, not a silent fall back to XACPX's own
default: the Runtime would then run one adapter version and XACPX another.
*/
function installedAdapterVersions(): Record<string, string> {
    const versions: Record<string, string> = {};
    for (const [id, packageName] of Object.entries(XACPX_ADAPTER_PACKAGES)) {
        const version = findRuntimePackageVersion(packageName);
        if (!version) throw new Error(`Runtime dependency ${packageName} is not installed; reinstall AutoDev.`);
        versions[id] = version;
    }
    return versions;
}

/**
The native XACPX MCP client is a projection of the Router's authority, not
a second daemon. Give each launcher one immutable workspace/role catalogue
and its own empty vendor state. Shared read-modify-write files can lose
workspace registrations between simultaneous launches; old vendor sessions
can also conflict with a Router-owned coordinator identity.
*/
export async function withXacpxLaunchEnvironment<T>(
    workspace: string,
    environment: NodeJS.ProcessEnv,
    delegatedRoles: readonly string[],
    run: (environment: NodeJS.ProcessEnv) => T | Promise<T>
): Promise<T> {
    const physicalWorkspace = realpathSync(workspace);
    const directory = createShortTemporaryDirectory("adxc-", DAEMON_SOCKET_RESERVED_BYTES);
    try {
        const config = path.join(directory, "config.json");
        const state = path.join(directory, "state.json");
        const agents = Object.fromEntries(delegatedRoles.map((role) => [role, { driver: "codex" }]));
        // The vendor CLI uses the workspace key for coordinator registration.
        // Use the canonical absolute path, not an alias that loses confinement.
        // The file lands in a directory mkdtemp just created, so it cannot exist
        // yet; writing it atomically keeps a reader from seeing a partial JSON.
        atomicWriteSync(
            config,
            JSON.stringify(
                {
                    transport: {
                        type: "acpx-bridge",
                        adapterVersions: installedAdapterVersions()
                    },
                    channel: { type: "weixin", replyMode: "verbose" },
                    agents,
                    workspaces: { [physicalWorkspace]: { cwd: physicalWorkspace } }
                },
                null,
                2
            ) + "\n",
            { mode: 0o600 }
        );
        return await run({
            ...environment,
            AUTODEV_XACPX_WORKSPACE: physicalWorkspace,
            XACPX_CONFIG: config,
            XACPX_STATE: state
        });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}
