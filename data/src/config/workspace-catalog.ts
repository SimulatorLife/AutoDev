import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    realpathSync,
    type Stats
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasControlCharacters, isRecord, isWorkspaceDelivery, type WorkspaceDelivery } from "@simulatorlife/autodev-core";

import { atomicCreateSync, atomicWriteSync } from "../files/atomic-write.ts";
import { tryAcquireDirectoryLease } from "../files/directory-lease.ts";

/**
The canonical workspace catalog's schema, and the one place it is decided.

`config/workspaces.json` is the checked-in workspace source for local
installations. GitHub workflows can replace it at runtime with the
repository- or organization-scoped `AUTODEV_WORKSPACES_JSON` Actions
variable. That variable can also contain the optional `scheduledRepositories`
list; the GitHub scheduler parser reads it from the same document. Both catalog
sources go through this parser, so environment configuration uses the same
identity, branch, enablement and role-scope rules without committing consumer
repository names to AutoDev.

So the rules live here, once, and the readers call them.

The rules are:

  - the document declares `schema: "autodev-workspaces-v1"` and a
    `workspaces` array;
  - every entry carries all four of `id`, `baseBranch`, `enabled` and
    `agentRoles` -- a canonical file has one shape, not two;
  - `id` is an `owner/name` pair with no whitespace in either half;
  - `enabled` is a boolean;
  - `baseBranch` is a non-empty branch name;
  - `agentRoles` is either `null` (the workspace declares no role scope)
    or a list of distinct role names;
  - `delivery`, when present, is `local` or `github-pr`, and only a GitHub
    workspace can deliver through pull requests;
  - the ids are unique.

Every string is normalised by trimming it, so two readers cannot disagree
about the *value* of a workspace even when they agree about its validity.

This source module imports `@simulatorlife/autodev-core`; its local atomic-write
helper also imports `write-file-atomic`. Workflows that load this file from a
checkout use the shared AutoDev source setup action to install the exact
workspace dependency closure before importing the catalog.
*/

/**
The schema the canonical catalog declares.
*/
export const WORKSPACE_CATALOG_SCHEMA = "autodev-workspaces-v1";

/**
The identity form a workspace key takes: an owner and a name.
*/
export const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const WORKSPACE_PROFILE_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;

export type WorkspaceCatalogKind = "github" | "local";
export type WorkspaceCatalogVisibility = "public" | "private" | "local";

/**
One workspace as the catalog declares it.
*/
export interface WorkspaceCatalogEntry {
    readonly id: string;
    readonly baseBranch: string;
    readonly enabled: boolean;
    /**
Null means the workspace declares no role scope.
*/
    readonly agentRoles: readonly string[] | null;
    readonly kind?: WorkspaceCatalogKind;
    readonly localPath?: string;
    readonly commandProfile?: string;
    readonly validationProfile?: string;
    readonly visibility?: WorkspaceCatalogVisibility;
    readonly delivery?: WorkspaceDelivery;
}

export function isGithubCatalogEntry(workspace: Pick<WorkspaceCatalogEntry, "kind">): boolean {
    return (workspace.kind ?? "github") === "github";
}

/**
The validated catalog.
*/
export interface WorkspaceCatalog {
    readonly workspaces: ReadonlyMap<string, WorkspaceCatalogEntry>;
    readonly list: readonly WorkspaceCatalogEntry[];
}

/**
Why the catalog could not be used.
*/
export class WorkspaceCatalogError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkspaceCatalogError";
    }
}

/**
One entry's role scope.

`null` is a scope of "no roles declared", and a list of names is a scope of
"these roles". A list that repeats a role is a scope that cannot be read:
the same role twice says nothing about which agents may run.
*/
function readAgentRoles(value: unknown, id: string): readonly string[] | null {
    if (value === null) return null;
    if (!Array.isArray(value)) {
        throw new WorkspaceCatalogError(`Workspace ${id} has agent roles that are not a list of role names.`);
    }
    const roles: string[] = [];
    for (const role of value) {
        if (typeof role !== "string") {
            throw new WorkspaceCatalogError(`Workspace ${id} has an agent role that is not a name.`);
        }
        const trimmed = role.trim();
        if (trimmed.length === 0) {
            throw new WorkspaceCatalogError(`Workspace ${id} has an empty agent role.`);
        }
        if (roles.includes(trimmed)) {
            throw new WorkspaceCatalogError(`Workspace ${id} repeats the agent role ${trimmed}.`);
        }
        roles.push(trimmed);
    }
    return roles;
}

/**
One entry, normalised.

Every fault is named, because a catalog that is refused is a file an
operator has to fix, and "the catalog is invalid" does not say which entry
or which field.
*/
const VALID_KINDS = new Set<WorkspaceCatalogKind>(["github", "local"]);
const VALID_VISIBILITIES = new Set<WorkspaceCatalogVisibility>(["public", "private", "local"]);

function readProfile(raw: unknown, id: string, fieldName: string): string {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!WORKSPACE_PROFILE_PATTERN.test(trimmed)) {
        throw new WorkspaceCatalogError(`Workspace ${id} has invalid ${fieldName}.`);
    }
    return trimmed;
}

