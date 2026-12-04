/**
A private temporary directory short enough for the Unix sockets made in it.

`sun_path` is 104 bytes on macOS and 108 on Linux, and the process's own
temporary directory is sometimes longer than a socket path allows (macOS's
per-user `/var/folders/...`, a confined command's private scratch, a CI
runner's session directory). The directory is created in the first standard
root that leaves `reservedBytes` for the paths the caller will create below
it, preferring `os.tmpdir()`: that is the process's own temporary directory,
and inside a confined command the only writable one.

Use it only for a directory one process creates and uses. A path that other
processes must derive independently cannot depend on `TMPDIR`, which
differs between them.
*/
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { errorMessage } from "./error-message.ts";

export const SUN_PATH_LIMIT = process.platform === "darwin" ? 104 : 108;
const MKDTEMP_SUFFIX_BYTES = 6;

/**
Room for a daemon's socket up to two directories below the root, such as
`/home/run/daemon-control.sock`. Callers that know their exact layout pass
that instead.
*/
export const DAEMON_SOCKET_RESERVED_BYTES = 40;

function temporaryRoots(): string[] {
    const roots = [tmpdir()];
    if (process.platform !== "win32") roots.push("/tmp", "/var/tmp");
    return [...new Set(roots)];
}

/**
Create the directory and return its physical path.

`reservedBytes` is the longest path the caller will create below the
directory, including its leading separator. Every root that was too long
or unusable is named in the error, so an overflow is reported here rather
than later as an opaque `EINVAL` from `listen()`.
*/
export function createShortTemporaryDirectory(prefix: string, reservedBytes: number): string {
    const rejected: string[] = [];
    for (const root of temporaryRoots()) {
        try {
            // The physical path is what `sun_path` holds (`/var` and `/tmp`
            // are links to `/private/...` on macOS), and mkdtemp appends six
            // random characters to the prefix.
            const template = path.join(realpathSync(root), prefix);
            const projectedBytes = Buffer.byteLength(template) + MKDTEMP_SUFFIX_BYTES + reservedBytes;
            if (projectedBytes >= SUN_PATH_LIMIT) {
                rejected.push(`${template}XXXXXX plus ${reservedBytes} bytes needs ${projectedBytes} bytes of a ${SUN_PATH_LIMIT}-byte sun_path`);
                continue;
            }
            return mkdtempSync(template);
        } catch (error) {
            rejected.push(`${root}: ${errorMessage(error)}`);
        }
    }
    throw new Error(`Unable to create a short temporary directory: ${rejected.join("; ")}`);
}
