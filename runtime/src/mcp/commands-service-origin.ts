/**
The private Commands service capability names an independently verifiable
gateway origin. Source grants stay inside this authenticated transport;
neither their contents nor derived session credentials enter MCP metadata.
*/
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";

import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { autodevHome } from "../shared/autodev-home.ts";
import { hasRoleContract } from "../shared/execution-contract.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import { createExternalProjectPolicy, type ExternalProjectPolicyContext } from "./external-project-policy.ts";
import { resolveCurrentExternalWorkspace } from "./external-workspace-state.ts";
import { admitWorkspace, verifySessionGrant } from "./session-grant.ts";

export const commandsServiceOriginSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("local"), grant: z.string().min(1).max(4096) }),
    z.strictObject({
        kind: z.literal("external"),
        conversationKey: z.string().refine(isChatgptConversationDigest),
        session: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/u)
    }),
    z.strictObject({ kind: z.literal("discovery"), nonce: z.string().uuid() })
]);
export type CommandsServiceOrigin = z.infer<typeof commandsServiceOriginSchema>;

const DISCOVERY_LIFETIME_MS = 60_000;

interface OriginScope {
    readonly role: string;
    readonly workspace: string;
    readonly expiresAt: number;
    readonly origin: CommandsServiceOrigin;
}

export interface CommandsServiceOriginAuthority {
    sessionFor(scope: OriginScope, now: number): string | null;
}

export interface CommandsServiceOriginContext extends ExternalProjectPolicyContext {
    readonly catalogueWorkspace: string;
}

/**
Construct both issuer and service checks from trusted Runtime paths, never
from a request's workspace policy, home, or caller-provided verification.
Local source grants are independently MAC/expiry checked on every use.
External proofs follow the current durable binding, without renewing it.
*/
export function createCommandsServiceOriginAuthority(context: CommandsServiceOriginContext): CommandsServiceOriginAuthority {
    if (![context.home, context.codexHome, context.repositoryRoot, context.catalogueWorkspace].every(path.isAbsolute))
        throw new Error("Commands service origin requires trusted absolute Runtime paths.");
    const catalogueWorkspace = realpathSync(context.catalogueWorkspace);
    const selection = { ...context, policy: createExternalProjectPolicy(context) };
    const protectedRoots = {
        home: context.home,
        configuration: [context.codexHome, autodevHome({ ...process.env, HOME: context.home, CODEX_HOME: context.codexHome }, context.home)]
    };
    return {
        sessionFor({ role, workspace, expiresAt, origin }, now) {
            if (!hasRoleContract(role) || expiresAt <= now) return null;
            try {
                const admitted = admitWorkspace(workspace, protectedRoots);
                if (!("workspace" in admitted) || admitted.workspace !== workspace) return null;
                const admission = readLocalAdmission(context.codexHome);
                if (!admission) return null;
                let identity: readonly string[];
                if (origin.kind === "discovery") {
                    if (workspace !== catalogueWorkspace || expiresAt - now > DISCOVERY_LIFETIME_MS) return null;
                    identity = [origin.kind, origin.nonce];
                } else {
                    const source =
                        origin.kind === "local"
                            ? verifySessionGrant(admission.secret, origin.grant, now)
                            : resolveCurrentExternalWorkspace(selection, admission.secret, { conversationKey: origin.conversationKey, role, now })
                                  ?.claims;
                    if (!source || source.role !== role || source.workspace !== workspace || source.expiresAt < expiresAt) return null;
                    if (origin.kind === "external" && source.session !== origin.session) return null;
                    identity = origin.kind === "local" ? [origin.kind, source.session] : [origin.kind, origin.conversationKey, source.session];
                }
                return createHash("sha256")
                    .update(JSON.stringify([role, workspace, ...identity]))
                    .digest("hex");
            } catch {
                return null;
            }
        }
    };
}
