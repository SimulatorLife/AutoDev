/**
The external-workspace admission state: the private store that records which
external (ChatGPT) conversation may execute in which workspace, and every
transition over it.

The store is the one the gateway, the Control API and the operator CLI share,
so the gateway reads exactly the bindings an operator authorized. An unbound
conversation may only record a pending request; authorizing it is the
trusted action that acts on this state.

The vocabulary here -- reading the state, recording a pending request,
selecting and renewing a workspace -- belongs to the state itself, so the
gateway depends on the state rather than on the trusted admission actions
that also act on it.
*/
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { autodevHome } from "../shared/autodev-home.ts";
import { hasRoleContract } from "../shared/execution-contract.ts";
import { mcpGatewayDirectory, readLocalAdmission } from "../shared/local-admission.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import type { ExternalProjectPolicy } from "./external-project-policy.ts";
import {
    admitWorkspace,
    issueSessionGrant,
    newGrantSession,
    SESSION_GRANT_TTL_MS,
    type SessionGrantClaims,
    verifySessionGrant
} from "./session-grant.ts";

const EXTERNAL_WORKSPACES_FILENAME = "external-workspaces.json";
const MAX_ACTIVE_EXTERNAL_BINDINGS = 256;
const MAX_HISTORICAL_EXTERNAL_BINDINGS = 1024;
const MAX_PENDING_EXTERNAL_REQUESTS = 64;
const PENDING_EXTERNAL_REQUEST_TTL_MS = 30 * 60 * 1000;

const conversationKeySchema = z.string().refine(isChatgptConversationDigest, "Invalid conversation digest");
const roleSchema = z.string().regex(/^[a-z0-9-]+$/u);

const externalWorkspaceBindingSchema = z
    .object({
        bindingId: z.string().uuid(),
        conversationKey: conversationKeySchema,
        role: roleSchema,
        workspace: z.string().refine(path.isAbsolute),
        workspaceLabel: z.string().min(1).max(128),
        session: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/u),
        grant: z.string().min(1).max(4096),
        admittedAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        admittedBy: z.string().min(1).max(128)
    })
    .strict();

export type ExternalWorkspaceBinding = z.infer<typeof externalWorkspaceBindingSchema>;

/**
Public operator view of an active binding: never includes the signed grant
token itself.
*/
export interface ExternalWorkspaceBindingView {
    readonly bindingId: string;
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly workspaceLabel: string;
    readonly session: string;
    readonly admittedAt: string;
    readonly expiresAt: string;
    readonly admittedBy: string;
}

const pendingExternalWorkspaceRequestSchema = z
    .object({
        conversationKey: conversationKeySchema,
        role: roleSchema,
        firstSeenAt: z.iso.datetime(),
        lastSeenAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        nominatedProject: z.string().min(1).max(256).optional()
    })
    .strict();

export type PendingExternalWorkspaceRequest = z.infer<typeof pendingExternalWorkspaceRequestSchema>;

const SELF_SERVICE_ACTOR = "gateway:self-service";
const revokedBindingSchema = z
    .object({
        conversationKey: conversationKeySchema,
        role: roleSchema
    })
    .strict();

const historicalExternalBindingSchema = z
    .object({
        bindingId: z.string().uuid(),
        conversationKey: conversationKeySchema,
        role: roleSchema,
        workspace: z.string().refine(path.isAbsolute),
        workspaceLabel: z.string().min(1).max(128),
        session: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/u),
        admittedAt: z.iso.datetime(),
        endedAt: z.iso.datetime(),
        endReason: z.enum(["rebound", "revoked", "expired"])
    })
    .strict();

export type HistoricalExternalWorkspaceBinding = z.infer<typeof historicalExternalBindingSchema>;

const externalWorkspacesStoreSchema = z
    .object({
        version: z.literal(1),
        bindings: z.array(externalWorkspaceBindingSchema),
        pending: z.array(pendingExternalWorkspaceRequestSchema),
        revoked: z.array(revokedBindingSchema).default([]),
        history: z.array(historicalExternalBindingSchema).default([])
    })
    .strict();

