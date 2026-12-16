/**
A worker's positive turn-settlement receipt is distinct from the detached
executor supervisor's process-tree settlement receipt. The original private
inode survives lost IPC replies and ingress replacement.
*/
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import path from "node:path";

import { hasModeBits } from "@simulatorlife/autodev-core";

import { recordLeaseTransition } from "../mcp/command-recovery-record.ts";

export const MANAGED_TURN_AUTHORIZED = "managed-turn-authorized\n";
export const MANAGED_TURN_SETTLED = MANAGED_TURN_AUTHORIZED + "managed-turn-settled\n";
export const MANAGED_TURN_UNCERTAIN = MANAGED_TURN_AUTHORIZED + "managed-turn-uncertain\n";

export function openManagedTurnReceipt(file: string, id: string): number {
    if (!path.isAbsolute(file) || path.basename(file) !== id + ".receipt") throw new Error("Invalid managed turn receipt path.");
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size > 0 ||
            hasModeBits(stat.mode, 0o077, process.platform) ||
            (process.getuid && stat.uid !== process.getuid())
        ) {
            throw new Error("Managed turn receipt must be a private unused file.");
        }
        return fd;
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

export function authorizeManagedTurnReceipt(fd: number): void {
    recordLeaseTransition(fd, MANAGED_TURN_AUTHORIZED);
}

export function settleManagedTurnReceipt(fd: number, isSettled: boolean): void {
    recordLeaseTransition(fd, isSettled ? "managed-turn-settled\n" : "managed-turn-uncertain\n");
}
