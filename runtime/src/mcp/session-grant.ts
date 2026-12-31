/**
Gateway session grants: how a local client is admitted to the shared MCP
gateway in whatever directory it was launched, without registering that
directory first.

The Runtime resolves the workspace from trusted launch context (the client's
realpath'd launch directory, never an MCP argument or header), checks it
against the admission policy, and signs a short grant naming that workspace,
the role and the session. The client-side adapter attaches the grant to every
request it relays; the gateway's backend pool verifies it and runs the
request in backends confined to that workspace. A grant is an HMAC over its
claims with the gateway's private admission secret, so a holder can neither
widen its role nor move it to another workspace or session.
*/
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import {
    arePathsOverlapping,
    isPathWithin,
    resolveExistingPhysicalDirectory,
    resolvePathWithExistingAncestor
} from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { autodevHome } from "../shared/autodev-home.ts";
import { issueSignedToken, verifySignedToken } from "../shared/signed-token.ts";

/**
The request metadata key that carries a grant to the gateway.
*/
export const SESSION_GRANT_META_KEY = "autodev/grant";

/**
The platform-supplied conversation identity ChatGPT attaches to requests, in
client-set metadata rather than model-written tool arguments. The exact
refusal for a missing identity is negative admission proof only, never
proof of an admitted request.
*/
export const CHATGPT_CONVERSATION_META_KEY = "openai/session";
export const EXTERNAL_ADMISSION_REFUSAL_CODE = -32_000;
export const EXTERNAL_CONVERSATION_IDENTITY_REQUIRED = `This request requires a platform conversation identity (_meta "${CHATGPT_CONVERSATION_META_KEY}").`;

/**
A signed per-call observation hint carrying the Runtime-selected provider and model.
It stays separate from admission claims and is bound to one exact session grant.
*/
export const MCP_ATTRIBUTION_CONTEXT_META_KEY = "autodev/attribution-context";

const GRANT_VERSION = "v1";
const ATTRIBUTION_CONTEXT_VERSION = "mcp-attribution-v1";
const ATTRIBUTION_VALUE_MAX_LENGTH = 64;
// Long enough for a working session; the adapter renews long before expiry.
export const SESSION_GRANT_TTL_MS = 12 * 60 * 60 * 1000;

const claimsSchema = z
    .object({
        workspace: z.string().refine(path.isAbsolute),
        role: z.string().regex(/^[a-z0-9-]+$/u),
        session: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/u),
        // The session is the Runtime's AutoDev session, which router telemetry
        // also carries; a root client's random session joins no other trace.
        runtimeSession: z.literal(true).optional(),
        parentCoordinator: z.string().min(1).max(1024).optional(),
        expiresAt: z.number().int().positive()
    })
    .strict();
export type SessionGrantClaims = z.infer<typeof claimsSchema>;

/**
A fresh, unguessable session identity. It is hexadecimal because a session ID
that starts with punctuation, as base64url may, is refused wherever sessions are
observed or attributed.
*/
export function newGrantSession(): string {
    return randomBytes(18).toString("hex");
}

export function issueSessionGrant(
    secret: string,
    claims: Omit<SessionGrantClaims, "expiresAt">,
    now: number = Date.now(),
    ttlMs: number = SESSION_GRANT_TTL_MS
): string {
    return issueSignedToken(secret, GRANT_VERSION, claimsSchema, { ...claims, expiresAt: now + ttlMs });
}

/**
The grant's claims, or null for a forged, malformed or expired grant.
*/
export function verifySessionGrant(secret: string, token: unknown, now: number = Date.now()): SessionGrantClaims | null {
    return verifySignedToken(secret, GRANT_VERSION, claimsSchema, token, now);
}

const attributionContextSchema = z
    .object({
        grantDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        workspace: z.string().refine(path.isAbsolute),
        role: z.string().regex(/^[a-z0-9-]+$/u),
        session: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/u),
        provider: z.string().min(1).max(ATTRIBUTION_VALUE_MAX_LENGTH).optional(),
        model: z.string().min(1).max(ATTRIBUTION_VALUE_MAX_LENGTH).optional(),
        expiresAt: z.number().int().positive()
    })
    .strict()
    .refine((claims) => claims.provider !== undefined || claims.model !== undefined);
export type SessionAttributionContextClaims = z.infer<typeof attributionContextSchema>;