type ExternalWorkspacesStore = z.infer<typeof externalWorkspacesStoreSchema>;

export class ExternalWorkspaceAdmissionError extends Error {
    readonly code:
        | "invalid_input"
        | "gateway_uninstalled"
        | "workspace_refused"
        | "already_bound"
        | "capacity_exceeded"
        | "revision_mismatch"
        | "store_unreadable";

    constructor(code: ExternalWorkspaceAdmissionError["code"], message: string) {
        super(message);
        this.name = "ExternalWorkspaceAdmissionError";
        this.code = code;
    }
}

export function externalWorkspacesFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), EXTERNAL_WORKSPACES_FILENAME);
}

function revisionDigest(raw: string): string {
    return createHash("sha256").update(raw, "utf8").digest("hex");
}

function archiveBinding(
    history: readonly HistoricalExternalWorkspaceBinding[],
    binding: ExternalWorkspaceBinding,
    endedAt: string,
    endReason: HistoricalExternalWorkspaceBinding["endReason"]
): HistoricalExternalWorkspaceBinding[] {
    const entry: HistoricalExternalWorkspaceBinding = {
        bindingId: binding.bindingId,
        conversationKey: binding.conversationKey,
        role: binding.role,
        workspace: binding.workspace,
        workspaceLabel: binding.workspaceLabel,
        session: binding.session,
        admittedAt: binding.admittedAt,
        endedAt,
        endReason
    };
    const deduped = history.filter((candidate) => candidate.bindingId !== binding.bindingId);
    const merged = [...deduped, entry];
    return merged.slice(Math.max(0, merged.length - MAX_HISTORICAL_EXTERNAL_BINDINGS));
}

function pruneExpired(store: ExternalWorkspacesStore, now: number): ExternalWorkspacesStore {
    const bindings: ExternalWorkspaceBinding[] = [];
    let history = [...store.history];
    for (const binding of store.bindings) {
        if (binding.admittedBy === SELF_SERVICE_ACTOR) {
            bindings.push(binding);
            continue;
        }
        const expires = Date.parse(binding.expiresAt);
        if (Number.isFinite(expires) && expires > now) {
            bindings.push(binding);
        } else {
            history = archiveBinding(history, binding, binding.expiresAt, "expired");
        }
    }
    return {
        version: 1,
        bindings,
        pending: store.pending.filter((request) => {
            const expires = Date.parse(request.expiresAt);
            return Number.isFinite(expires) && expires > now;
        }),
        revoked: store.revoked,
        history
    };
}

export function toBindingView(binding: ExternalWorkspaceBinding): ExternalWorkspaceBindingView {
    return {
        bindingId: binding.bindingId,
        conversationKey: binding.conversationKey,
        role: binding.role,
        workspace: binding.workspace,
        workspaceLabel: binding.workspaceLabel,
        session: binding.session,
        admittedAt: binding.admittedAt,
        expiresAt: binding.expiresAt,
        admittedBy: binding.admittedBy
    };
}

/**
Read the private external-workspace admission store and its revision digest.
Returns an empty store when no file exists yet; throws on invalid JSON or
insecure file permissions.
*/
export function readExternalWorkspaceState(
    codexHome: string,
    now: number = Date.now()
): {
    readonly revision: string;
    readonly bindings: readonly ExternalWorkspaceBinding[];
    readonly pending: readonly PendingExternalWorkspaceRequest[];
    readonly revoked: readonly z.infer<typeof revokedBindingSchema>[];
    readonly history: readonly HistoricalExternalWorkspaceBinding[];
} {
    const directory = mcpGatewayDirectory(codexHome);
    const file = externalWorkspacesFile(codexHome);
    let raw: string;
    try {
        assertPrivateDirectory(directory);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return {
                revision: revisionDigest(""),
                bindings: [],
                pending: [],
                revoked: [],
                history: []
            };
        }
        throw new ExternalWorkspaceAdmissionError("store_unreadable", "The MCP gateway directory failed private ownership verification.");
    }
    try {
        raw = privateRead(file);
    } catch {
        throw new ExternalWorkspaceAdmissionError("store_unreadable", "The external workspace admission store failed private file verification.");
    }
    if (!raw) {
        return {
            revision: revisionDigest(""),
            bindings: [],
            pending: [],
            revoked: [],
            history: []
        };
    }
    try {
        const parsed = externalWorkspacesStoreSchema.parse(JSON.parse(raw));
        const active = pruneExpired(parsed, now);
        return {
            revision: revisionDigest(raw),
            bindings: active.bindings,
            pending: active.pending,
            revoked: active.revoked,
            history: active.history
        };
    } catch {
        throw new ExternalWorkspaceAdmissionError("store_unreadable", "The external workspace admission store is unreadable or invalid.");
    }
}

