import { lstatSync } from "node:fs";

/**
Return whether a filesystem entry can be observed without following symlinks.
Dangling symlinks count as entries; observation errors return false.
*/
export function isPathEntryPresent(filePath: string): boolean {
    try {
        lstatSync(filePath);
        return true;
    } catch {
        return false;
    }
}
