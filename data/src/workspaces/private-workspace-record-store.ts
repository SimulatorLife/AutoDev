/**
Owner-only local persistence for one record per canonical workspace.

Workspaces keeps operator approvals here, outside every repository: a record
lives in a 0700 directory named by a one-way digest of the workspace id, so a
repository name never becomes a path segment, and every read refuses symlinks
and anything that resolves outside the store's own root.
*/
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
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
    private readonly root: string;
    private readonly fileName: string;

    constructor(rootDirectory: string, fileName: string) {
        const absolute = path.resolve(rootDirectory);
        if (!existsSync(absolute)) mkdirSync(absolute, { recursive: true, mode: OWNER_DIRECTORY_MODE });
        const info = lstatSync(absolute);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new PrivateWorkspaceRecordStoreError("Record store root must be a real local directory.");
        this.root = realpathSync(absolute);
        if (this.root !== absolute) throw new PrivateWorkspaceRecordStoreError("Record store root must not resolve through a symlink.");
        chmodSync(this.root, OWNER_DIRECTORY_MODE);
        this.fileName = fileName;
    }

    rootDirectory(): string {
        return this.root;
    }

    private directory(workspaceId: string): string {
        assertCanonicalWorkspaceId(workspaceId);
        return path.join(this.root, createHash("sha256").update(workspaceId).digest("hex"));
    }

    read(workspaceId: string): string | null {
        const directory = this.directory(workspaceId);
        if (!existsSync(directory)) return null;
        ensurePrivateDirectory(directory, this.root);
        const file = path.join(directory, this.fileName);
        let info: ReturnType<typeof lstatSync>;
        try {
            info = lstatSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw new PrivateWorkspaceRecordStoreError("Workspace record could not be inspected.", error);
        }
        if (!info.isFile() || info.isSymbolicLink()) throw new PrivateWorkspaceRecordStoreError("Workspace record must be a regular non-symlink file.");
        chmodSync(file, OWNER_FILE_MODE);
        return readFileSync(file, "utf8");
    }

    write(workspaceId: string, content: string): void {
        const directory = this.directory(workspaceId);
        ensurePrivateDirectory(directory, this.root);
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
        const directory = this.directory(workspaceId);
        if (!existsSync(directory)) return false;
        ensurePrivateDirectory(directory, this.root);
        const file = path.join(directory, this.fileName);
        if (!existsSync(file)) return false;
        rmSync(file);
        return true;
    }
}
