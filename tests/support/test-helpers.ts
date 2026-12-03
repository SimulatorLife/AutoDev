import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
Bind an ephemeral loopback TCP port, close the probe socket, and return the port number.
*/
export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("test server did not expose a TCP address"));
                return;
            }
            const port = address.port;
            server.close((error) => (error ? reject(error) : resolve(port)));
        });
    });
}

/**
Run `callback` with a fresh temporary directory and remove it when `callback` returns or throws.
*/
export function withTemporaryDirectory<T>(callback: (directory: string) => T, prefix = "autodev-test-"): T {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    try {
        return callback(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}