function readLocalPath(raw: unknown, id: string): string {
    if (typeof raw !== "string") {
        throw new WorkspaceCatalogError(`Workspace ${id} has invalid localPath.`);
    }
    const trimmed = raw.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || hasControlCharacters(trimmed)) {
        throw new WorkspaceCatalogError(`Workspace ${id} localPath must be a valid absolute path.`);
    }
    return path.resolve(trimmed);
}

function readDelivery(raw: unknown, id: string, kind: WorkspaceCatalogKind | undefined): Pick<WorkspaceCatalogEntry, "delivery"> {
    if (raw === undefined) return {};
    if (!isWorkspaceDelivery(raw)) throw new WorkspaceCatalogError(`Workspace ${id} has invalid delivery.`);
    if (kind === "local" && raw === "github-pr") {
        throw new WorkspaceCatalogError(`Workspace ${id} is not a GitHub repository, so it cannot deliver through pull requests.`);
    }
    return { delivery: raw };
}

function readWorkspaceEntry(value: unknown): WorkspaceCatalogEntry {
    if (!isRecord(value)) {
        throw new WorkspaceCatalogError("Workspace catalog contains an entry that is not a workspace.");
    }
    const id = typeof value.id === "string" ? value.id.trim() : "";
    if (!WORKSPACE_ID_PATTERN.test(id)) {
        throw new WorkspaceCatalogError("Workspace catalog contains an invalid identity or enabled flag.");
    }
    if (typeof value.enabled !== "boolean") {
        throw new WorkspaceCatalogError("Workspace catalog contains an invalid identity or enabled flag.");
    }
    const baseBranch = typeof value.baseBranch === "string" ? value.baseBranch.trim() : "";
    if (baseBranch.length === 0) {
        throw new WorkspaceCatalogError(`Workspace ${id} has no base branch.`);
    }
    const agentRoles = readAgentRoles(value.agentRoles, id);
    const kind = value.kind as WorkspaceCatalogKind | undefined;
    if (kind !== undefined && !VALID_KINDS.has(kind)) {
        throw new WorkspaceCatalogError(`Workspace ${id} has invalid kind.`);
    }
    const localPath = value.localPath === undefined ? undefined : readLocalPath(value.localPath, id);
    const commandProfile = value.commandProfile === undefined ? undefined : readProfile(value.commandProfile, id, "commandProfile");
    const validationProfile = value.validationProfile === undefined ? undefined : readProfile(value.validationProfile, id, "validationProfile");
    const visibility = value.visibility as WorkspaceCatalogVisibility | undefined;
    if (visibility !== undefined && !VALID_VISIBILITIES.has(visibility)) {
        throw new WorkspaceCatalogError(`Workspace ${id} has invalid visibility.`);
    }
    if (kind === "local" && (visibility === "public" || visibility === "private")) {
        throw new WorkspaceCatalogError(`Workspace ${id} cannot combine local kind with ${visibility} visibility.`);
    }
    return {
        id,
        baseBranch,
        enabled: value.enabled,
        agentRoles,
        ...(kind !== undefined && { kind }),
        ...(localPath !== undefined && { localPath }),
        ...(commandProfile !== undefined && { commandProfile }),
        ...(validationProfile !== undefined && { validationProfile }),
        ...(visibility !== undefined && { visibility }),
        ...readDelivery(value.delivery, id, kind)
    };
}

/**
The catalog a parsed document declares.

The document is validated rather than coerced: a catalog that is not the
shape it claims to be is refused, because a reader that carried on would
be reporting a workspace the workflows cannot act on.
*/
function parseWorkspaceCatalog(raw: unknown): WorkspaceCatalog {
    if (!isRecord(raw) || raw.schema !== WORKSPACE_CATALOG_SCHEMA || !Array.isArray(raw.workspaces)) {
        throw new WorkspaceCatalogError("Workspace catalog is invalid.");
    }
    const workspaces = new Map<string, WorkspaceCatalogEntry>();
    for (const entry of raw.workspaces) {
        const workspace = readWorkspaceEntry(entry);
        if (workspaces.has(workspace.id)) {
            throw new WorkspaceCatalogError(`Duplicate workspace: ${workspace.id}`);
        }
        workspaces.set(workspace.id, workspace);
    }
    return { workspaces, list: workspaces.values().toArray() };
}

/**
The result of reading the catalog from disk.

A catalog that is not there and a catalog that is there and is wrong are
different facts, and a reader that reported them the same way would say a
repository has no workspaces when it has a broken one.
*/
export interface WorkspaceCatalogRead {
    readonly status: "valid" | "invalid" | "unavailable";
    readonly workspaces: readonly WorkspaceCatalogEntry[];
    readonly reason?: string;
    /**
The revision of the file the catalog was read from: the sha256 of its
exact bytes, or null when the file could not be read at all.
*/
    readonly revision: string | null;
}

/**
The catalog at a path, or why it could not be read.
*/
type CatalogLoad =
    | {
          readonly ok: true;
          readonly catalog: WorkspaceCatalog;
          readonly revision: string;
      }
    | {
          readonly ok: false;
          readonly status: "invalid" | "unavailable";
          readonly reason: string;
          readonly revision: string | null;
      };

