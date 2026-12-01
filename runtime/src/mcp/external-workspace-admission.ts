/**
Trusted operator-authorized workspace admission for concurrent external
(ChatGPT) MCP conversations.

The platform conversation identity (`_meta["openai/session"]`, hashed to a
24-character hex digest) is a correlation key, never a workspace authorization
credential. An unbound external conversation may discover capabilities and
initiate a pending admission request, but cannot execute workspace-dependent
tools until a trusted Runtime/operator explicitly authorizes a workspace for
`(conversationKey, role)`.

Authorized bindings reuse the exact same workspace confinement policy
(`admitWorkspace`) and signed session grants (`issueSessionGrant` /
`verifySessionGrant`) as local dynamic admission, persisted in the gateway's
private `0o700` directory (which Seatbelt-confined backends cannot read).
*/
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { autodevHome } from "../shared/autodev-home.ts";
import { hasRoleContract } from "../shared/execution-contract.ts";
import {
  assertPrivateDirectory,
  ensurePrivateDirectory,
  privateRead,
  privateWrite
} from "../shared/private-service-files.ts";
import { mcpGatewayDirectory, readLocalAdmission } from "./gateway-admission.ts";
import {
  admitWorkspace,
  issueSessionGrant,
  newGrantSession,
  SESSION_GRANT_TTL_MS,
  type SessionGrantClaims,
  verifySessionGrant
} from "./session-grant.ts";

export const EXTERNAL_WORKSPACES_FILENAME = "external-workspaces.json";
export const MAX_ACTIVE_EXTERNAL_BINDINGS = 256;
export const MAX_PENDING_EXTERNAL_REQUESTS = 64;
export const PENDING_EXTERNAL_REQUEST_TTL_MS = 30 * 60 * 1000;

const conversationKeySchema = z
  .string()
  .refine(isChatgptConversationDigest, "Invalid conversation digest");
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

export type ExternalWorkspaceBinding = z.infer<
  typeof externalWorkspaceBindingSchema
>;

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

export type PendingExternalWorkspaceRequest = z.infer<
  typeof pendingExternalWorkspaceRequestSchema
>;

const externalWorkspacesStoreSchema = z
  .object({
    version: z.literal(1),
    bindings: z.array(externalWorkspaceBindingSchema),
    pending: z.array(pendingExternalWorkspaceRequestSchema)
  })
  .strict();

export type ExternalWorkspacesStore = z.infer<
  typeof externalWorkspacesStoreSchema
>;

export class ExternalWorkspaceAdmissionError extends Error {
  readonly code:
    | "invalid_input"
    | "gateway_uninstalled"
    | "workspace_refused"
    | "already_bound"
    | "capacity_exceeded"
    | "revision_mismatch"
    | "store_unreadable";

