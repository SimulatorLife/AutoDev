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

import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";

import { readExternalWorkspaceState } from "../../mcp/external-workspace-state.ts";
import { errorMessage } from "../../shared/error-message.ts";
import { failed, passed, type QualificationCheck, unsupported, untested } from "../types.ts";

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
                    firstLease = tryAcquireDirectoryLease(first, "shared");
                    secondLease = tryAcquireDirectoryLease(second, "shared");
                } catch (error) {
                    return unsupported(`This host does not support the directory leases concurrent workspaces rely on: ${errorMessage(error)}`);
                }
                if (firstLease === null || secondLease === null) {
                    return failed("Two workspaces could not hold a lease at the same time.");
                }
                const exclusive = tryAcquireDirectoryLease(first, "exclusive");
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
        id: "workspaces.conversations",
        area: "workspaces",
        title: "The workspaces external conversations selected are readable",
        run: (context) => {
            const { bindings } = readExternalWorkspaceState(context.codexHome);
            return bindings.length === 0
                ? untested("No external conversation has selected a workspace on this host.")
                : passed(`${String(bindings.length)} external conversation(s) hold a selected workspace.`);
        }
    }
];