/**
Serialize the complete read/validate/write transaction across the gateway,
Control API, and operator CLI processes. Atomic file replacement alone does
not prevent a concurrent pending request from resurrecting a revoked grant.
Contention fails closed rather than blocking the gateway event loop. Never
steal an abandoned lock based on its age; an operator may remove the empty
lock directory only after all writers have been stopped.
*/
export function withStoreWriteLock<T>(codexHome: string, action: () => T): T {
    const directory = mcpGatewayDirectory(codexHome);
    try {
        assertPrivateDirectory(directory);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new ExternalWorkspaceAdmissionError("gateway_uninstalled", "The AutoDev MCP gateway admission files are not installed.");
        }
        throw new ExternalWorkspaceAdmissionError("store_unreadable", "The MCP gateway directory failed private ownership verification.");
    }
    const lock = externalWorkspacesFile(codexHome) + ".lock";
    try {
        mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new ExternalWorkspaceAdmissionError(
                "revision_mismatch",
                "External workspace admission is being updated or its writer lock is unsettled; refresh and retry."
            );
        }
        throw error;
    }
    try {
        return action();
    } finally {
        rmdirSync(lock);
    }
}

function writeStore(codexHome: string, store: ExternalWorkspacesStore): string {
    ensurePrivateDirectory(mcpGatewayDirectory(codexHome));
    const serialized = JSON.stringify(store, null, 2) + "\n";
    privateWrite(externalWorkspacesFile(codexHome), serialized);
    return revisionDigest(serialized.trim());
}

/**
Record an unbound external conversation's attempt to use workspace-dependent
capabilities so the trusted operator can inspect and authorize it.

Never creates or modifies an active binding and never grants execution
authority.
*/
export function recordPendingExternalAdmission(
    codexHome: string,
    options: {
        readonly conversationKey: string;
        readonly role: string;
        readonly nominatedProject?: string;
        readonly now?: number;
    }
): void {
    if (!isChatgptConversationDigest(options.conversationKey) || !roleSchema.safeParse(options.role).success) {
        return;
    }
    try {
        withStoreWriteLock(codexHome, () => recordPendingExternalAdmissionLocked(codexHome, options));
    } catch {
        // Admission initiation is best effort; contention cannot grant authority.
    }
}

function recordPendingExternalAdmissionLocked(codexHome: string, options: Parameters<typeof recordPendingExternalAdmission>[1]): void {
    const now = options.now ?? Date.now();
    let current: ReturnType<typeof readExternalWorkspaceState>;
    try {
        current = readExternalWorkspaceState(codexHome, now);
    } catch {
        return;
    }
    // Never revive a denied conversation through an ordinary pending request,
    // and never add a pending entry for an already-bound conversation/role.
    if (
        current.revoked.some((entry) => entry.conversationKey === options.conversationKey && entry.role === options.role) ||
        current.bindings.some((binding) => binding.conversationKey === options.conversationKey && binding.role === options.role)
    ) {
        return;
    }
    const nowIso = new Date(now).toISOString();
    const expiresIso = new Date(now + PENDING_EXTERNAL_REQUEST_TTL_MS).toISOString();
    const sanitizedNomination = options.nominatedProject
        ?.replaceAll(/[\r\n\t]+/gu, " ")
        .trim()
        .slice(0, 256);
    const existing = current.pending.find((entry) => entry.conversationKey === options.conversationKey && entry.role === options.role);
    const updatedEntry: PendingExternalWorkspaceRequest = {
        conversationKey: options.conversationKey,
        role: options.role,
        firstSeenAt: existing?.firstSeenAt ?? nowIso,
        lastSeenAt: nowIso,
        expiresAt: expiresIso,
        ...(sanitizedNomination
            ? { nominatedProject: sanitizedNomination }
            : existing?.nominatedProject
              ? { nominatedProject: existing.nominatedProject }
              : {})
    };
    const remaining = current.pending.filter((entry) => entry.conversationKey !== options.conversationKey || entry.role !== options.role);
    const pending = [...remaining, updatedEntry]
        .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
        .slice(0, MAX_PENDING_EXTERNAL_REQUESTS);
    try {
        writeStore(codexHome, {
            version: 1,
            bindings: [...current.bindings],
            pending,
            revoked: [...current.revoked],
            history: [...current.history]
        });
    } catch {
        // Best effort: observation/initiation failure must never grant authority.
    }
}

