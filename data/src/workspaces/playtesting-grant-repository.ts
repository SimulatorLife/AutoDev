/**
Workspaces-owned local persistence for the one Playtesting grant a workspace
may have.

The grant lives under the Codex home, never in the repository, so a workspace
agent that edits its checkout cannot grant itself anything. Each one is an
owner-only file in a directory named by a one-way digest of the workspace id,
so a repository name never becomes a path segment, and every read refuses
symlinks and anything that resolves outside the store's own root.
*/
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { assertWorkspacePlaytestingGrant, type WorkspacePlaytestingGrant } from "@simulatorlife/autodev-core";

import { atomicWriteSync } from "../files/atomic-write.ts";
import { isPathWithin } from "../files/path-containment.ts";

const GRANT_FILE = "grant.json";
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const OWNER_DIRECTORY_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;

export function defaultWorkspacePlaytestingGrantRoot(environment: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    return path.join(codexHome, "workspaces", "playtesting-grants");
}

export class WorkspacePlaytestingGrantConflictError extends Error {
    readonly expectedRevision: number | null;
    readonly actualRevision: number | null;

    constructor(expectedRevision: number | null, actualRevision: number | null) {
        super("The Playtesting grant changed; reload it before writing.");
        this.name = "WorkspacePlaytestingGrantConflictError";
        this.expectedRevision = expectedRevision;
        this.actualRevision = actualRevision;
    }
}

/**
The grant could not be stored or trusted as read.
*/
export class WorkspacePlaytestingGrantStoreError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message, cause === undefined ? {} : { cause });
        this.name = "WorkspacePlaytestingGrantStoreError";
    }
}

function assertOwnerDirectory(directory: string, root: string): void {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !isPathWithin(root, realpathSync(directory))) {
        throw new WorkspacePlaytestingGrantStoreError("Playtesting grant directories must be real directories inside their store.");
    }
    chmodSync(directory, OWNER_DIRECTORY_MODE);
}

export class WorkspacePlaytestingGrantRepository {
    private readonly configuredRoot: string;

    /**
  Nothing is created until a grant is approved.
  */
    constructor(rootDirectory: string = defaultWorkspacePlaytestingGrantRoot()) {
        this.configuredRoot = path.resolve(rootDirectory);
    }

    /**
  The store's real root, or null when nothing was ever stored.
  */
    private root(): string | null {
        if (!existsSync(this.configuredRoot)) return null;
        const root = realpathSync(this.configuredRoot);
        if (!statSync(root).isDirectory()) throw new WorkspacePlaytestingGrantStoreError("The Playtesting grant store must be a directory.");
        chmodSync(root, OWNER_DIRECTORY_MODE);
        return root;
    }

    private directory(root: string, workspaceId: string): string {
        if (!WORKSPACE_ID_PATTERN.test(workspaceId)) throw new TypeError("Workspace id must be a canonical owner/repository key.");
        return path.join(root, createHash("sha256").update(workspaceId).digest("hex"));
    }

    private readText(workspaceId: string): string | null {
        const directory = this.directory(this.root() ?? this.configuredRoot, workspaceId);
        if (!existsSync(directory)) return null;
        assertOwnerDirectory(directory, this.rootDirectory());
        const file = path.join(directory, GRANT_FILE);
        const info = lstatSync(file, { throwIfNoEntry: false });
        if (info === undefined) return null;
        if (!info.isFile()) throw new WorkspacePlaytestingGrantStoreError("The Playtesting grant must be a regular non-symlink file.");
        chmodSync(file, OWNER_FILE_MODE);
        return readFileSync(file, "utf8");
    }

    private write(grant: WorkspacePlaytestingGrant): WorkspacePlaytestingGrant {
        assertWorkspacePlaytestingGrant(grant);
        mkdirSync(this.configuredRoot, { recursive: true, mode: OWNER_DIRECTORY_MODE });
        const root = this.rootDirectory();
        const directory = this.directory(root, grant.workspaceId);
        mkdirSync(directory, { recursive: true, mode: OWNER_DIRECTORY_MODE });
        assertOwnerDirectory(directory, root);
        try {
            atomicWriteSync(path.join(directory, GRANT_FILE), JSON.stringify(grant) + "\n", { mode: OWNER_FILE_MODE });
        } catch (error) {
            throw new WorkspacePlaytestingGrantStoreError("The Playtesting grant could not be written.", error);
        }
        return grant;
    }

    rootDirectory(): string {
        return this.root() ?? this.configuredRoot;
    }

    /**
  The stored grant, revoked or not. A record that cannot be read or does not
  belong to the workspace throws; it is never treated as no grant.
  */
    read(workspaceId: string): WorkspacePlaytestingGrant | null {
        const text = this.readText(workspaceId);
        if (text === null) return null;
        let grant: unknown;
        try {
            grant = JSON.parse(text);
            assertWorkspacePlaytestingGrant(grant);
        } catch (error) {
            throw new WorkspacePlaytestingGrantStoreError("Playtesting grant is invalid or unreadable.", error);
        }
        if (grant.workspaceId !== workspaceId) {
            throw new WorkspacePlaytestingGrantStoreError("Playtesting grant does not match its workspace.");
        }
        return grant;
    }

    /**
  Store a new grant. A grant in force must be revoked before it is replaced,
  so every change of terms ends the runs admitted under the old ones.
  */
    approve(grant: WorkspacePlaytestingGrant, expectedRevision: number | null): WorkspacePlaytestingGrant {
        assertWorkspacePlaytestingGrant(grant);
        const current = this.read(grant.workspaceId);
        const actualRevision = current?.revision ?? null;
        if (actualRevision !== expectedRevision || current?.revokedAt === null) {
            throw new WorkspacePlaytestingGrantConflictError(expectedRevision, actualRevision);
        }
        return this.write({ ...grant, revision: (actualRevision ?? 0) + 1 });
    }

    revoke(
        identity: { readonly workspaceId: string; readonly grantId: string; readonly expectedRevision: number },
        revocation: Pick<WorkspacePlaytestingGrant, "revokedAt" | "revokedBy" | "revocationReason">
    ): WorkspacePlaytestingGrant {
        const current = this.read(identity.workspaceId);
        if (
            current === null ||
            current.grantId !== identity.grantId ||
            current.revision !== identity.expectedRevision ||
            current.revokedAt !== null ||
            revocation.revokedAt === null
        ) {
            throw new WorkspacePlaytestingGrantConflictError(identity.expectedRevision, current?.revision ?? null);
        }
        return this.write({ ...current, ...revocation, revision: current.revision + 1 });
    }
}
