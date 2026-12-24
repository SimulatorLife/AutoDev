import { z } from "zod";

/**
The scoped native read protocol for the live Router's canonical allocation
view. Both the CLI and MCP must read the owner, never their local singleton.
*/
export const PROVIDER_ROUTING_VIEW_RPC_METHOD = "provider.routing-view" as const;

export const providerRoutingViewRpcRequestSchema = z.object({ coordinatorSession: z.string().trim().min(1) }).strict();