export interface AdmitExternalWorkspaceOptions {
    readonly codexHome: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly admittedBy: string;
    readonly rebind?: boolean;
    readonly expectedRevision?: string;
    readonly ttlMs?: number;
    readonly now?: number;
}

/**
The state an authorized workspace leaves behind: the store revision, the
binding's public view, and whether an existing binding was replaced.
*/
export interface ExternalWorkspaceAdmission {
    readonly revision: string;
    readonly binding: ExternalWorkspaceBindingView;
    readonly rebound: boolean;
}

/**
The state a revoked authorization leaves behind.
*/
export interface ExternalWorkspaceRevocation {
    readonly revision: string;
    readonly revoked: boolean;
}

/**
Authorize an external conversation to execute in one resolved workspace under
one canonical role, issuing a fresh signed canonical session grant.

Runs under the store's writer lock; the trusted surface that calls it never
passes untrusted model arguments.
*/
export function admitExternalWorkspaceLocked(options: AdmitExternalWorkspaceOptions): ExternalWorkspaceAdmission {
    const conversationKey = options.conversationKey.trim().toLowerCase();
    if (!isChatgptConversationDigest(conversationKey)) {
        throw new ExternalWorkspaceAdmissionError("invalid_input", "Conversation identity must be a 24-character lowercase hex digest.");
    }
    const role = options.role.trim().toLowerCase();
    if (!roleSchema.safeParse(role).success || !hasRoleContract(role)) {
        throw new ExternalWorkspaceAdmissionError("invalid_input", `Unknown AutoDev agent role: ${role || "(empty)"}`);
    }
    const admittedBy = options.admittedBy.trim();
    if (!admittedBy || admittedBy.length > 128) {
        throw new ExternalWorkspaceAdmissionError("invalid_input", "Operator actor identity is required.");
    }
    const admission = readLocalAdmission(options.codexHome);
    if (!admission) {
        throw new ExternalWorkspaceAdmissionError(
            "gateway_uninstalled",
            "The AutoDev MCP gateway admission files are not installed; run `pnpm run install:autodev`."
        );
    }
    const environment = options.env ?? process.env;
    const home = environment.HOME?.trim() || homedir();
    const admitted = admitWorkspace(options.workspace.trim(), {
        home,
        configuration: [options.codexHome, autodevHome(environment)]
    });
    if ("refused" in admitted) {
        throw new ExternalWorkspaceAdmissionError("workspace_refused", admitted.refused);
    }

    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? SESSION_GRANT_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
        throw new ExternalWorkspaceAdmissionError("invalid_input", "Grant TTL must be a positive integer.");
    }

    const current = readExternalWorkspaceState(options.codexHome, now);
    if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision) {
        throw new ExternalWorkspaceAdmissionError("revision_mismatch", "External workspace admission state changed; refresh and retry.");
    }

    const existing = current.bindings.find((entry) => entry.conversationKey === conversationKey && entry.role === role);
    if (existing && options.rebind !== true) {
        throw new ExternalWorkspaceAdmissionError(
            "already_bound",
            `Conversation ${conversationKey} is already bound to a workspace for role ${role}; explicit rebind authorization is required.`
        );
    }
    if (!existing && current.bindings.length >= MAX_ACTIVE_EXTERNAL_BINDINGS) {
        throw new ExternalWorkspaceAdmissionError(
            "capacity_exceeded",
            "Maximum active external workspace bindings reached; revoke an unused binding first."
        );
    }

    // Rebinding always mints a brand-new session and signed grant so existing
    // tasks, XACPX coordinators, and grants are never moved to another workspace.
    const session = newGrantSession();
    const grant = issueSessionGrant(admission.secret, { workspace: admitted.workspace, role, session }, now, ttlMs);
    const binding: ExternalWorkspaceBinding = {
        bindingId: randomUUID(),
        conversationKey,
        role,
        workspace: admitted.workspace,
        workspaceLabel: path.basename(admitted.workspace) || "workspace",
        session,
        grant,
        admittedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
        admittedBy
    };

    const nextBindings = [...current.bindings.filter((entry) => entry.conversationKey !== conversationKey || entry.role !== role), binding];
    const nextPending = current.pending.filter((entry) => entry.conversationKey !== conversationKey || entry.role !== role);
    const nextHistory = existing ? archiveBinding(current.history, existing, binding.admittedAt, "rebound") : [...current.history];
    const revision = writeStore(options.codexHome, {
        version: 1,
        bindings: nextBindings,
        pending: nextPending,
        revoked: current.revoked.filter((entry) => entry.conversationKey !== conversationKey || entry.role !== role),
        history: nextHistory
    });
    return {
        revision,
        binding: toBindingView(binding),
        rebound: existing !== undefined
    };
}