function loadCatalogFile(catalogPath: string): CatalogLoad {
    if (!existsSync(catalogPath)) {
        return {
            ok: false,
            status: "unavailable",
            reason: `Workspace catalog not found: ${catalogPath}`,
            revision: null
        };
    }
    let bytes: Buffer;
    try {
        bytes = readFileSync(catalogPath);
    } catch (error) {
        return {
            ok: false,
            status: "unavailable",
            reason: `Workspace catalog could not be read: ${error instanceof Error ? error.message : String(error)}`,
            revision: null
        };
    }
    // The revision is a handle on the file's exact bytes, so it is taken from
    // the bytes themselves rather than from the text they decode to.
    const revision = workspaceCatalogRevision(bytes);
    let raw: unknown;
    try {
        raw = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch (error) {
        return {
            ok: false,
            status: "invalid",
            reason: `Workspace catalog is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            revision
        };
    }
    try {
        return { ok: true, catalog: parseWorkspaceCatalog(raw), revision };
    } catch (error) {
        return {
            ok: false,
            status: "invalid",
            reason: error instanceof WorkspaceCatalogError ? error.message : `Workspace catalog is invalid: ${String(error)}`,
            revision
        };
    }
}

/**
The catalog at a path, or why it could not be read.

This is the reader for a surface that has to *report* the catalog rather
than act on it: it says which of the three facts is true -- the file is
there and valid, the file is there and wrong, or the file is not there --
instead of refusing to answer.
*/
export function readWorkspaceCatalogFile(catalogPath: string): WorkspaceCatalogRead {
    const load = loadCatalogFile(catalogPath);
    if (load.ok) {
        return {
            status: "valid",
            workspaces: load.catalog.list,
            revision: load.revision
        };
    }
    return {
        status: load.status,
        workspaces: [],
        reason: load.reason,
        revision: load.revision
    };
}

/**
The effective catalog for an action surface.

When `environmentCatalogJson` is present, it is the complete runtime
catalog and replaces the checked-in file; it is not merged, so an operator
can see exactly which repositories the workflow is authorized to target.
A dispatch that cannot name its target fails closed rather than dispatching
into a catalog nobody validated.
*/
export function loadWorkspaceCatalog(catalogPath: string, environmentCatalogJson?: string): WorkspaceCatalog {
    const configured = environmentCatalogJson?.trim();
    if (configured) {
        let raw: unknown;
        try {
            raw = JSON.parse(configured) as unknown;
        } catch (error) {
            throw new WorkspaceCatalogError(`AUTODEV_WORKSPACES_JSON is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
        return parseWorkspaceCatalog(raw);
    }
    const load = loadCatalogFile(catalogPath);
    if (load.ok) return load.catalog;
    throw new WorkspaceCatalogError(load.reason);
}

/**
The revision of a catalog file: the sha256 of its exact bytes.

A revision is a handle, not a summary. Two readers that read the same bytes
get the same string, and a writer that was handed the revision from an
earlier read can tell that the file moved before its write landed. It is
the same handle the Console's other canonical-source writes compare
against, so one write surface speaks one vocabulary.
*/
export function workspaceCatalogRevision(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
The revision of the catalog file at a path, or null when it cannot be read.
*/
export function readWorkspaceCatalogRevision(catalogPath: string): string | null {
    try {
        return workspaceCatalogRevision(readFileSync(path.resolve(catalogPath)));
    } catch {
        return null;
    }
}

/**
The fields one workspace update may change.

`id` is not among them: a workspace's identity is what the catalog is
indexed by, and renaming one is a different operation from configuring it.
A field that is absent is not written; a field that is present replaces the
value the catalog holds.
*/
export interface WorkspaceCatalogUpdate {
    readonly enabled?: boolean | undefined;
    readonly baseBranch?: string | undefined;
    readonly agentRoles?: readonly string[] | null | undefined;
    readonly delivery?: WorkspaceDelivery | undefined;
}

/**
One field of a workspace's canonical configuration.

The names are the catalog's own, so the write reports what it changed in the
vocabulary the file uses rather than in a second vocabulary the caller has to
translate.
*/
export type WorkspaceCatalogField = "enabled" | "baseBranch" | "agentRoles" | "delivery";

/**
What a write to the catalog did.
*/
export interface WorkspaceCatalogWrite {
    /**
The revision of the catalog after the write.
*/
    readonly revision: string;
    /**
The workspace as the catalog now declares it.
*/
    readonly workspace: WorkspaceCatalogEntry;
    /**
Whether the write moved the catalog.
*/
    readonly changed: boolean;
    /**
The fields whose value the write actually changed.
 
A write that sets a field to the value the catalog already holds changed
nothing, so it is not reported as a change: the operator is told what moved,
not what they asked for. The fields are the catalog's own names, because
the write is the only place that knows which of them moved.
*/
    readonly changedFields: readonly WorkspaceCatalogField[];
}

/**
The write was decided on a catalog that has since moved.

The write is refused rather than applied over the newer catalog, because a
write that overwrites a change it never saw is how two operators lose each
other's work.
*/
export class WorkspaceCatalogConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkspaceCatalogConflictError";
    }
}

/**
The write could not be expressed, or the catalog could not be written.
*/
export class WorkspaceCatalogValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkspaceCatalogValidationError";
    }
}

/**
The catalog does not declare the workspace the write names.
*/
export class WorkspaceCatalogUnknownWorkspaceError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkspaceCatalogUnknownWorkspaceError";
    }
}

