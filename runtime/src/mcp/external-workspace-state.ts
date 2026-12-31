/**
The workspace each external (ChatGPT) conversation selected, and every
transition over that selection.

A conversation selects an eligible project; the gateway signs the grant its
calls then run under, renews it in place while the project stays eligible, and
ends it when the conversation changes workspace. The gateway and the Runtime
services that check an owner share this one private store.
*/
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import path from "node:path";

import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { mcpGatewayDirectory, readLocalAdmission } from "../shared/local-admission.ts";
import { assertPrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import type { ExternalProjectPolicy } from "./external-project-policy.ts";
import { issueSessionGrant, newGrantSession, SESSION_GRANT_TTL_MS, type SessionGrantClaims, verifySessionGrant } from "./session-grant.ts";

const EXTERNAL_WORKSPACES_FILENAME = "external-workspaces.json";
const MAX_BINDINGS = 256;
const MAX_ENDED_BINDINGS = 1024;

const bindingIdentityShape = {
    bindingId: z.string().uuid(),
    conversationKey: z.string().refine(isChatgptConversationDigest, "Invalid conversation digest"),
    role: z.string().regex(/^[a-z0-9-]+$/u),
    workspace: z.string().refine(path.isAbsolute),
    workspaceLabel: z.string().min(1).max(128),
    session: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/u),
    admittedAt: z.iso.datetime()
};

const externalWorkspaceBindingSchema = z.object({
    ...bindingIdentityShape,
    grant: z.string().min(1).max(4096),
    expiresAt: z.iso.datetime()
});

type StoredExternalWorkspaceBinding = z.infer<typeof externalWorkspaceBindingSchema>;

/**
A conversation's selected workspace, without the signed grant itself.
*/
export type ExternalWorkspaceBinding = Omit<StoredExternalWorkspaceBinding, "grant">;

const endedBindingSchema = z.object({ ...bindingIdentityShape, endedAt: z.iso.datetime() });

const externalWorkspacesStoreSchema = z.object({
    version: z.literal(1),
    bindings: z.array(externalWorkspaceBindingSchema),
    // Ended selections, so evidence recorded under an earlier session still
    // joins its conversation.
    history: z.array(endedBindingSchema)
});

export type ExternalWorkspaceState = Readonly<z.infer<typeof externalWorkspacesStoreSchema>>;

/**
Who is asking: the gateway's own authenticated conversation and role.
*/
interface ConversationRole {
    readonly conversationKey: string;
    readonly role: string;
}

/**
Selection is not authorization. Only the gateway passes its authenticated
conversation identity, role and standing policy to these operations.
*/
export interface ExternalSelectionContext {
    readonly codexHome: string;
    readonly policy: ExternalProjectPolicy;
}

function externalWorkspacesFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), EXTERNAL_WORKSPACES_FILENAME);
}

function externalWorkspacesLock(codexHome: string): string {
    return externalWorkspacesFile(codexHome) + ".lock";
}

function withoutGrant({ grant: _grant, ...binding }: StoredExternalWorkspaceBinding): ExternalWorkspaceBinding {
    return binding;
}

function endBinding(state: ExternalWorkspaceState, ended: StoredExternalWorkspaceBinding, endedAt: string): ExternalWorkspaceState {
    const { expiresAt: _expiresAt, ...identity } = withoutGrant(ended);
    return {
        ...state,
        bindings: state.bindings.filter((entry) => entry.bindingId !== ended.bindingId),
        history: [...state.history, { ...identity, endedAt }].slice(-MAX_ENDED_BINDINGS)
    };
}

/**
Read the private store. It is empty before the first selection, and throws when
it cannot be verified as private or does not parse.
*/
export function readExternalWorkspaceState(codexHome: string): ExternalWorkspaceState {
    let raw: string;
    try {
        assertPrivateDirectory(mcpGatewayDirectory(codexHome));
        raw = privateRead(externalWorkspacesFile(codexHome));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new Error("The external workspace store failed private file verification.", { cause: error });
        }
        raw = "";
    }
    if (!raw) return { version: 1, bindings: [], history: [] };
    try {
        return externalWorkspacesStoreSchema.parse(JSON.parse(raw));
    } catch (error) {
        throw new Error("The external workspace store is unreadable or invalid.", { cause: error });
    }
}