/**
Revoke an external conversation's workspace binding (and clear any pending
request for that conversation/role). Takes effect immediately on the next
gateway tool or task invocation.
*/
export function revokeExternalWorkspaceLocked(options: {
    readonly codexHome: string;
    readonly conversationKey: string;
    readonly role: string;
    readonly expectedRevision?: string;
    readonly now?: number;
}): ExternalWorkspaceRevocation {
    const conversationKey = options.conversationKey.trim().toLowerCase();
    if (!isChatgptConversationDigest(conversationKey)) {
        throw new ExternalWorkspaceAdmissionError("invalid_input", "Conversation identity must be a 24-character lowercase hex digest.");
    }
    const role = options.role.trim().toLowerCase();
    if (!roleSchema.safeParse(role).success) {
        throw new ExternalWorkspaceAdmissionError("invalid_input", `Invalid role: ${role || "(empty)"}`);
    }
    const now = options.now ?? Date.now();
    const current = readExternalWorkspaceState(options.codexHome, now);
    if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision) {
        throw new ExternalWorkspaceAdmissionError("revision_mismatch", "External workspace admission state changed; refresh and retry.");
    }
    const removedBindings = current.bindings.filter((entry) => entry.conversationKey === conversationKey && entry.role === role);
    const nextBindings = current.bindings.filter((entry) => entry.conversationKey !== conversationKey || entry.role !== role);
    const nextPending = current.pending.filter((entry) => entry.conversationKey !== conversationKey || entry.role !== role);
    const isRevoked = removedBindings.length > 0;
    const alreadyRevoked = current.revoked.some((entry) => entry.conversationKey === conversationKey && entry.role === role);
    const isChanged = isRevoked || nextPending.length !== current.pending.length || !alreadyRevoked;
    const nowIso = new Date(now).toISOString();
    let nextHistory = [...current.history];
    for (const removed of removedBindings) {
        nextHistory = archiveBinding(nextHistory, removed, nowIso, "revoked");
    }
    const revision = isChanged
        ? writeStore(options.codexHome, {
              version: 1,
              bindings: nextBindings,
              pending: nextPending,
              revoked: alreadyRevoked ? [...current.revoked] : [...current.revoked, { conversationKey, role }],
              history: nextHistory
          })
        : current.revision;
    return { revision, revoked: isRevoked };
}