/**
The shape of a revision a write may name.
*/
const REVISION_PATTERN = /^[a-f0-9]{64}$/u;

/**
The change a write asks for, validated against the catalog's own rules.
*/
interface WorkspaceCatalogChange {
    readonly enabled?: boolean | undefined;
    readonly baseBranch?: string | undefined;
    readonly agentRoles?: readonly string[] | null | undefined;
    readonly delivery?: WorkspaceDelivery | undefined;
}

/**
The enablement flag a write asks for.

The rules are the ones `parseWorkspaceCatalog` enforces, checked here so a
write that could not be expressed is refused before it touches the file.
*/
function isEnabledFlag(value: unknown): boolean {
    if (typeof value !== "boolean") {
        throw new WorkspaceCatalogValidationError("A workspace enablement flag must be true or false.");
    }
    return value;
}

/**
The base branch a write asks for.
*/
function readBaseBranch(value: unknown): string {
    if (typeof value !== "string") {
        throw new WorkspaceCatalogValidationError("A workspace base branch must be a branch name.");
    }
    const baseBranch = value.trim();
    if (baseBranch.length === 0) {
        throw new WorkspaceCatalogValidationError("A workspace base branch must not be empty.");
    }
    return baseBranch;
}

/**
The role scope a write asks for.

A scope that is not configured and a scope that names no role are different
facts, and a scope that names the same role twice is not a scope at all:
the catalog's own parser refuses all three, and so does this.
*/
function readRoleScope(value: unknown): readonly string[] | null {
    if (value === null) return null;
    if (!Array.isArray(value)) {
        throw new WorkspaceCatalogValidationError("A workspace role scope must be a list of role names or null.");
    }
    const roles: string[] = [];
    for (const role of value) {
        if (typeof role !== "string") {
            throw new WorkspaceCatalogValidationError("A workspace role scope must be a list of role names or null.");
        }
        const trimmed = role.trim();
        if (trimmed.length === 0) {
            throw new WorkspaceCatalogValidationError("A workspace role scope must not name an empty role.");
        }
        if (roles.includes(trimmed)) {
            throw new WorkspaceCatalogValidationError(`A workspace role scope must not repeat the role ${trimmed}.`);
        }
        roles.push(trimmed);
    }
    return roles;
}

/**
The change a write asks for, validated against the catalog's own rules.

The rules are the ones `parseWorkspaceCatalog` enforces, checked here so a
write that could not be expressed is refused before it touches the file.
*/
function readCatalogUpdate(update: WorkspaceCatalogUpdate): WorkspaceCatalogChange {
    const change: {
        enabled?: boolean | undefined;
        baseBranch?: string | undefined;
        agentRoles?: readonly string[] | null | undefined;
        delivery?: WorkspaceDelivery | undefined;
    } = {};
    if (update.enabled !== undefined) {
        change.enabled = isEnabledFlag(update.enabled);
    }
    if (update.baseBranch !== undefined) {
        change.baseBranch = readBaseBranch(update.baseBranch);
    }
    if (update.agentRoles !== undefined) {
        change.agentRoles = readRoleScope(update.agentRoles);
    }
    if (update.delivery !== undefined) {
        if (!isWorkspaceDelivery(update.delivery)) {
            throw new WorkspaceCatalogValidationError("A workspace delivery must be local or github-pr.");
        }
        change.delivery = update.delivery;
    }
    if (Object.keys(change).length === 0) {
        throw new WorkspaceCatalogValidationError("A workspace update must change at least one of enablement, base branch, role scope or delivery.");
    }
    return change;
}

// Bound both the initial allocation and growth while a writer owns the
// lease. This is far above normal operator catalogs (thousands of entries).
const MAX_WRITABLE_CATALOG_BYTES = 16 * 1024 * 1024;
const CATALOG_LEASE_ATTEMPTS = 8;
const CATALOG_LEASE_BACKOFF_MS = 15;
const CATALOG_LEASE_WAIT = new Int32Array(new SharedArrayBuffer(4));

interface CatalogSnapshot {
    readonly bytes: Buffer;
    readonly mode: number;
    readonly dev: number;
    readonly ino: number;
}

