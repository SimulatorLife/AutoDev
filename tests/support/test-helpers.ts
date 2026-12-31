import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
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

function makeDirectoryTreeWritable(directory: string): void {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(directory, (info.mode & 0o777) | 0o700);
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) makeDirectoryTreeWritable(join(directory, entry.name));
    }
}

/**
Remove a temporary directory tree cleanly, restoring owner write permissions on
read-only directories (such as materialized runtime generations) without
traversing symlinks.
*/
export function removeDirectoryTree(directory: string): void {
    makeDirectoryTreeWritable(directory);
    rmSync(directory, { recursive: true, force: true });
}

/**
Run `callback` with a fresh temporary directory and remove it when `callback` returns or throws.
*/
export function withTemporaryDirectory<T>(callback: (directory: string) => T, prefix = "autodev-test-"): T {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    try {
        return callback(directory);
    } finally {
        removeDirectoryTree(directory);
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

/**
Run something and return its result with everything it wrote to stderr.
*/
export async function captureStderr<T>(run: () => Promise<T>): Promise<[T, string]> {
    const original = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        return true;
    }) as typeof process.stderr.write;
    try {
        const value = await run();
        return [value, captured];
    } finally {
        process.stderr.write = original;
    }
}