/**
Resolve and cryptographically verify an external conversation's authorized
workspace grant at the gateway backend-pool boundary.

Fails closed (returns null) if the binding is absent, revoked, expired,
corrupt, or if its embedded canonical session grant fails HMAC verification or
disagrees with the binding's workspace/role/session.
*/
export function resolveExternalWorkspaceGrant(
    codexHome: string,
    secret: string,
    options: {
        readonly conversationKey: string;
        readonly role: string;
        readonly now?: number;
    }
): {
    readonly binding: ExternalWorkspaceBindingView;
    readonly claims: SessionGrantClaims;
} | null {
    if (!isChatgptConversationDigest(options.conversationKey) || !roleSchema.safeParse(options.role).success) {
        return null;
    }
    const now = options.now ?? Date.now();
    let state: ReturnType<typeof readExternalWorkspaceState>;
    try {
        // An interrupted writer must not indefinitely preserve a grant that an
        // operator cannot revoke. While its lock exists, deny execution too.
        try {
            lstatSync(externalWorkspacesFile(codexHome) + ".lock");
            return null;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
        }
        state = readExternalWorkspaceState(codexHome, now);
    } catch {
        return null;
    }
    if (state.revoked.some((entry) => entry.conversationKey === options.conversationKey && entry.role === options.role)) return null;
    const binding = state.bindings.find((entry) => entry.conversationKey === options.conversationKey && entry.role === options.role);
    if (!binding) return null;
    const claims = verifySessionGrant(secret, binding.grant, now);
    if (!claims || claims.role !== options.role || claims.workspace !== binding.workspace || claims.session !== binding.session) {
        return null;
    }
    // Do not silently transfer an old grant to a new symlink target.
    // The signed workspace was a real directory at admission time.
    try {
        if (realpathSync(claims.workspace) !== claims.workspace || !statSync(claims.workspace).isDirectory()) {
            return null;
        }
    } catch {
        return null;
    }
    return {
        binding: toBindingView(binding),
        claims
    };
}

/** Selection is not authorization. Only the gateway passes its authenticated
conversation identity, role and standing policy to these operations. */
export interface ExternalSelectionContext {
    readonly codexHome: string;
    readonly home: string;
    readonly policy: ExternalProjectPolicy;
}

function selectionBinding(
    state: ReturnType<typeof readExternalWorkspaceState>,
    conversationKey: string,
    role: string
): ExternalWorkspaceBinding | undefined {
    if (state.revoked.some((entry) => entry.conversationKey === conversationKey && entry.role === role)) {
        throw new ExternalWorkspaceAdmissionError("workspace_refused", "This conversation's workspace authorization was revoked by the operator.");
    }
    return state.bindings.find((entry) => entry.conversationKey === conversationKey && entry.role === role);
}

function matchingGrant(secret: string, binding: ExternalWorkspaceBinding): SessionGrantClaims | null {
    // Verify authenticity even when expired; expiry is checked separately
    // before execution or policy-valid renewal.
    const claims = verifySessionGrant(secret, binding.grant, 0);
    return claims &&
        claims.workspace === binding.workspace &&
        claims.role === binding.role &&
        claims.session === binding.session &&
        claims.expiresAt === Date.parse(binding.expiresAt)
        ? claims
        : null;
}

function renewSelection(
    context: ExternalSelectionContext,
    state: ReturnType<typeof readExternalWorkspaceState>,
    binding: ExternalWorkspaceBinding,
    now: number
): ExternalWorkspaceBinding {
    const admission = readLocalAdmission(context.codexHome);
    if (!admission || !matchingGrant(admission.secret, binding) || !context.policy.isEligible(binding.workspace)) {
        throw new ExternalWorkspaceAdmissionError("workspace_refused", "Existing workspace authorization is invalid or outside the standing policy.");
    }
    if (Date.parse(binding.expiresAt) > now) return binding;
    const updated = {
        ...binding,
        grant: issueSessionGrant(
            admission.secret,
            {
                workspace: binding.workspace,
                role: binding.role,
                session: binding.session
            },
            now
        ),
        expiresAt: new Date(now + SESSION_GRANT_TTL_MS).toISOString()
    };
    writeStore(context.codexHome, {
        version: 1,
        bindings: state.bindings.map((entry) => (entry.bindingId === binding.bindingId ? updated : entry)),
        pending: [...state.pending],
        revoked: [...state.revoked],
        history: [...state.history]
    });
    return updated;
}