  constructor(
    code: ExternalWorkspaceAdmissionError["code"],
    message: string
  ) {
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

function pruneExpired(
  store: ExternalWorkspacesStore,
  now: number
): ExternalWorkspacesStore {
  return {
    version: 1,
    bindings: store.bindings.filter((binding) => {
      const expires = Date.parse(binding.expiresAt);
      return Number.isFinite(expires) && expires > now;
    }),
    pending: store.pending.filter((request) => {
      const expires = Date.parse(request.expiresAt);
      return Number.isFinite(expires) && expires > now;
    })
  };
}

export function toBindingView(
  binding: ExternalWorkspaceBinding
): ExternalWorkspaceBindingView {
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
} {
  const directory = mcpGatewayDirectory(codexHome);
  const file = externalWorkspacesFile(codexHome);
  let raw = "";
  try {
    assertPrivateDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        revision: revisionDigest(""),
        bindings: [],
        pending: []
      };
    }
    throw new ExternalWorkspaceAdmissionError(
      "store_unreadable",
      "The MCP gateway directory failed private ownership verification."
    );
  }
  try {
    raw = privateRead(file);
  } catch {
    throw new ExternalWorkspaceAdmissionError(
      "store_unreadable",
      "The external workspace admission store failed private file verification."
    );
  }
  if (!raw) {
    return {
      revision: revisionDigest(""),
      bindings: [],
      pending: []
    };
  }
  try {
    const parsed = externalWorkspacesStoreSchema.parse(JSON.parse(raw));
    const active = pruneExpired(parsed, now);
    return {
      revision: revisionDigest(raw),
      bindings: active.bindings,
      pending: active.pending
    };
  } catch {
    throw new ExternalWorkspaceAdmissionError(
      "store_unreadable",
      "The external workspace admission store is unreadable or invalid."
    );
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
function withStoreWriteLock<T>(codexHome: string, action: () => T): T {
  const directory = mcpGatewayDirectory(codexHome);
  try {
    assertPrivateDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ExternalWorkspaceAdmissionError(
        "gateway_uninstalled",
        "The AutoDev MCP gateway admission files are not installed."
      );
    }
    throw new ExternalWorkspaceAdmissionError(
      "store_unreadable",
      "The MCP gateway directory failed private ownership verification."
    );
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

function writeStore(
  codexHome: string,
  store: ExternalWorkspacesStore
): string {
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
  if (
    !isChatgptConversationDigest(options.conversationKey) ||
    !roleSchema.safeParse(options.role).success
  ) {
    return;
  }
  try {
    withStoreWriteLock(codexHome, () =>
      recordPendingExternalAdmissionLocked(codexHome, options)
    );
  } catch {
    // Admission initiation is best effort; contention cannot grant authority.
  }
}

function recordPendingExternalAdmissionLocked(
  codexHome: string,
  options: Parameters<typeof recordPendingExternalAdmission>[1]
): void {
  const now = options.now ?? Date.now();
  let current: ReturnType<typeof readExternalWorkspaceState>;
  try {
    current = readExternalWorkspaceState(codexHome, now);
  } catch {
    return;
  }
  // Never add a pending entry for an already-bound conversation/role.
  if (
    current.bindings.some(
      (binding) =>
        binding.conversationKey === options.conversationKey &&
        binding.role === options.role
    )
  ) {
    return;
  }
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + PENDING_EXTERNAL_REQUEST_TTL_MS).toISOString();
  const sanitizedNomination = options.nominatedProject
    ?.replace(/[\r\n\t]+/gu, " ")
    .trim()
    .slice(0, 256);
  const existing = current.pending.find(
    (entry) =>
      entry.conversationKey === options.conversationKey &&
      entry.role === options.role
  );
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
  const remaining = current.pending.filter(
    (entry) =>
      !(
        entry.conversationKey === options.conversationKey &&
        entry.role === options.role
      )
  );
  const pending = [...remaining, updatedEntry]
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, MAX_PENDING_EXTERNAL_REQUESTS);
  try {
    writeStore(codexHome, {
      version: 1,
      bindings: [...current.bindings],
      pending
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
Authorize an external conversation to execute in one resolved workspace under
one canonical role, issuing a fresh signed canonical session grant.

Must be called only from trusted Runtime/operator surfaces (authenticated
Control API or local operator CLI), never from untrusted model arguments.
*/
export function admitExternalWorkspace(
  options: AdmitExternalWorkspaceOptions
): {
  readonly revision: string;
  readonly binding: ExternalWorkspaceBindingView;
  readonly rebound: boolean;
} {
  return withStoreWriteLock(options.codexHome, () =>
    admitExternalWorkspaceLocked(options)
  );
}

function admitExternalWorkspaceLocked(
  options: AdmitExternalWorkspaceOptions
): ReturnType<typeof admitExternalWorkspace> {
  const conversationKey = options.conversationKey.trim().toLowerCase();
  if (!isChatgptConversationDigest(conversationKey)) {
    throw new ExternalWorkspaceAdmissionError(
      "invalid_input",
      "Conversation identity must be a 24-character lowercase hex digest."
    );
  }
  const role = options.role.trim().toLowerCase();
  if (!roleSchema.safeParse(role).success || !hasRoleContract(role)) {
    throw new ExternalWorkspaceAdmissionError(
      "invalid_input",
      `Unknown AutoDev agent role: ${role || "(empty)"}`
    );
  }
  const admittedBy = options.admittedBy.trim();
  if (!admittedBy || admittedBy.length > 128) {
    throw new ExternalWorkspaceAdmissionError(
      "invalid_input",
      "Operator actor identity is required."
    );
  }
  const admission = readLocalAdmission(options.codexHome);
  if (!admission) {
    throw new ExternalWorkspaceAdmissionError(
      "gateway_uninstalled",
      "The AutoDev MCP gateway admission files are not installed; run `pnpm run install:autodev`."
    );
  }
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || homedir();
  const admitted = admitWorkspace(options.workspace.trim(), {
    home,
    configuration: [options.codexHome, autodevHome(env)]
  });
  if ("refused" in admitted) {
    throw new ExternalWorkspaceAdmissionError(
      "workspace_refused",
      admitted.refused
    );
  }

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? SESSION_GRANT_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new ExternalWorkspaceAdmissionError(
      "invalid_input",
      "Grant TTL must be a positive integer."
    );
  }

  const current = readExternalWorkspaceState(options.codexHome, now);
  if (
    options.expectedRevision !== undefined &&
    options.expectedRevision !== current.revision
  ) {
    throw new ExternalWorkspaceAdmissionError(
      "revision_mismatch",
      "External workspace admission state changed; refresh and retry."
    );
  }

  const existing = current.bindings.find(
    (entry) =>
      entry.conversationKey === conversationKey && entry.role === role
  );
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
  const grant = issueSessionGrant(
    admission.secret,
    { workspace: admitted.workspace, role, session },
    now,
    ttlMs
  );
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

  const nextBindings = [
    ...current.bindings.filter(
      (entry) =>
        !(entry.conversationKey === conversationKey && entry.role === role)
    ),
    binding
  ];
  const nextPending = current.pending.filter(
    (entry) =>
      !(entry.conversationKey === conversationKey && entry.role === role)
  );
  const revision = writeStore(options.codexHome, {
    version: 1,
    bindings: nextBindings,
    pending: nextPending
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
export function revokeExternalWorkspace(options: {
  readonly codexHome: string;
  readonly conversationKey: string;
  readonly role: string;
  readonly expectedRevision?: string;
  readonly now?: number;
}): {
  readonly revision: string;
  readonly revoked: boolean;
} {
  return withStoreWriteLock(options.codexHome, () =>
    revokeExternalWorkspaceLocked(options)
  );
}

function revokeExternalWorkspaceLocked(
  options: Parameters<typeof revokeExternalWorkspace>[0]
): ReturnType<typeof revokeExternalWorkspace> {
  const conversationKey = options.conversationKey.trim().toLowerCase();
  if (!isChatgptConversationDigest(conversationKey)) {
    throw new ExternalWorkspaceAdmissionError(
      "invalid_input",
      "Conversation identity must be a 24-character lowercase hex digest."
    );
  }
  const role = options.role.trim().toLowerCase();
  if (!roleSchema.safeParse(role).success) {
    throw new ExternalWorkspaceAdmissionError(
      "invalid_input",
      `Invalid role: ${role || "(empty)"}`
    );
  }
  const now = options.now ?? Date.now();
  const current = readExternalWorkspaceState(options.codexHome, now);
  if (
    options.expectedRevision !== undefined &&
    options.expectedRevision !== current.revision
  ) {
    throw new ExternalWorkspaceAdmissionError(
      "revision_mismatch",
      "External workspace admission state changed; refresh and retry."
    );
  }
  const nextBindings = current.bindings.filter(
    (entry) =>
      !(entry.conversationKey === conversationKey && entry.role === role)
  );
  const nextPending = current.pending.filter(
    (entry) =>
      !(entry.conversationKey === conversationKey && entry.role === role)
  );
  const revoked = nextBindings.length !== current.bindings.length;
  const changed = revoked || nextPending.length !== current.pending.length;
  const revision = changed
    ? writeStore(options.codexHome, {
        version: 1,
        bindings: nextBindings,
        pending: nextPending
      })
    : current.revision;
  return { revision, revoked };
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
  if (
    !isChatgptConversationDigest(options.conversationKey) ||
    !roleSchema.safeParse(options.role).success
  ) {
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
  const binding = state.bindings.find(
    (entry) =>
      entry.conversationKey === options.conversationKey &&
      entry.role === options.role
  );
  if (!binding) return null;
  const claims = verifySessionGrant(secret, binding.grant, now);
  if (
    !claims ||
    claims.role !== options.role ||
    claims.workspace !== binding.workspace ||
    claims.session !== binding.session
  ) {
    return null;
  }
  // Do not silently transfer an old grant to a new symlink target.
  // The signed workspace was a real directory at admission time.
  try {
    if (
      realpathSync(claims.workspace) !== claims.workspace ||
      !statSync(claims.workspace).isDirectory()
    ) {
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
