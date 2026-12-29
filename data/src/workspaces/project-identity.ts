import { createHash } from "node:crypto";
import { statSync } from "node:fs";

import { resolveExistingPhysicalDirectory } from "../files/path-containment.ts";
import {
    nearestRepositoryBoundary,
    readRepositoryCommonDirectory,
    readRepositoryHeadState,
    readRepositoryWorkspaceId
} from "./repository-identity.ts";

export type ProjectIdentityKind = "git" | "directory";

export interface ProjectDirectoryIdentity {
    readonly device: string;
    readonly inode: string;
}

/**
Observed project identity and checkout state. Remote metadata is descriptive
evidence only; this record contains no operator permissions or entitlements.
*/
export interface ProjectIdentity {
    readonly projectId: string;
    readonly checkoutId: string;
    readonly kind: ProjectIdentityKind;
    readonly projectIdentity: ProjectDirectoryIdentity;
    readonly checkoutIdentity: ProjectDirectoryIdentity;
    readonly projectRoot: string;
    readonly checkoutRoot: string;
    readonly currentBranch: string | null;
    readonly detached: boolean;
    readonly remoteRepositoryId: string | null;
}

export class ProjectIdentityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ProjectIdentityError";
    }
}

function identityHash(namespace: string, identity: ProjectDirectoryIdentity): string {
    return createHash("sha256").update(namespace).update("\0").update(identity.device).update("\0").update(identity.inode).digest("hex");
}

/**
Return the deterministic project ID for a physical Git common directory or
non-Git project directory identity.
*/
export function projectIdForIdentity(kind: ProjectIdentityKind, identity: ProjectDirectoryIdentity): string {
    return `project-${identityHash(kind, identity)}`;
}

/**
Return the deterministic ID for one exact physical checkout directory.
*/
export function checkoutIdForIdentity(identity: ProjectDirectoryIdentity): string {
    return `checkout-${identityHash("checkout", identity)}`;
}

export function physicalProjectDirectoryIdentity(directory: string): ProjectDirectoryIdentity {
    try {
        const resolvedDirectory = resolveExistingPhysicalDirectory(directory);
        const info = statSync(resolvedDirectory, { bigint: true });
        if (info.ino === 0n) throw new ProjectIdentityError("Project checkout root has no stable physical identity.");
        return { device: info.dev.toString(), inode: info.ino.toString() };
    } catch (error) {
        if (error instanceof ProjectIdentityError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
            throw new ProjectIdentityError("Project checkout root must be a directory.");
        }
        throw new ProjectIdentityError("Project checkout root is unavailable.");
    }
}

/**
Confirm that a physical directory is owned by the current user and cannot be
modified by other users. Ownership cannot be established on platforms without
the POSIX user identity API, so those platforms fail closed for enrollment.
*/
export function isUserControlledProjectDirectory(directory: string): boolean {
    if (typeof process.getuid !== "function") return false;
    try {
        const resolvedDirectory = resolveExistingPhysicalDirectory(directory);
        const info = statSync(resolvedDirectory, { bigint: true });
        return info.isDirectory() && info.uid === BigInt(process.getuid()) && (info.mode & 0o022n) === 0n;
    } catch {
        return false;
    }
}

function physicalDirectory(directory: string): string {
    try {
        return resolveExistingPhysicalDirectory(directory);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
            throw new ProjectIdentityError("Project selection must be a directory.");
        }
        throw new ProjectIdentityError("Project selection is unavailable.");
    }
}

/**
Identify one physical project checkout without consulting the operator
Workspace Catalog. Linked worktrees share projectId through their validated
common Git directory and keep distinct checkout IDs and roots.
*/
export function identifyProject(checkoutPath: string): ProjectIdentity {
    const selection = physicalDirectory(checkoutPath);
    const { root: repositoryRoot, status: boundaryStatus } = nearestRepositoryBoundary(selection);
    if (boundaryStatus === "unavailable") throw new ProjectIdentityError("Git checkout metadata could not be inspected safely.");
    if (boundaryStatus === "absent") {
        const identity = physicalProjectDirectoryIdentity(selection);
        return {
            projectId: projectIdForIdentity("directory", identity),
            checkoutId: checkoutIdForIdentity(identity),
            kind: "directory",
            projectIdentity: identity,
            checkoutIdentity: identity,
            projectRoot: selection,
            checkoutRoot: selection,
            currentBranch: null,
            detached: false,
            remoteRepositoryId: null
        };
    }

    const commonDirectory = readRepositoryCommonDirectory(repositoryRoot);
    if (commonDirectory === null) {
        throw new ProjectIdentityError("Git checkout metadata could not be resolved safely.");
    }
    const head = readRepositoryHeadState(repositoryRoot);
    if (head.status === "unavailable") {
        throw new ProjectIdentityError("Git checkout branch state could not be read safely.");
    }
    const projectIdentity = physicalProjectDirectoryIdentity(commonDirectory);
    const checkoutIdentity = physicalProjectDirectoryIdentity(repositoryRoot);
    return {
        projectId: projectIdForIdentity("git", projectIdentity),
        checkoutId: checkoutIdForIdentity(checkoutIdentity),
        kind: "git",
        projectIdentity,
        checkoutIdentity,
        projectRoot: commonDirectory,
        checkoutRoot: repositoryRoot,
        currentBranch: head.status === "branch" ? head.branch : null,
        detached: head.status === "detached",
        remoteRepositoryId: readRepositoryWorkspaceId(repositoryRoot)
    };
}