export function selectExternalWorkspace(
    context: ExternalSelectionContext,
    options: {
        readonly conversationKey: string;
        readonly role: string;
        readonly nomination: string;
        readonly change?: boolean;
        readonly containing?: boolean;
        readonly canChange?: (session: string) => boolean;
        readonly now?: number;
    }
): ExternalWorkspaceBindingView {
    // Resolve under the same writer lock that owns first assignment, renewal
    // and revocation. Two competing calls cannot change one another's scope.
    return withStoreWriteLock(context.codexHome, () => {
        const now = options.now ?? Date.now();
        const state = readExternalWorkspaceState(context.codexHome, now);
        const existing = selectionBinding(state, options.conversationKey, options.role);
        const workspace = context.policy.resolve(options.nomination, options.containing);
        if (existing?.workspace === workspace) {
            if (existing.admittedBy === SELF_SERVICE_ACTOR) {
                return toBindingView(renewSelection(context, state, existing, now));
            }
            const admission = readLocalAdmission(context.codexHome);
            if (!admission || !matchingGrant(admission.secret, existing)) {
                throw new ExternalWorkspaceAdmissionError("workspace_refused", "Existing workspace authorization is invalid.");
            }
            return toBindingView(existing);
        }
        if (existing && (!options.change || options.canChange?.(existing.session) !== true)) {
            throw new ExternalWorkspaceAdmissionError(
                "already_bound",
                options.change
                    ? "The previous workspace has active or unsettled work; finish it before changing workspace."
                    : "This conversation is already bound to another workspace. Use change_workspace explicitly."
            );
        }
        return admitExternalWorkspaceLocked({
            codexHome: context.codexHome,
            env: { HOME: context.home, CODEX_HOME: context.codexHome },
            conversationKey: options.conversationKey,
            role: options.role,
            workspace,
            admittedBy: SELF_SERVICE_ACTOR,
            rebind: options.change === true,
            now
        }).binding;
    });
}

/**
Check current authorization without ever renewing or creating a binding.
*/
export function resolveCurrentExternalWorkspace(
    context: ExternalSelectionContext,
    secret: string,
    options: { conversationKey: string; role: string; now?: number }
): ReturnType<typeof resolveExternalWorkspaceGrant> {
    const resolved = resolveExternalWorkspaceGrant(context.codexHome, secret, options);
    if (!resolved) return null;
    if (resolved.binding.admittedBy === SELF_SERVICE_ACTOR && !context.policy.isEligible(resolved.claims.workspace)) return null;
    return resolved;
}

/** Reuse the verified binding on every invocation and transparently renew a
self-service grant without changing its session or reviving a revoked one. */
export function resolveSelectedExternalWorkspace(
    context: ExternalSelectionContext,
    secret: string,
    options: { conversationKey: string; role: string; now?: number }
): SessionGrantClaims | null {
    const now = options.now ?? Date.now();
    try {
        const state = readExternalWorkspaceState(context.codexHome, now);
        const binding = selectionBinding(state, options.conversationKey, options.role);
        if (!binding) return null;
        if (binding.admittedBy !== SELF_SERVICE_ACTOR) {
            return resolveCurrentExternalWorkspace(context, secret, options)?.claims ?? null;
        }
        if (!context.policy.isEligible(binding.workspace)) return null;
        if (Date.parse(binding.expiresAt) <= now) {
            withStoreWriteLock(context.codexHome, () => {
                const latest = readExternalWorkspaceState(context.codexHome, now);
                const current = selectionBinding(latest, options.conversationKey, options.role);
                if (current?.bindingId === binding.bindingId) renewSelection(context, latest, current, now);
            });
        }
        const resolved = resolveCurrentExternalWorkspace(context, secret, options);
        // The writer may have changed the binding while renewal was attempted.
        // Never return a newer scope on the basis of an older policy check.
        if (!resolved || resolved.binding.bindingId !== binding.bindingId) return null;
        return resolved.claims;
    } catch {
        return null;
    }
}
