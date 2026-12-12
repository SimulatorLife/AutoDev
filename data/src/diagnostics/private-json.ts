import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

const MAX_PRIVATE_DIAGNOSTIC_JSON_BYTES = 1024 * 1024;

/**
Read bounded diagnostic JSON only from a private directory and a private,
single-link regular file. Callers own schema validation; unsafe, missing, or
malformed files return null.
*/
export function readPrivateDiagnosticJson(file: string): unknown | null {
    try {
        const directoryStat = lstatSync(path.dirname(file));
        if (!directoryStat.isDirectory() || (directoryStat.mode & 0o077) !== 0) return null;
    } catch {
        return null;
    }

    let descriptor: number;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null;
    }

    try {
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > MAX_PRIVATE_DIAGNOSTIC_JSON_BYTES) {
            return null;
        }
        return JSON.parse(readFileSync(descriptor, "utf8")) as unknown;
    } catch {
        return null;
    } finally {
        closeSync(descriptor);
    }
}
