import { fsyncSync, writeSync } from "node:fs";

/**
Supervisor-only proof that the actual execution has settled.
*/
export const SUPERVISED_SETTLED_KEY = "supervised-settled";
/**
The independent supervisor closed its start gate without starting a command.
*/
export const SUPERVISED_NOT_STARTED_KEY = "supervised-not-started";

/**
Persist a complete transition on the original protected recovery inode.
*/
export function recordLeaseTransition(descriptor: number, entry: string): void {
    const bytes = Buffer.from(entry, "utf8");
    if (writeSync(descriptor, bytes) !== bytes.length) throw new Error("Command recovery guard record was incomplete.");
    fsyncSync(descriptor);
}
