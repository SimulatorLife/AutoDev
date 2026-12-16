import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

/**
The sentinel a process uses to declare that it serves no XACPX orchestration
socket of its own.

It is a statement about ownership, never a path: a process that reads it must
not hand it to a client as the endpoint to connect to.
*/
const XACPX_SOCKET_DISABLED = "none";

const UNIX_SOCKET_MAX_BYTES = 96;
const WINDOWS_PIPE_ROOT = "\\\\.\\pipe\\";

/**
A configured socket path, or `null` when the value is absent or is the
ownership sentinel.
*/
function configuredSocketPath(value: string | undefined): string | null {
    const trimmed = value?.trim();
    return trimmed && trimmed !== XACPX_SOCKET_DISABLED ? trimmed : null;
}

function defaultXacpxSocketPath(codexHome: string | undefined, environment: NodeJS.ProcessEnv): string {
    const home = environment.HOME?.trim() || homedir();
    const base = codexHome?.trim() || environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const preferred = path.join(base, "run", "xacpx-orchestration.sock");
    if (Buffer.byteLength(preferred, "utf8") <= UNIX_SOCKET_MAX_BYTES) {
        return preferred;
    }
    // macOS sockaddr_un.sun_path is limited to 104 bytes; fall back to a
    // deterministic short socket path in /tmp so long CODEX_HOME paths work.
    const digest = createHash("sha256").update(preferred).digest("hex").slice(0, 16);
    return path.join("/tmp", `autodev-xacpx-${digest}.sock`);
}

/**
Return whether an endpoint uses the Windows named-pipe namespace.
*/
export function isWindowsNamedPipePath(socketPath: string, platform: NodeJS.Platform = process.platform): boolean {
    if (platform !== "win32") return false;
    const normalized = socketPath.toLowerCase();
    return normalized.startsWith(WINDOWS_PIPE_ROOT) || normalized.startsWith("\\\\?\\pipe\\");
}

/**
Resolve a Router generation's XACPX endpoint.

Unix keeps its per-generation socket beside the ingress control socket.
Windows retains a filesystem path; the managed ingress control plane depends
on Unix socket ownership and is not qualified on Windows.
*/
export function resolveXacpxWorkerSocketPath(controlSocketPath: string, generationId: string, platform: NodeJS.Platform = process.platform): string {
    const pathApi = platform === "win32" ? path.win32 : path;
    return pathApi.join(pathApi.dirname(controlSocketPath), `xacpx-${generationId}.sock`);
}

/**
The public XACPX orchestration endpoint, whoever serves it.

The ingress supervisor keeps this one socket open across generation cutovers
and pins each coordinator session to the worker generation that holds its
state. Every process that is not itself an XACPX server speaks to the
orchestration over this endpoint.
*/
export function resolveXacpxPublicSocketPath(codexHome?: string, environment: NodeJS.ProcessEnv = process.env): string {
    return (
        configuredSocketPath(environment.XACPX_ORCHESTRATION_SOCKET) ??
        configuredSocketPath(environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET) ??
        defaultXacpxSocketPath(codexHome, environment)
    );
}

/**
The XACPX orchestration endpoint this process must use.

A Router generation worker serves the orchestration manager on its own private
socket and owns that manager's state, so its own calls go to that socket. The
public endpoint routes a request by coordinator affinity and may answer it
from another generation, which would report that generation's state instead of
the caller's own.

An assigned worker socket takes precedence over inherited public endpoint overrides.
Every other process uses the public endpoint.
*/
export function resolveXacpxOrchestrationSocketPath(codexHome?: string, environment: NodeJS.ProcessEnv = process.env): string {
    return (
        configuredSocketPath(environment.AUTODEV_WORKER_XACPX_SOCKET) ??
        configuredSocketPath(environment.XACPX_ORCHESTRATION_SOCKET) ??
        configuredSocketPath(environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET) ??
        defaultXacpxSocketPath(codexHome, environment)
    );
}