function writeExternalWorkspaceState(codexHome: string, state: ExternalWorkspaceState): void {
    privateWrite(externalWorkspacesFile(codexHome), JSON.stringify(externalWorkspacesStoreSchema.parse(state), null, 2) + "\n");
}

/**
Serialize the complete read/validate/write transaction across processes.
Contention fails closed rather than blocking the gateway event loop. Never
steal an abandoned lock based on its age; an operator may remove the empty
lock directory only after all writers have been stopped.
*/
function withStoreWriteLock<T>(codexHome: string, action: () => T): T {
    const lock = externalWorkspacesLock(codexHome);
    assertPrivateDirectory(mcpGatewayDirectory(codexHome));
    try {
        mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new Error("Another workspace selection is being saved, or its writer lock is unsettled; retry.", { cause: error });
        }
        throw error;
    }
    try {
        return action();
    } finally {
        rmdirSync(lock);
    }
}

function isWriterUnsettled(codexHome: string): boolean {
    try {
        lstatSync(externalWorkspacesLock(codexHome));
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
}

function bindingFor(state: ExternalWorkspaceState, { conversationKey, role }: ConversationRole): StoredExternalWorkspaceBinding | undefined {
    return state.bindings.find((entry) => entry.conversationKey === conversationKey && entry.role === role);
}

function gatewaySecret(codexHome: string): string {
    const admission = readLocalAdmission(codexHome);
    if (!admission) throw new Error("The AutoDev MCP gateway admission files are not installed; run `pnpm run install:autodev`.");
    return admission.secret;
}

/**
The claims a binding's own grant signs, or null when the grant is not this
binding's or was not valid at `now`.
*/
function grantClaims(secret: string, binding: StoredExternalWorkspaceBinding, now: number): SessionGrantClaims | null {
    const claims = verifySessionGrant(secret, binding.grant, now);
    return claims?.workspace === binding.workspace &&
        claims.role === binding.role &&
        claims.session === binding.session &&
        claims.expiresAt === Date.parse(binding.expiresAt)
        ? claims
        : null;
}

/**
The grant a conversation currently holds, or null when it selected no
workspace, its grant expired or does not verify, or its workspace moved.
*/
export function resolveExternalWorkspaceGrant(
    codexHome: string,
    secret: string,
    options: ConversationRole & { readonly now?: number }
): { readonly binding: ExternalWorkspaceBinding; readonly claims: SessionGrantClaims } | null {
    try {
        // A workspace change in progress must not run on the scope it is leaving.
        if (isWriterUnsettled(codexHome)) return null;
        const binding = bindingFor(readExternalWorkspaceState(codexHome), options);
        const claims = binding && grantClaims(secret, binding, options.now ?? Date.now());
        // Do not silently transfer an old grant to a new symlink target.
        // The signed workspace was a real directory when it was selected.
        const isInPlace = claims && realpathSync(claims.workspace) === claims.workspace && statSync(claims.workspace).isDirectory();
        return isInPlace ? { binding: withoutGrant(binding), claims } : null;
    } catch {
        return null;
    }
}

function renewBinding(
    context: ExternalSelectionContext,
    state: ExternalWorkspaceState,
    binding: StoredExternalWorkspaceBinding,
    now: number
): ExternalWorkspaceBinding {
    const secret = gatewaySecret(context.codexHome);
    // Authenticity only: an expired grant renews in place while its workspace is eligible.
    if (!grantClaims(secret, binding, 0) || !context.policy.isEligible(binding.workspace)) {
        throw new Error("This conversation's workspace grant is invalid or its workspace is no longer eligible.");
    }
    if (Date.parse(binding.expiresAt) > now) return withoutGrant(binding);
    const { workspace, role, session } = binding;
    const renewed = {
        ...binding,
        grant: issueSessionGrant(secret, { workspace, role, session }, now),
        expiresAt: new Date(now + SESSION_GRANT_TTL_MS).toISOString()
    };
    writeExternalWorkspaceState(context.codexHome, {
        ...state,
        bindings: state.bindings.map((entry) => (entry.bindingId === binding.bindingId ? renewed : entry))
    });
    return withoutGrant(renewed);
}

/**
Room for one more conversation. A conversation idle for longer than its grant
gives up its place first; it selects a workspace again when it returns.
*/
function withRoomForBinding(state: ExternalWorkspaceState, now: number): ExternalWorkspaceState {
    if (state.bindings.length < MAX_BINDINGS) return state;
    const idlest = state.bindings.reduce((first, entry) => (Date.parse(entry.expiresAt) < Date.parse(first.expiresAt) ? entry : first));
    if (Date.parse(idlest.expiresAt) > now) {
        throw new Error("Too many conversations are using a workspace; try again after one has been idle for a while.");
    }
    return endBinding(state, idlest, idlest.expiresAt);
}

/**
Select the workspace a conversation works in. Selecting the same one again
keeps its session; a change mints a new session and grant, so existing tasks,
coordinators and grants never move to another workspace.
*/
export function selectExternalWorkspace(
    context: ExternalSelectionContext,
    options: ConversationRole & {
        readonly nomination: string;
        readonly change?: boolean;
        readonly canChange?: (session: string) => boolean;
        readonly now?: number;
    }
): ExternalWorkspaceBinding {
    // Resolve under the same writer lock that owns first assignment and
    // renewal. Two competing calls cannot change one another's scope.
    return withStoreWriteLock(context.codexHome, () => {
        const now = options.now ?? Date.now();
        const { conversationKey, role } = options;
        const state = readExternalWorkspaceState(context.codexHome);
        const existing = bindingFor(state, options);
        const workspace = context.policy.resolve(options.nomination);
        if (existing?.workspace === workspace) return renewBinding(context, state, existing, now);
        if (existing && !options.change) {
            throw new Error("This conversation is already bound to another workspace. Use change_workspace explicitly.");
        }
        if (existing && options.canChange?.(existing.session) !== true) {
            throw new Error("The previous workspace has active or unsettled work; finish it before changing workspace.");
        }
        const session = newGrantSession();
        const admittedAt = new Date(now).toISOString();
        const binding = {
            bindingId: randomUUID(),
            conversationKey,
            role,
            workspace,
            workspaceLabel: path.basename(workspace),
            session,
            grant: issueSessionGrant(gatewaySecret(context.codexHome), { workspace, role, session }, now),
            admittedAt,
            expiresAt: new Date(now + SESSION_GRANT_TTL_MS).toISOString()
        };
        const remaining = existing ? endBinding(state, existing, admittedAt) : withRoomForBinding(state, now);
        writeExternalWorkspaceState(context.codexHome, { ...remaining, bindings: [...remaining.bindings, binding] });
        return withoutGrant(binding);
    });
}

/**
Check current authorization without ever renewing or creating a binding.
*/
export function resolveCurrentExternalWorkspace(
    context: ExternalSelectionContext,
    secret: string,
    options: ConversationRole & { readonly now?: number }
): ReturnType<typeof resolveExternalWorkspaceGrant> {
    const resolved = resolveExternalWorkspaceGrant(context.codexHome, secret, options);
    return resolved && context.policy.isEligible(resolved.claims.workspace) ? resolved : null;
}

/**
Reuse the verified binding on every invocation and transparently renew its
grant without changing its session.
*/
export function resolveSelectedExternalWorkspace(
    context: ExternalSelectionContext,
    secret: string,
    options: ConversationRole & { readonly now?: number }
): SessionGrantClaims | null {
    const now = options.now ?? Date.now();
    try {
        const binding = bindingFor(readExternalWorkspaceState(context.codexHome), options);
        if (!binding) return null;
        if (Date.parse(binding.expiresAt) <= now) {
            withStoreWriteLock(context.codexHome, () => {
                const latest = readExternalWorkspaceState(context.codexHome);
                const current = bindingFor(latest, options);
                if (current?.bindingId === binding.bindingId) renewBinding(context, latest, current, now);
            });
        }
        const resolved = resolveCurrentExternalWorkspace(context, secret, { ...options, now });
        // The writer may have changed the binding while renewal was attempted.
        // Never return a newer scope on the basis of an older read.
        return resolved?.binding.bindingId === binding.bindingId ? resolved.claims : null;
    } catch {
        return null;
    }
}
