import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

/**
Every compiled module file Node wrote beneath a compile cache directory.
*/
export function compileCacheEntries(directory: string): string[] {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? compileCacheEntries(path.join(directory, entry.name)) : [path.join(directory, entry.name)]
    );
}
