/**
A local Unix socket a test can hand the sandbox.

The sandbox's argv builder refuses a socket that is not a socket, because a
container started against a path that is not one cannot reach the daemon.
A test that measures the arguments rather than a running daemon stands a
socket up for the builder to accept.

The socket path is budgeted: `sun_path` is 104 bytes on macOS and 108 on
Linux, and the operating system's temporary directory is sometimes longer
than that (a CI runner's session directories, a sandbox's own working
root). The directory is therefore created in the shortest root that fits,
and every rejected root is reported so a genuine failure says which roots
were unusable and why, rather than surfacing as an opaque `EINVAL` from
`listen()`.
*/
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";

import { createShortTemporaryDirectory } from "../../src/shared/short-temporary-directory.ts";

// Short prefix: every character here comes out of the socket path budget, and
// `mkdtemp` appends six more.
const SOCKET_DIR_PREFIX = "agy-";
const SOCKET_NAME = "engine.sock";

/**
Run a body against a local socket that exists for the body's duration.

The socket is removed with the directory that holds it, so a test leaves
nothing behind.
*/
export async function withLocalSocket<T>(run: (socket: string) => Promise<T>): Promise<T> {
    const directory = createShortTemporaryDirectory(SOCKET_DIR_PREFIX, Buffer.byteLength(path.sep + SOCKET_NAME));
    const socket = path.join(directory, SOCKET_NAME);
    const server = createServer();
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socket, resolve);
        });
        return await run(socket);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(directory, { recursive: true, force: true });
    }
}