function readCatalogSnapshot(file: string): CatalogSnapshot | null {
    let descriptor: number | undefined;
    try {
        const selected = lstatSync(file, { throwIfNoEntry: false });
        if (!selected) return null;
        if (selected.isSymbolicLink()) throw new WorkspaceCatalogValidationError("The workspace catalog must not be a symbolic link.");
        if (!selected.isFile()) throw new WorkspaceCatalogValidationError("The workspace catalog must be a regular file.");
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const before = fstatSync(descriptor);
        if (!before.isFile() || selected.dev !== before.dev || selected.ino !== before.ino) {
            throw new WorkspaceCatalogConflictError("The workspace catalog changed before it was opened.");
        }
        if (before.nlink !== 1) {
            throw new WorkspaceCatalogValidationError(
                "The workspace catalog has multiple hard links. Verify and remove an interrupted exclusive-creation staging link, if present, before retrying."
            );
        }
        if (before.size > MAX_WRITABLE_CATALOG_BYTES) {
            throw new WorkspaceCatalogValidationError("The workspace catalog exceeds the 16 MiB write capacity.");
        }
        const buffer = Buffer.alloc(before.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const length = readSync(descriptor, buffer, offset, buffer.length - offset, null);
            if (length === 0) break;
            offset += length;
        }
        const bytes = buffer.subarray(0, offset);
        const after = fstatSync(descriptor);
        const current = lstatSync(file, { throwIfNoEntry: false });
        if (
            before.dev !== after.dev ||
            before.ino !== after.ino ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            !current?.isFile() ||
            current.dev !== after.dev ||
            current.ino !== after.ino ||
            current.nlink !== 1 ||
            bytes.length !== after.size
        ) {
            throw new WorkspaceCatalogConflictError("The workspace catalog changed while it was read.");
        }
        return { bytes, mode: after.mode & 0o777, dev: after.dev, ino: after.ino };
    } catch (error) {
        if (error instanceof WorkspaceCatalogConflictError || error instanceof WorkspaceCatalogValidationError) throw error;
        throw new WorkspaceCatalogValidationError(`Workspace catalog could not be read: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
    }
}

interface CatalogTransaction {
    readonly file: string;
    readonly current: CatalogSnapshot | null;
    replace(document: Record<string, unknown>): string;
}

/**
All canonical writers share one host filesystem lease across processes.
The physical parent is stable across the catalog's atomic replacement, so
aliases cannot obtain independent leases by spelling the same path differently.
The revision check and replacement are in that same transaction.
*/
function withCatalogTransaction<Result>(catalogPath: string, canCreate: boolean, operation: (transaction: CatalogTransaction) => Result): Result {
    const requested = path.resolve(catalogPath);
    if (canCreate) mkdirSync(path.dirname(requested), { recursive: true });
    let file: string;
    let parent: string;
    let directory: Stats;
    try {
        // Canonicalize only the directory, never the authority-bearing leaf.
        // The snapshot rejects a final link rather than following it.
        parent = realpathSync(path.dirname(requested));
        file = path.join(parent, path.basename(requested));
        directory = lstatSync(parent);
    } catch (error) {
        throw new WorkspaceCatalogValidationError(`Workspace catalog could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    let lease: number | null = null;
    for (let attempt = 0; lease === null && attempt < CATALOG_LEASE_ATTEMPTS; attempt += 1) {
        if (attempt > 0) Atomics.wait(CATALOG_LEASE_WAIT, 0, 0, CATALOG_LEASE_BACKOFF_MS * attempt);
        try {
            lease = tryAcquireDirectoryLease(parent, "exclusive");
        } catch (error) {
            throw new WorkspaceCatalogValidationError(
                `The workspace catalog lease could not be acquired: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }
    if (lease === null) throw new WorkspaceCatalogConflictError("The workspace catalog is busy; retry after its current write settles.");
    try {
        const assertCurrentPath = (): void => {
            const currentDirectory = lstatSync(parent, { throwIfNoEntry: false });
            let observedParent: string | null = null;
            try {
                observedParent = realpathSync(path.dirname(requested));
            } catch {
                // The originally resolved authority no longer exists.
            }
            if (observedParent !== parent || currentDirectory?.dev !== directory.dev || currentDirectory.ino !== directory.ino) {
                throw new WorkspaceCatalogConflictError("The workspace catalog's physical path changed during the write.");
            }
        };
        assertCurrentPath();
        const current = readCatalogSnapshot(file);
        return operation({
            file: requested,
            current,
            replace(document) {
                parseWorkspaceCatalog(document);
                assertCurrentPath();
                const observed = readCatalogSnapshot(file);
                if (
                    current === null
                        ? observed !== null
                        : observed === null ||
                          current.dev !== observed.dev ||
                          current.ino !== observed.ino ||
                          current.mode !== observed.mode ||
                          !current.bytes.equals(observed.bytes)
                ) {
                    throw new WorkspaceCatalogConflictError("The workspace catalog changed before replacement, so the write was not applied.");
                }
                const text = `${JSON.stringify(document, null, 2)}\n`;
                if (Buffer.byteLength(text) > MAX_WRITABLE_CATALOG_BYTES) {
                    throw new WorkspaceCatalogValidationError("The workspace catalog exceeds the 16 MiB write capacity.");
                }
                try {
                    if (current === null) atomicCreateSync(file, text, { mode: 0o644 });
                    else atomicWriteSync(file, text, { mode: current.mode });
                } catch (error) {
                    if (current === null && (error as NodeJS.ErrnoException).code === "EEXIST") {
                        throw new WorkspaceCatalogConflictError("The workspace catalog was created after it was read, so the write was not applied.");
                    }
                    throw new WorkspaceCatalogValidationError(
                        `Workspace catalog could not be written: ${error instanceof Error ? error.message : String(error)}`
                    );
                }
                // The receipt belongs to the exact bytes committed while the
                // lease is held, not a later writer's revision.
                return workspaceCatalogRevision(Buffer.from(text));
            }
        });
    } finally {
        closeSync(lease);
    }
}

function requireCatalogSnapshot(transaction: CatalogTransaction): CatalogSnapshot {
    if (!transaction.current) throw new WorkspaceCatalogValidationError("Workspace catalog could not be read: file does not exist.");
    return transaction.current;
}

/**
Require the revision the caller decided on.
*/
function assertExpectedCatalogRevision(expectedRevision: string): void {
    if (!REVISION_PATTERN.test(expectedRevision)) {
        throw new WorkspaceCatalogValidationError("A workspace write must name the revision it was decided on.");
    }
}

/**
Reject a catalog that has moved since the caller read it.
*/
function assertCatalogRevision(bytes: Buffer, expectedRevision: string): void {
    if (workspaceCatalogRevision(bytes) !== expectedRevision) {
        throw new WorkspaceCatalogConflictError("The workspace catalog changed after it was read, so the write was not applied.");
    }
}

/**
The catalog's document, checked against the catalog's own rules.

A catalog that cannot be read as a catalog is not written: the write would
land in a file the catalog's own parser refuses, and the next reader would
find a broken catalog where a working one was.
*/
function readCatalogDocument(bytes: Buffer): Record<string, unknown> {
    let raw: unknown;
    try {
        raw = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch (error) {
        throw new WorkspaceCatalogValidationError(`Workspace catalog is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(raw) || !Array.isArray(raw.workspaces)) {
        throw new WorkspaceCatalogValidationError("Workspace catalog is invalid.");
    }
    try {
        parseWorkspaceCatalog(raw);
    } catch (error) {
        throw new WorkspaceCatalogValidationError(
            error instanceof WorkspaceCatalogError ? error.message : `Workspace catalog is invalid: ${String(error)}`
        );
    }
    return raw;
}

/**
The catalog's entry for one workspace.
*/
function findCatalogEntry(document: Record<string, unknown>, workspaceId: string): Record<string, unknown> {
    const id = workspaceId.trim();
    const entries = document.workspaces as readonly unknown[];
    const index = entries.findIndex((entry) => isRecord(entry) && typeof entry.id === "string" && entry.id.trim() === id);
    if (index === -1) {
        throw new WorkspaceCatalogUnknownWorkspaceError(`Workspace ${workspaceId} is not in the canonical catalog.`);
    }
    return entries[index] as Record<string, unknown>;
}

/**
Write one workspace's configuration to the canonical catalog.

The write is a compare-and-swap on the catalog's revision: the caller names
the revision it decided on, and a catalog that has moved since is refused
rather than overwritten. The file is rewritten in place -- same shape, same
key order, same indentation -- and replaced atomically, so a reader never
sees a half-written catalog and a diff shows the fields that changed.

The catalog's own rules are the rules this write obeys: an update that
could not be expressed is refused before the file is touched, and the
document the write produces is validated again before it lands.
*/
export function updateWorkspaceCatalogEntry(
    catalogPath: string,
    workspaceId: string,
    expectedRevision: string,
    update: WorkspaceCatalogUpdate
): WorkspaceCatalogWrite {
    assertExpectedCatalogRevision(expectedRevision);
    const change = readCatalogUpdate(update);
    return withCatalogTransaction(catalogPath, false, (transaction) => {
        const { bytes } = requireCatalogSnapshot(transaction);
        assertCatalogRevision(bytes, expectedRevision);
        const document = readCatalogDocument(bytes);
        const entry = findCatalogEntry(document, workspaceId);
        // The fields the catalog already declares are written in place, so the
        // document keeps the key order it was written in and the diff shows the
        // value that changed rather than a rewritten file.
        //
        // A field is reported as changed only when its value actually moved: a write
        // that sets a field to the value the catalog already holds changed nothing,
        // and saying it changed would put a change in the diff that did not happen.
        const changedFields: WorkspaceCatalogField[] = [];
        if (change.enabled !== undefined) {
            if (entry.enabled !== change.enabled) changedFields.push("enabled");
            entry.enabled = change.enabled;
        }
        if (change.baseBranch !== undefined) {
            if (entry.baseBranch !== change.baseBranch) changedFields.push("baseBranch");
            entry.baseBranch = change.baseBranch;
        }
        if (change.agentRoles !== undefined) {
            const next = change.agentRoles === null ? null : [...change.agentRoles];
            if (!isSameRoleScope(entry.agentRoles, next)) {
                changedFields.push("agentRoles");
            }
            entry.agentRoles = next;
        }
        if (change.delivery !== undefined) {
            if (change.delivery === "github-pr" && entry.kind === "local") {
                throw new WorkspaceCatalogValidationError("Only a GitHub workspace can deliver through pull requests.");
            }
            // An entry that says nothing already delivers locally.
            if ((entry.delivery ?? "local") !== change.delivery) {
                changedFields.push("delivery");
                entry.delivery = change.delivery;
            }
        }
        const workspace = readWorkspaceEntry(entry);
        const written = transaction.replace(document);
        return {
            revision: written,
            workspace,
            changed: written !== expectedRevision,
            changedFields
        };
    });
}

/**
Whether two role scopes name the same roles in the same order.

A scope is a list, and the list is the scope: a scope that names the same
roles in a different order is a different list, and the write reports it as
the change it is. The current scope is read from the document as it stands,
so it is whatever the catalog holds -- a list of names, or null.
*/
function isSameRoleScope(current: unknown, next: readonly string[] | null): boolean {
    if (next === null) return current === null;
    if (!Array.isArray(current)) return false;
    return current.length === next.length && current.every((role, index) => role === next[index]);
}

/**
Whether a workspace's role scope admits an agent.

A scope of `null` means the workspace declares no role scope, so every
agent may work there; a scope that names roles admits only those. The
catalog's own type says so ("null means workspace role scope has not been
configured"), and the scheduler and the runtime's configuration health
already read it that way.
*/
function doesWorkspaceAdmitRole(workspace: WorkspaceCatalogEntry, agentRole: string): boolean {
    if (workspace.agentRoles === null) return true;
    return workspace.agentRoles.includes(agentRole);
}

/**
The workspace a target repository names, when it may be worked on.

Every reason is a refusal: an unknown repository, a disabled one, a base
branch that does not match the registry and a role the workspace does not
allow are all "not this workspace".
*/
export function resolveTarget(
    catalog: WorkspaceCatalog,
    repositoryId: string,
    options: {
        readonly baseBranch?: string | undefined;
        readonly agentRole?: string | undefined;
    } = {}
):
    | { readonly ok: true; readonly workspace: WorkspaceCatalogEntry }
    | {
          readonly ok: false;
          readonly reason: string;
      } {
    if (typeof repositoryId !== "string" || !WORKSPACE_ID_PATTERN.test(repositoryId)) {
        return {
            ok: false,
            reason: "target_repository must use the owner/name form."
        };
    }
    const workspace = catalog.workspaces.get(repositoryId);
    if (!workspace) {
        return {
            ok: false,
            reason: `Unconfigured target repository: ${repositoryId}`
        };
    }
    if (!workspace.enabled) {
        return {
            ok: false,
            reason: `target_repository is disabled in the canonical workspace catalog: ${repositoryId}`
        };
    }
    if (!isGithubCatalogEntry(workspace)) {
        return {
            ok: false,
            reason: `target_repository is local-only and excluded from GitHub workflows: ${repositoryId}`
        };
    }
    const { baseBranch, agentRole } = options;
    if (typeof baseBranch === "string" && baseBranch.length > 0 && workspace.baseBranch !== baseBranch) {
        return {
            ok: false,
            reason: `base_branch must match the Workspace registry for ${repositoryId}.`
        };
    }
    if (typeof agentRole === "string" && agentRole.length > 0 && !doesWorkspaceAdmitRole(workspace, agentRole)) {
        return {
            ok: false,
            reason: `agent '${agentRole}' is not allowed for workspace ${repositoryId}.`
        };
    }
    return { ok: true, workspace };
}

/**
The workspace a prompt repository names, when it may be read from.
*/
function resolvePrompt(
    catalog: WorkspaceCatalog,
    repositoryId: string
):
    | { readonly ok: true; readonly workspace: WorkspaceCatalogEntry }
    | {
          readonly ok: false;
          readonly reason: string;
      } {
    if (typeof repositoryId !== "string" || !WORKSPACE_ID_PATTERN.test(repositoryId)) {
        return {
            ok: false,
            reason: "prompt_repository must use the owner/name form."
        };
    }
    const workspace = catalog.workspaces.get(repositoryId);
    if (!workspace) {
        return {
            ok: false,
            reason: `prompt_repository is not present in the canonical workspace catalog: ${repositoryId}`
        };
    }
    if (!workspace.enabled) {
        return {
            ok: false,
            reason: `prompt_repository is not enabled in the canonical workspace catalog: ${repositoryId}`
        };
    }
    if (!isGithubCatalogEntry(workspace)) {
        return {
            ok: false,
            reason: `prompt_repository is local-only and cannot host GitHub prompts: ${repositoryId}`
        };
    }
    return { ok: true, workspace };
}

/**
The ids of the GitHub workspaces a scheduled run may dispatch to.
*/
export function listEnabled(catalog: WorkspaceCatalog): readonly string[] {
    return catalog.list.filter((workspace) => workspace.enabled && isGithubCatalogEntry(workspace)).map((workspace) => workspace.id);
}

/**
Initialize an empty workspace catalog file when absent without overwriting existing entries.
*/
export function ensureWorkspaceCatalogFile(catalogPath: string): {
    readonly path: string;
    readonly created: boolean;
    readonly revision: string;
} {
    return withCatalogTransaction(catalogPath, true, (transaction) => {
        if (transaction.current === null) {
            return {
                path: transaction.file,
                created: true,
                revision: transaction.replace({ schema: WORKSPACE_CATALOG_SCHEMA, workspaces: [] })
            };
        }
        readCatalogDocument(transaction.current.bytes);
        return {
            path: transaction.file,
            created: false,
            revision: workspaceCatalogRevision(transaction.current.bytes)
        };
    });
}

/**
Add or replace one validated workspace entry in a catalog file atomically.

The caller must name the catalog revision it read. A stale revision is
rejected before the file is changed.
*/
export function upsertWorkspaceCatalogEntry(
    catalogPath: string,
    entryInput: WorkspaceCatalogEntry,
    expectedRevision: string | null
): { readonly path: string; readonly workspace: WorkspaceCatalogEntry; readonly created: boolean; readonly revision: string } {
    const normalized = readWorkspaceEntry(entryInput);
    return withCatalogTransaction(catalogPath, expectedRevision === null, (transaction) => {
        if (expectedRevision === null) {
            if (transaction.current !== null)
                throw new WorkspaceCatalogConflictError("The workspace catalog was created after it was read, so the write was not applied.");
            return {
                path: transaction.file,
                workspace: normalized,
                created: true,
                revision: transaction.replace({ schema: WORKSPACE_CATALOG_SCHEMA, workspaces: [normalized] })
            };
        }
        assertExpectedCatalogRevision(expectedRevision);
        const { bytes } = requireCatalogSnapshot(transaction);
        assertCatalogRevision(bytes, expectedRevision);
        const document = readCatalogDocument(bytes);
        const rawEntries = [...(document.workspaces as unknown[])];
        const index = rawEntries.findIndex(
            (candidate) => isRecord(candidate) && typeof candidate.id === "string" && candidate.id.trim() === normalized.id
        );
        const isCreated = index === -1;
        if (isCreated) {
            rawEntries.push(normalized);
        } else {
            rawEntries[index] = normalized;
        }
        const nextDocument = { ...document, workspaces: rawEntries };
        return {
            path: transaction.file,
            workspace: normalized,
            created: isCreated,
            revision: transaction.replace(nextDocument)
        };
    });
}

/**
Remove one workspace entry from a catalog file atomically.

The caller must name the catalog revision it read. A stale revision is
rejected before the file is changed.
*/
export function removeWorkspaceCatalogEntry(
    catalogPath: string,
    workspaceId: string,
    expectedRevision: string
): { readonly path: string; readonly removed: boolean; readonly revision: string } {
    assertExpectedCatalogRevision(expectedRevision);
    return withCatalogTransaction(catalogPath, false, (transaction) => {
        const { bytes } = requireCatalogSnapshot(transaction);
        assertCatalogRevision(bytes, expectedRevision);
        const document = readCatalogDocument(bytes);
        const targetId = workspaceId.trim();
        const rawEntries = document.workspaces as unknown[];
        const filtered = rawEntries.filter(
            (candidate) => !isRecord(candidate) || typeof candidate.id !== "string" || candidate.id.trim() !== targetId
        );
        if (filtered.length === rawEntries.length) {
            return {
                path: transaction.file,
                removed: false,
                revision: workspaceCatalogRevision(bytes)
            };
        }
        const nextDocument = { ...document, workspaces: filtered };
        return {
            path: transaction.file,
            removed: true,
            revision: transaction.replace(nextDocument)
        };
    });
}

function parseCliOptions(tokens: readonly string[]): {
    readonly baseBranch?: string | undefined;
    readonly agentRole?: string | undefined;
} {
    const options: { baseBranch?: string; agentRole?: string } = {};
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === "--base-branch") {
            options.baseBranch = tokens[index + 1] ?? "";
            index += 1;
        } else if (token === "--agent-role") {
            options.agentRole = tokens[index + 1] ?? "";
            index += 1;
        } else {
            throw new WorkspaceCatalogError(`Unknown option: ${token}`);
        }
    }
    return options;
}

function loadCliCatalog(catalogPath: string): WorkspaceCatalog {
    return loadWorkspaceCatalog(catalogPath, process.env.AUTODEV_WORKSPACES_JSON);
}

function runCli(argv: readonly string[]): void {
    const [command, ...rest] = argv;
    switch (command) {
        case "load": {
            const [catalogPath] = rest;
            if (!catalogPath) {
                throw new WorkspaceCatalogError("load requires <catalogPath>");
            }
            loadCliCatalog(catalogPath);
            return;
        }
        case "resolve-target": {
            const [catalogPath, repositoryId, ...optionTokens] = rest;
            if (!catalogPath || !repositoryId) {
                throw new WorkspaceCatalogError("resolve-target requires <catalogPath> <repoId>");
            }
            const catalog = loadCliCatalog(catalogPath);
            const result = resolveTarget(catalog, repositoryId, parseCliOptions(optionTokens));
            if (!result.ok) {
                throw new WorkspaceCatalogError(result.reason);
            }
            process.stdout.write(`${JSON.stringify(result.workspace)}\n`);
            return;
        }
        case "resolve-prompt": {
            const [catalogPath, repositoryId] = rest;
            if (!catalogPath || !repositoryId) {
                throw new WorkspaceCatalogError("resolve-prompt requires <catalogPath> <repoId>");
            }
            const catalog = loadCliCatalog(catalogPath);
            const result = resolvePrompt(catalog, repositoryId);
            if (!result.ok) {
                throw new WorkspaceCatalogError(result.reason);
            }
            process.stdout.write(`${JSON.stringify(result.workspace)}\n`);
            return;
        }
        case "list-enabled": {
            const [catalogPath] = rest;
            if (!catalogPath) {
                throw new WorkspaceCatalogError("list-enabled requires <catalogPath>");
            }
            const catalog = loadCliCatalog(catalogPath);
            process.stdout.write(`${JSON.stringify(listEnabled(catalog))}\n`);
            return;
        }
        default: {
            throw new WorkspaceCatalogError(`Unknown command: ${command ?? ""}`);
        }
    }
}

const invokedDirectly =
    process.argv[1] !== undefined &&
    (() => {
        try {
            return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
        } catch {
            return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
        }
    })();

function runCliEntrypoint(): void {
    try {
        runCli(process.argv.slice(2));
    } catch (error) {
        const message =
            error instanceof WorkspaceCatalogError
                ? error.message
                : `Workspace catalog CLI failed: ${error instanceof Error ? error.message : String(error)}`;
        process.stderr.write(`${message}\n`);
        process.exitCode = 1;
    }
}

if (invokedDirectly) {
    runCliEntrypoint();
}
