/**
The canonical delegation execution context: who admitted a delegation, under
which goal incarnation, and as which operation.

The shared MCP gateway captures it once, at trusted admission of an
`xacpx__delegate_request`, `xacpx__delegate_batch` or `xacpx__peer_delegate`
call (including a native MCP Tasks creation), from authenticated facts only -- the verified grant or
external workspace binding, the gateway-owned coordinator identity and the
goal store's current incarnation. It signs the context with the gateway's
private admission secret and attaches it as request `_meta`, after removing
any caller-supplied value under the same key. The XACPX MCP frontend forwards
it unchanged to `delegate.request` or `peer.delegate`, where the Router
verifies it against the registered coordinator and the delegated workspace,
and persists the resulting provenance on the task or peer record in the same
journal write that admits it, before any worker turn is dispatched.

Provenance is immutable attribution: the goal incarnation (`goal.id`) and the
goal-store revision the delegation was admitted under. It never carries the
mutable goal state, and it never grants a tool, workspace, role or privilege.
Every new `delegate.request` and `peer.delegate` admission requires a valid
gateway-signed context; only historical legacy journal records lack provenance
and are reported as unattributed, never inferred.
*/
import path from "node:path";

import { z } from "zod";

import { issueSignedToken, verifySignedToken } from "./signed-token.ts";

export const EXECUTION_CONTEXT_META_KEY = "autodev/execution-context";
const EXECUTION_CONTEXT_VERSION = "ctx1";
/**
Long enough to cover the frontend's own Router request timeout; a delegation
admitted after its context expired is refused, not left unattributed.
*/
const EXECUTION_CONTEXT_TTL_MS = 5 * 60_000;
/**
One operation may admit at most this many tasks (a `delegate_batch`).
*/
export const MAX_DELEGATION_OPERATION_TASKS = 64;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);

const goalIncarnationSchema = z.strictObject({
    id: z.uuid(),
    revision: z.number().int().nonnegative().safe()
});
export type GoalIncarnation = z.infer<typeof goalIncarnationSchema>;

const delegationContextClaimsSchema = z.strictObject({
    operationId: z.uuid(),
    coordinatorSession: z.string().min(1).max(1024),
    workspace: z.string().refine((value) => path.isAbsolute(value)),
    // Digest of the authenticated ChatGPT conversation; null for a local client.
    conversation: digestSchema.nullable(),
    // null: admitted with no active goal (confirmed absence).
    goal: goalIncarnationSchema.nullable(),
    expiresAt: z.number().int().positive()
});
export type DelegationContextClaims = z.infer<typeof delegationContextClaimsSchema>;

/**
The provenance a task record carries once its delegation was admitted under a
verified context.
*/
export const xacpxTaskProvenanceSchema = z.strictObject({
    operationId: z.uuid(),
    operationIndex: z
        .number()
        .int()
        .min(0)
        .max(MAX_DELEGATION_OPERATION_TASKS - 1),
    admittedAt: z.iso.datetime(),
    conversation: digestSchema.nullable(),
    goal: goalIncarnationSchema.nullable()
});
export type XacpxTaskProvenance = z.infer<typeof xacpxTaskProvenanceSchema>;

export function issueDelegationContext(secret: string, claims: Omit<DelegationContextClaims, "expiresAt">, now: number = Date.now()): string {
    return issueSignedToken(secret, EXECUTION_CONTEXT_VERSION, delegationContextClaimsSchema, {
        ...claims,
        expiresAt: now + EXECUTION_CONTEXT_TTL_MS
    });
}

export function verifyDelegationContext(secret: string, token: unknown, now: number = Date.now()): DelegationContextClaims | null {
    return verifySignedToken(secret, EXECUTION_CONTEXT_VERSION, delegationContextClaimsSchema, token, now);
}

/**
How a task relates to one goal incarnation, from its persisted provenance only.
*/
export type TaskGoalAttribution = "associated" | "other_goal" | "no_goal" | "unattributed";

export function taskGoalAttribution(task: { readonly provenance?: XacpxTaskProvenance | undefined }, goalId: string): TaskGoalAttribution {
    if (!task.provenance) return "unattributed";
    if (!task.provenance.goal) return "no_goal";
    return task.provenance.goal.id === goalId ? "associated" : "other_goal";
}
