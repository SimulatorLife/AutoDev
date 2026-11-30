import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  connect as connectUnixSocket,
  createServer,
  type Socket
} from "node:net";
import { homedir } from "node:os";
import path from "node:path";

import { listenOnOwnedUnixSocket } from "../shared/unix-socket-ownership.ts";
import { orchestrationCoordinatorSession } from "../shared/xacpx-coordinator-session.ts";
import {
  type GenerationRequestAdmission,
  SESSION_AFFINITY_UNAVAILABLE,
  type SessionAffinityFailure,
  SESSION_GENERATION_LOST
} from "./ingress.ts";

const MAX_RPC_LINE_BYTES = 1_048_576;
const UNIX_SOCKET_MAX_BYTES = 96;

type AdmitXacpxRequest = (
  coordinatorSession: string | null,
  isClosingSession: boolean
) => GenerationRequestAdmission | SessionAffinityFailure | null;

interface RpcEnvelope {
  id: string;
  method?: string;
  params?: Record<string, unknown>;
}

/**
Resolve the public XACPX orchestration Unix socket path without importing
heavy XACPX session manager modules into the lightweight ingress supervisor.
*/
export function resolvePublicXacpxSocketPath(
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
  const digest = createHash("sha256")
    .update(preferred)
    .digest("hex")
    .slice(0, 16);
  return path.join("/tmp", `autodev-xacpx-${digest}.sock`);
}

function writeRpcError(
  socket: Socket,
  id: string,
  code: string,
  message: string
): void {
  if (socket.destroyed) return;
  socket.write(
    `${JSON.stringify({ id, ok: false, error: { code, message } })}\n`
  );
}

/**
Single-owner Unix socket router for XACPX orchestration IPC (`xacpx-orchestration.sock`).
Keeps one public socket open across worker generation cutovers while pinning
each `coordinatorSession` to the worker generation that holds its in-memory
coordinator/task/session state.
*/
export class XacpxOrchestrationSocketRouter {
  private closeSocket: (() => Promise<void>) | null = null;
  readonly socketPath: string;
  private readonly workerSockets = new Map<string, string>();
  private readonly upstreamSockets = new Set<Socket>();
  private readonly admitRequest: AdmitXacpxRequest;
  private readonly onCoordinatorClosed:
    | ((coordinatorSession: string, generationId: string) => void)
    | undefined;

  constructor(
    socketPath: string,
    admitRequest: AdmitXacpxRequest,
    onCoordinatorClosed?: (
      coordinatorSession: string,
      generationId: string
    ) => void
  ) {
    this.socketPath = socketPath;
    this.admitRequest = admitRequest;
    this.onCoordinatorClosed = onCoordinatorClosed;
  }

  registerGeneration(generationId: string, workerSocketPath: string): void {
    this.workerSockets.set(generationId, workerSocketPath);
  }

  unregisterGeneration(generationId: string): void {
    this.workerSockets.delete(generationId);
  }

  private forwardLine(line: string, clientSocket: Socket): void {
    let parsed: RpcEnvelope;
    try {
      const candidate: unknown = JSON.parse(line);
      if (
        !candidate ||
        typeof candidate !== "object" ||
        typeof (candidate as { id?: unknown }).id !== "string"
      ) {
        return;
      }
      parsed = candidate as RpcEnvelope;
    } catch {
      return;
    }

    const coordinatorSession = orchestrationCoordinatorSession(
      parsed.method,
      parsed.params
    );
    const isCloseMethod =
      parsed.method === "coordinator.close" ||
      parsed.method === "coordinator.unregister_external";
    const admission = this.admitRequest(coordinatorSession, isCloseMethod);
    if (admission === SESSION_GENERATION_LOST) {
      writeRpcError(
        clientSocket,
        parsed.id,
        "ORCHESTRATION_SESSION_GENERATION_LOST",
        "The Router worker that owned this XACPX coordinator is gone."
      );
      return;
    }
    if (admission === SESSION_AFFINITY_UNAVAILABLE) {
      writeRpcError(
        clientSocket,
        parsed.id,
        "ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE",
        "The Router could not record the coordinator's session ownership."
      );
      return;
    }
    const workerSocket = admission && this.workerSockets.get(admission.generationId);
    if (!admission || !workerSocket) {
      admission?.finish();
      writeRpcError(
        clientSocket,
        parsed.id,
        "ORCHESTRATION_UNAVAILABLE",
        "No live router worker generation is available for XACPX orchestration."
      );
      return;
    }

    const upstream = connectUnixSocket(workerSocket);
    this.upstreamSockets.add(upstream);
    let hasSettled = false;
    let wasForwarded = false;
    let buffer = "";

    const finish = () => {
      hasSettled = true;
      admission.signal.removeEventListener("abort", fail);
      this.upstreamSockets.delete(upstream);
      upstream.destroy();
      admission.finish();
    };

    const fail = () => {
      if (hasSettled) return;
      finish();
      writeRpcError(
        clientSocket,
        parsed.id,
        wasForwarded
          ? "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN"
          : "ORCHESTRATION_UNAVAILABLE",
        wasForwarded
          ? "The XACPX worker did not reply. The request may have executed."
          : "The XACPX worker was unavailable before the request was sent."
      );
    };

    admission.signal.addEventListener("abort", fail, { once: true });
    upstream.once("connect", () => {
      wasForwarded = true;
      upstream.write(`${line}\n`);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (hasSettled) return;
      buffer += chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) return;
      const responseLine = buffer.slice(0, newlineIndex).trim();
      if (!responseLine) {
        fail();
        return;
      }
      if (isCloseMethod && coordinatorSession) {
        let acknowledged = false;
        try {
          const reply = JSON.parse(responseLine) as {
            id?: unknown;
            ok?: unknown;
          };
          acknowledged = reply?.id === parsed.id && reply.ok === true;
        } catch {
          // Leave pin intact if response was malformed.
        }
        if (acknowledged) {
          try {
            this.onCoordinatorClosed?.(coordinatorSession, admission.generationId);
          } catch {
            finish();
            writeRpcError(
              clientSocket,
              parsed.id,
              "ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE",
              "The Router could not record the coordinator's close."
            );
            return;
          }
        }
      }
      if (!clientSocket.destroyed) {
        clientSocket.write(`${responseLine}\n`);
      }
      finish();
    });
    // A client disconnect cannot determine whether its request ran.
    // Retain the worker admission until the upstream settles or expires.
    upstream.once("error", fail);
    upstream.once("close", fail);
  }

  async listen(): Promise<void> {
    if (this.closeSocket) return;
    mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    const server = createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        if (Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
          buffer = "";
          socket.destroy();
          return;
        }
        while (true) {
          const newlineIndex = buffer.indexOf("\n");
          if (newlineIndex === -1) break;
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            this.forwardLine(line, socket);
          }
        }
      });
    });
    this.closeSocket = await listenOnOwnedUnixSocket(server, this.socketPath);
  }

  async close(): Promise<void> {
    const closeSocket = this.closeSocket;
    if (!closeSocket) return;
    this.closeSocket = null;
    this.workerSockets.clear();
    for (const upstream of this.upstreamSockets) upstream.destroy();
    await closeSocket();
  }
}
