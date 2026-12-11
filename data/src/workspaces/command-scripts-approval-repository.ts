/**
Workspaces-owned operator approvals for the scripts a workspace's
`autodev.jsonc` offers to `run_script`.

The approvals live under the Codex home, never in the repository, so a
workspace agent that edits its checkout cannot approve its own scripts.
*/
import { homedir } from "node:os";
import path from "node:path";

import {
    parseWorkspaceCommandScriptsApproval,
    serializeWorkspaceCommandScriptsApproval,
    WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA,
    type WorkspaceCommandScriptsApproval,
    type WorkspaceScriptEntry
} from "@simulatorlife/autodev-core";

import { PrivateWorkspaceRecordStore, PrivateWorkspaceRecordStoreError } from "./private-workspace-record-store.ts";

export function defaultWorkspaceCommandScriptsApprovalRoot(environment: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    return path.join(codexHome, "workspaces", "command-script-approvals");
}

export class WorkspaceCommandScriptsApprovalRepository {
    private readonly store: PrivateWorkspaceRecordStore;

    constructor(rootDirectory: string = defaultWorkspaceCommandScriptsApprovalRoot()) {
        this.store = new PrivateWorkspaceRecordStore(rootDirectory, "approval.json");
    }

    rootDirectory(): string {
        return this.store.rootDirectory();
    }

    read(workspaceId: string): WorkspaceCommandScriptsApproval | null {
        const text = this.store.read(workspaceId);
        if (text === null) return null;
        let approval: WorkspaceCommandScriptsApproval;
        try {
            approval = parseWorkspaceCommandScriptsApproval(JSON.parse(text) as unknown);
        } catch (error) {
            throw new PrivateWorkspaceRecordStoreError("Command scripts approval is invalid or unreadable.", error);
        }
        if (approval.workspaceId !== workspaceId) {
            throw new PrivateWorkspaceRecordStoreError("Command scripts approval does not match its workspace.");
        }
        return approval;
    }

    /**
  Replace the workspace's approval with exactly these script entries.
  */
    approve(workspaceId: string, scripts: Readonly<Record<string, WorkspaceScriptEntry>>, approvedAt: string): WorkspaceCommandScriptsApproval {
        const stored = serializeWorkspaceCommandScriptsApproval({
            schema: WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA,
            workspaceId,
            scripts,
            approvedAt
        });
        const approval = parseWorkspaceCommandScriptsApproval(stored);
        this.store.write(workspaceId, JSON.stringify(stored, null, 2) + "\n");
        return approval;
    }

    revoke(workspaceId: string): boolean {
        return this.store.remove(workspaceId);
    }
}
