/**
A worker's positive turn-settlement receipt is distinct from the detached
executor supervisor's process-tree settlement receipt. The original private
inode survives lost IPC replies and ingress replacement.
*/
import path from "node:path";

import { recordLeaseTransition } from "../mcp/command-recovery-record.ts";
import { openPrivateEmptyFile } from "./private-service-files.ts";

export const MANAGED_TURN_AUTHORIZED = "managed-turn-authorized\n";
export const MANAGED_TURN_SETTLED = MANAGED_TURN_AUTHORIZED + "managed-turn-settled\n";
export const MANAGED_TURN_UNCERTAIN = MANAGED_TURN_AUTHORIZED + "managed-turn-uncertain\n";

export function openManagedTurnReceipt(file: string, id: string): number {
    if (!path.isAbsolute(file) || path.basename(file) !== id + ".receipt") throw new Error("Invalid managed turn receipt path.");
    return openPrivateEmptyFile(file, "Managed turn receipt must be a private unused file.");
}

export function authorizeManagedTurnReceipt(fd: number): void {
    recordLeaseTransition(fd, MANAGED_TURN_AUTHORIZED);
}

export function settleManagedTurnReceipt(fd: number, isSettled: boolean): void {
    recordLeaseTransition(fd, isSettled ? "managed-turn-settled\n" : "managed-turn-uncertain\n");
}
