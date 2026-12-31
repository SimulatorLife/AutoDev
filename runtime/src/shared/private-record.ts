import { fsyncSync, writeSync } from "node:fs";

/**
Persist a complete record on an already-open private service file. The per-command
supervisor imports this module, so it stays free of everything but Node.
*/
export function writeAndSyncPrivateRecord(descriptor: number, entry: string): void {
    const bytes = Buffer.from(entry, "utf8");
    if (writeSync(descriptor, bytes) !== bytes.length) throw new Error("Private service record was incomplete.");
    fsyncSync(descriptor);
}
