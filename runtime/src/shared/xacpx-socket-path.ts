import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

/** Single public endpoint resolver shared by the Router and gateway. */
const UNIX_SOCKET_MAX_BYTES = 96;

export function resolveXacpxOrchestrationSocketPath(
  codexHome?: string,
  environment: NodeJS.ProcessEnv = process.env
): string {
  const explicit =
    environment.XACPX_ORCHESTRATION_SOCKET?.trim() ||
    environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET?.trim();
  if (explicit) return explicit;
  const home = environment.HOME?.trim() || homedir();
  const base =
    codexHome?.trim() ||
    environment.CODEX_HOME?.trim() ||
    path.join(home, ".codex");
  const preferred = path.join(base, "run", "xacpx-orchestration.sock");
  if (Buffer.byteLength(preferred, "utf8") <= UNIX_SOCKET_MAX_BYTES) {
    return preferred;
  }
  // macOS sockaddr_un.sun_path is limited to 104 bytes; fall back to a
  // deterministic short socket path in /tmp so long CODEX_HOME paths work.
  const digest = createHash("sha256")
    .update(preferred)
    .digest("hex")
    .slice(0, 16);
  return path.join("/tmp", `autodev-xacpx-${digest}.sock`);
}
