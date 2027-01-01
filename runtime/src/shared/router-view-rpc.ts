import { z } from "zod";

/**
The scoped read protocol for views only the live Router holds: its allocation
verdicts, and its lifecycle, concurrency and live sessions. The CLI and MCP
must read the owner, never the singletons of their own process.
*/
export const PROVIDER_ROUTING_VIEW_RPC_METHOD = "provider.routing-view" as const;
export const RUNTIME_STATUS_RPC_METHOD = "runtime.status" as const;

export const routerViewRpcRequestSchema = z.object({ coordinatorSession: z.string().trim().min(1) }).strict();
