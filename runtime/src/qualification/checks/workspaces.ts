/**
The workspaces area: the concurrency primitive that lets two workspaces run
at once, and the external workspaces that are admitted to run.

The concurrency check is deliberately isolated. It takes two throwaway
directories, holds a lease on each at the same time, and proves that an
exclusive lease is refused while a shared one is held. It observes the
primitive the installed system uses; it never touches a workspace, never
admits anything and never releases a lease it did not take.
*/
import { closeSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readExternalWorkspaceState } from "../../mcp/external-workspace-state.ts";
import { errorMessage } from "../../shared/error-message.ts";
import { tryAcquireRuntimeDirectoryLease } from "../../shared/runtime-directory-lease.ts";
import { blocked, failed, passed, type QualificationCheck, unsupported, untested } from "../types.ts";

export const workspaceChecks: readonly QualificationCheck[] = [
    {
        id: "workspaces.concurrency",
        area: "workspaces",
        title: "Two workspaces can hold concurrent leases",
        run: () => {
            const root = mkdtempSync(path.join(tmpdir(), "autodev-qualify-"));
            const first = path.join(root, "first");
            const second = path.join(root, "second");
            mkdirSync(first);
            mkdirSync(second);
            let firstLease: number | null = null;
            let secondLease: number | null = null;
            try {
                try {
                    firstLease = tryAcquireRuntimeDirectoryLease(first, "shared");
                    secondLease = tryAcquireRuntimeDirectoryLease(second, "shared");
                } catch (error) {
                    return unsupported(
                        `This host does not support the directory leases concurrent workspaces rely on: ${errorMessage(error)}`
                    );
                }
                if (firstLease === null || secondLease === null) {
                    return failed("Two workspaces could not hold a lease at the same time.");
                }
                const exclusive = tryAcquireRuntimeDirectoryLease(first, "exclusive");
                if (exclusive !== null) {
                    closeSync(exclusive);
                    return failed("An exclusive lease was granted while another holder shared the workspace.");
                }
                return passed("Two workspaces held leases concurrently and an exclusive lease was refused while one was held.");
            } finally {
                if (firstLease !== null) closeSync(firstLease);
                if (secondLease !== null) closeSync(secondLease);
                rmSync(root, { recursive: true, force: true });
            }
        }
    },
    {
        id: "workspaces.admissions",
        area: "workspaces",
        title: "The admitted external workspaces are settled",
        run: (context) => {
            const state = readExternalWorkspaceState(context.codexHome);
            if (state.pending.length > 0) {
                return blocked(
                    `${String(state.pending.length)} external workspace admission(s) are waiting for the operator.`,
                    "Admit or reject the pending admissions with `pnpm autodev -- gateway external`."
                );
            }
            if (state.bindings.length === 0) {
                return untested("No external workspace is admitted on this host.");
            }
            return passed(`${String(state.bindings.length)} external workspace(s) are admitted.`);
        }
    }
];
