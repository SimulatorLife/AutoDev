import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    PREFERRED_INGRESS_DIRECTORY_MAX_BYTES,
    ROUTER_INGRESS_RELATIVE_DIRECTORY
} from "@simulatorlife/autodev-runtime/shared/router-ingress-client";
import { createShortTemporaryDirectory, SUN_PATH_LIMIT } from "@simulatorlife/autodev-runtime/shared/short-temporary-directory";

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

/**
A fresh temporary directory short enough that a Codex home at
`<directory>/<codexHomeRelative>` gets the ingress's preferred socket
directory inside it.

A longer home makes the ingress fall back to a digest-named directory under
`/tmp`, which a confined test cannot create and which no test should share
with the host.
*/
export function createRouterIngressTemporaryDirectory(prefix: string, codexHomeRelative = ""): string {
    const ingressTail = Buffer.byteLength(join("/", codexHomeRelative, ROUTER_INGRESS_RELATIVE_DIRECTORY));
    return createShortTemporaryDirectory(prefix, SUN_PATH_LIMIT - 1 - (PREFERRED_INGRESS_DIRECTORY_MAX_BYTES - ingressTail));
}