function digestGrant(grant: string): string {
    return createHash("sha256").update(grant).digest("hex");
}

/**
Issue provider/model observation context for a Runtime-owned session grant.
The signed context is bound to the exact grant and expires with it.
*/
export function issueSessionAttributionContext(
    secret: string,
    grantToken: string,
    context: { readonly provider?: string | null; readonly model?: string | null }
): string | null {
    const grant = verifySessionGrant(secret, grantToken);
    if (!grant || grant.runtimeSession !== true) return null;
    const provider = typeof context.provider === "string" ? context.provider.trim() : "";
    const model = typeof context.model === "string" ? context.model.trim() : "";
    const isInvalidProvider = context.provider != null && (provider.length === 0 || provider.length > ATTRIBUTION_VALUE_MAX_LENGTH);
    const isInvalidModel = context.model != null && (model.length === 0 || model.length > ATTRIBUTION_VALUE_MAX_LENGTH);
    if (isInvalidProvider || isInvalidModel) return null;
    if (!provider && !model) return null;
    return issueSignedToken(secret, ATTRIBUTION_CONTEXT_VERSION, attributionContextSchema, {
        grantDigest: digestGrant(grantToken),
        workspace: grant.workspace,
        role: grant.role,
        session: grant.session,
        ...(provider && { provider }),
        ...(model && { model }),
        expiresAt: grant.expiresAt
    });
}

/**
Return signed Runtime-owned observation facts only when they match the exact
verified grant carried by the same request.
*/
export function verifySessionAttributionContext(
    secret: string,
    token: unknown,
    grantToken: unknown,
    now: number = Date.now()
): SessionAttributionContextClaims | null {
    if (typeof grantToken !== "string") return null;
    const grant = verifySessionGrant(secret, grantToken, now);
    if (!grant || grant.runtimeSession !== true) return null;
    const context = verifySignedToken(secret, ATTRIBUTION_CONTEXT_VERSION, attributionContextSchema, token, now);
    if (
        !context ||
        context.grantDigest !== digestGrant(grantToken) ||
        context.workspace !== grant.workspace ||
        context.role !== grant.role ||
        context.session !== grant.session ||
        context.expiresAt !== grant.expiresAt
    ) {
        return null;
    }
    return context;
}

/**
Return the host directories that never qualify as project workspaces. These
boundaries are shared by local and hosted admissions.
*/
export function workspaceAdmissionBoundaries(
    home: string,
    codexHome: string,
    environment: NodeJS.ProcessEnv = process.env
): { readonly home: string; readonly configuration: readonly string[] } {
    const homeEnvironment = { ...environment, HOME: home, CODEX_HOME: codexHome };
    return {
        home,
        configuration: [
            codexHome,
            autodevHome(homeEnvironment, home),
            ...[
                ".ssh",
                ".aws",
                ".gnupg",
                ".kube",
                ".docker",
                ".config",
                "Library",
                ".agents",
                ".claude",
                ".gemini",
                ".minimax",
                ".copilot",
                ".github-copilot-cli"
            ].map((name) => path.join(home, name))
        ]
    };
}

/**
Resolve a launch directory into an admissible workspace, or explain why it is
refused. Any directory is admissible except the home directory and its
ancestors (which would grant blanket access to the user's files) and anything
overlapping protected host directories.
*/
export function admitWorkspace(
    launchDirectory: string,
    protectedRoots: { home: string; configuration: readonly string[] }
): { workspace: string } | { refused: string } {
    if (!path.isAbsolute(launchDirectory)) return { refused: "The launch directory is not absolute." };
    let workspace: string;
    try {
        workspace = resolveExistingPhysicalDirectory(launchDirectory);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
            return { refused: "The launch directory is not a directory." };
        }
        return { refused: "The launch directory does not exist." };
    }
    let home: string;
    let config: string[];
    try {
        home = resolveExistingPhysicalDirectory(protectedRoots.home);
        config = protectedRoots.configuration.map(resolvePathWithExistingAncestor);
    } catch {
        return { refused: "Protected workspace boundaries could not be resolved." };
    }
    if (isPathWithin(workspace, home))
        return {
            refused: "The home directory and its ancestors are never a workspace; start the client inside a project directory."
        };
    for (const root of config) {
        if (arePathsOverlapping(workspace, root))
            return {
                refused: "Protected host directories are never a workspace."
            };
    }
    return { workspace };
}
