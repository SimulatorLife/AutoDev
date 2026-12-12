/**
Owner-only local persistence for one record per canonical workspace.

Workspaces keeps operator approvals here, outside every repository: a record
lives in a 0700 directory named by a one-way digest of the workspace id, so a
repository name never becomes a path segment, and every read refuses symlinks
and anything that resolves outside the store's own root.
*/
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "../files/atomic-write.ts";
import { isPathWithin } from "../files/path-containment.ts";

const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const OWNER_DIRECTORY_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;

export class PrivateWorkspaceRecordStoreError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message, cause === undefined ? {} : { cause });
        this.name = "PrivateWorkspaceRecordStoreError";
    }
}

export function assertCanonicalWorkspaceId(workspaceId: string): void {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw new TypeError("Workspace id must be a canonical owner/repository key.");
    }
}

function ensurePrivateDirectory(directory: string, root: string): void {
    if (!isPathWithin(root, directory)) throw new PrivateWorkspaceRecordStoreError("Record directory escaped its store root.");
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: OWNER_DIRECTORY_MODE });
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new PrivateWorkspaceRecordStoreError("Record directories must be real directories, not symlinks.");
    }
    if (!isPathWithin(root, realpathSync(directory))) throw new PrivateWorkspaceRecordStoreError("Record directory resolves outside its store root.");
    chmodSync(directory, OWNER_DIRECTORY_MODE);
}

export class PrivateWorkspaceRecordStore {
    private readonly configuredRoot: string;
    private readonly fileName: string;

    /**
  Nothing is created until a record is written: reading a store that was
  never written finds no record.
  */
    constructor(rootDirectory: string, fileName: string) {
        this.configuredRoot = path.resolve(rootDirectory);
        this.fileName = fileName;
    }

    /**
  The store's real root, created owner-only when `shouldCreate` is set;
  null when it does not exist and `shouldCreate` is not set.
  */
    private root(shouldCreate: boolean): string | null {
        if (!existsSync(this.configuredRoot)) {
            if (!shouldCreate) return null;
            mkdirSync(this.configuredRoot, { recursive: true, mode: OWNER_DIRECTORY_MODE });
        }
        const root = realpathSync(this.configuredRoot);
        if (!statSync(root).isDirectory()) throw new PrivateWorkspaceRecordStoreError("Record store root must be a directory.");
        chmodSync(root, OWNER_DIRECTORY_MODE);
        return root;
    }

    private directory(root: string, workspaceId: string): string {
        return path.join(root, createHash("sha256").update(workspaceId).digest("hex"));
    }

    rootDirectory(): string {
        return this.root(false) ?? this.configuredRoot;
    }

    read(workspaceId: string): string | null {
        assertCanonicalWorkspaceId(workspaceId);
        const root = this.root(false);
        if (root === null) return null;
        const directory = this.directory(root, workspaceId);
        if (!existsSync(directory)) return null;
        ensurePrivateDirectory(directory, root);
        const file = path.join(directory, this.fileName);
        let info: ReturnType<typeof lstatSync>;
        try {
            info = lstatSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw new PrivateWorkspaceRecordStoreError("Workspace record could not be inspected.", error);
        }
        if (!info.isFile() || info.isSymbolicLink())
            throw new PrivateWorkspaceRecordStoreError("Workspace record must be a regular non-symlink file.");
        chmodSync(file, OWNER_FILE_MODE);
        return readFileSync(file, "utf8");
    }

    write(workspaceId: string, content: string): void {
        assertCanonicalWorkspaceId(workspaceId);
        const root = this.root(true)!;
        const directory = this.directory(root, workspaceId);
        ensurePrivateDirectory(directory, root);
        try {
            atomicWriteSync(path.join(directory, this.fileName), content, { mode: OWNER_FILE_MODE });
        } catch (error) {
            throw new PrivateWorkspaceRecordStoreError("Workspace record could not be written atomically.", error);
        }
    }

    /**
  Remove the record. Returns whether one existed.
  */
    remove(workspaceId: string): boolean {
        assertCanonicalWorkspaceId(workspaceId);
        const root = this.root(false);
        if (root === null) return false;
        const directory = this.directory(root, workspaceId);
        if (!existsSync(directory)) return false;
        ensurePrivateDirectory(directory, root);
        const file = path.join(directory, this.fileName);
        if (!existsSync(file)) return false;
        rmSync(file);
        return true;
    }
}
