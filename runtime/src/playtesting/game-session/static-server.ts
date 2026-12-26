/**
Runtime's own loopback file server for games that are plain files.

It serves regular files below one directory and nothing else: no listings, no
dotfiles, no traversal and no link that leads out.
*/
import { constants } from "node:fs";
import { type FileHandle, open, realpath } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { hasControlCharacters } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";

export interface GameFileServer {
    readonly origin: string;
    close(): Promise<void>;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
    ".avif": "image/avif",
    ".css": "text/css; charset=utf-8",
    ".gif": "image/gif",
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
    ".htm": "text/html; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".m4a": "audio/mp4",
    ".map": "application/json; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".ogg": "audio/ogg",
    ".otf": "font/otf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".wav": "audio/wav",
    ".webm": "video/webm",
    ".webmanifest": "application/manifest+json",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".xml": "application/xml"
};

/**
The path segments a request names, or null when it names something the server
never serves.
*/
const QUERY_OR_FRAGMENT = /[?#]/u;

function requestedSegments(target: string): readonly string[] | null {
    // Read from the request line itself: a URL parser would quietly resolve
    // `..` segments instead of refusing them.
    const rawPath = target.split(QUERY_OR_FRAGMENT, 1)[0]!;
    if (!rawPath.startsWith("/")) return null;
    let decoded: string;
    try {
        decoded = decodeURIComponent(rawPath);
    } catch {
        return null;
    }
    if (decoded.includes("\\") || hasControlCharacters(decoded)) return null;
    const segments = decoded.slice(1).split("/");
    if (segments.at(-1) === "") segments[segments.length - 1] = "index.html";
    return segments.some((segment) => segment === "" || segment.startsWith(".")) ? null : segments;
}

/**
Open a file below `root`, following links only while they stay below it.
*/
export async function openContainedFile(root: string, relativePath: string): Promise<{ readonly handle: FileHandle; readonly bytes: number } | null> {
    let handle: FileHandle;
    try {
        const physical = await realpath(path.join(root, relativePath));
        // A link may not lead outside, nor to a dotfile.
        if (
            !isPathWithin(root, physical) ||
            path
                .relative(root, physical)
                .split(path.sep)
                .some((segment) => segment.startsWith("."))
        )
            return null;
        handle = await open(physical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null;
    }
    const stat = await handle.stat();
    if (stat.isFile()) return { handle, bytes: stat.size };
    await handle.close();
    return null;
}

function refuse(response: ServerResponse, status: number): void {
    response.writeHead(status, { "content-length": "0" }).end();
}

async function serve(root: string, method: string, target: string, response: ServerResponse): Promise<void> {
    if (method !== "GET" && method !== "HEAD") {
        refuse(response, 405);
        return;
    }
    const segments = requestedSegments(target);
    const file = segments === null ? null : await openContainedFile(root, segments.join("/"));
    if (file === null) {
        refuse(response, 404);
        return;
    }
    try {
        response.writeHead(200, {
            "content-type": MEDIA_TYPES[path.extname(segments!.at(-1)!).toLowerCase()] ?? "application/octet-stream",
            "content-length": String(file.bytes),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff"
        });
        if (method === "HEAD" || file.bytes === 0) response.end();
        else await pipeline(file.handle.createReadStream({ autoClose: false, end: file.bytes - 1 }), response);
    } finally {
        await file.handle.close();
    }
}

/**
Serve `directory` until closed. Its contents must no longer be changing.
*/
export async function openGameFileServer(directory: string): Promise<GameFileServer> {
    const root = await realpath(directory);
    const server = createServer(async (request, response) => {
        try {
            await serve(root, request.method ?? "", request.url ?? "", response);
        } catch {
            response.destroy();
        }
    });
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    return {
        origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
        async close() {
            const closed = Promise.withResolvers<void>();
            server.close(() => closed.resolve());
            server.closeAllConnections();
            await closed.promise;
        }
    };
}
