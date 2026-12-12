/**
Workspaces-owned, owner-only local persistence for exact playtest approvals.

One current approval revision per canonical workspace, kept in a
`PrivateWorkspaceRecordStore` outside every repository, so a workspace agent
that edits its checkout cannot approve its own playtests.
*/
import { homedir } from "node:os";
import path from "node:path";

import { assertWorkspacePlaytestApproval, type WorkspacePlaytestApproval } from "@simulatorlife/autodev-core";

import { assertCanonicalWorkspaceId, PrivateWorkspaceRecordStore, PrivateWorkspaceRecordStoreError } from "./private-workspace-record-store.ts";

export function defaultWorkspacePlaytestApprovalRoot(environment: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    return path.join(codexHome, "workspaces", "playtesting-approvals");
}

export class WorkspacePlaytestApprovalConflictError extends Error {
    readonly expectedRevision: number | null;
    readonly actualRevision: number | null;

    constructor(expectedRevision: number | null, actualRevision: number | null) {
        super("Workspace playtest approval changed; reload it before writing.");
        this.name = "WorkspacePlaytestApprovalConflictError";
        this.expectedRevision = expectedRevision;
        this.actualRevision = actualRevision;
    }
}

export class WorkspacePlaytestApprovalRepository {
    private readonly store: PrivateWorkspaceRecordStore;

    constructor(rootDirectory: string = defaultWorkspacePlaytestApprovalRoot()) {
        this.store = new PrivateWorkspaceRecordStore(rootDirectory, "approval.json");
    }

    private write(approval: WorkspacePlaytestApproval): void {
        this.store.write(approval.workspaceId, JSON.stringify(approval) + "\n");
    }

    rootDirectory(): string {
        return this.store.rootDirectory();
    }

    read(workspaceId: string): WorkspacePlaytestApproval | null {
        const text = this.store.read(workspaceId);
        if (text === null) return null;
        let value: unknown;
        try {
            value = JSON.parse(text) as unknown;
            assertWorkspacePlaytestApproval(value);
        } catch (error) {
            throw new PrivateWorkspaceRecordStoreError("Workspace approval record is invalid or unreadable.", error);
        }
        if (value.workspaceId !== workspaceId) {
            throw new PrivateWorkspaceRecordStoreError("Workspace approval does not match its workspace.");
        }
        return value;
    }

    approve(approval: WorkspacePlaytestApproval, expectedRevision: number | null): WorkspacePlaytestApproval {
        assertWorkspacePlaytestApproval(approval);
        const current = this.read(approval.workspaceId);
        const actualRevision = current?.revision ?? null;
        if (actualRevision !== expectedRevision) {
            throw new WorkspacePlaytestApprovalConflictError(expectedRevision, actualRevision);
        }
        if (current !== null && current.revokedAt === null) {
            throw new WorkspacePlaytestApprovalConflictError(expectedRevision, actualRevision);
        }
        const next: WorkspacePlaytestApproval = {
            ...approval,
            revision: (actualRevision ?? 0) + 1
        };
        assertWorkspacePlaytestApproval(next);
        this.write(next);
        return next;
    }

    revoke(
        workspaceId: string,
        approvalId: string,
        expectedRevision: number,
        revokedAt: string,
        revokedBy: string,
        revocationReason: string
    ): WorkspacePlaytestApproval {
        assertCanonicalWorkspaceId(workspaceId);
        const current = this.read(workspaceId);
        if (current === null || current.approvalId !== approvalId) {
            throw new WorkspacePlaytestApprovalConflictError(expectedRevision, null);
        }
        if (current.revision !== expectedRevision || current.revokedAt !== null) {
            throw new WorkspacePlaytestApprovalConflictError(expectedRevision, current.revision);
        }
        if (!Number.isFinite(Date.parse(revokedAt))) {
            throw new TypeError("Approval revocation timestamp is invalid.");
        }
        const next: WorkspacePlaytestApproval = {
            ...current,
            revision: current.revision + 1,
            revokedAt,
            revokedBy,
            revocationReason
        };
        assertWorkspacePlaytestApproval(next);
        this.write(next);
        return next;
    }
}
