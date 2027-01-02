import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";

import { compareStrings } from "./sorting.ts";

export const RUNTIME_SOURCE_GENERATION_PREFIX = ".src-";
export const RUNTIME_WORKER_ENTRY = path.join("router", "server.ts");
/**
Ownership capability is part of the content-hashed release manifest.
*/
export const RUNTIME_QUOTA_AUTHORITY = "ingress-v1";
const SOURCE_GENERATION_PATTERN = /^\.src-[a-f0-9]{16}$/u;
const SOURCE_INCARNATION_PATTERN = /^\.src-[a-f0-9]{16}-[a-f0-9]{16}$/u;
const DEPENDENCY_CLOSURE_PATTERN = /^\.deps-[a-f0-9]{16}$/u;

/**
A release violated a verified publication invariant, not a transient startup deadline.
*/
export class RuntimeReleaseIntegrityError extends Error {}

export class RuntimeQuotaAuthorityError extends Error {
    readonly isLegacy: boolean;
    constructor(isLegacy: boolean) {
        super(isLegacy ? "Runtime release predates ingress-owned quota collection" : "Runtime release has an unsupported quota authority");
        this.isLegacy = isLegacy;
    }
}

export interface RuntimeSourceTree {
    readonly files: ReadonlyMap<string, string | Buffer>;
    readonly nodeModules: string;
}

export interface RuntimeWorkerRelease {
    readonly name: string;
    readonly directory: string;
    readonly entry: string;
}

export function isRuntimeSourceGenerationName(name: string): boolean {
    return SOURCE_GENERATION_PATTERN.test(name) || SOURCE_INCARNATION_PATTERN.test(name);
}

/**
Hash the regular source files and the exact dependency link text.
*/
export function runtimeSourceGenerationName(tree: RuntimeSourceTree): string {
    const hash = createHash("sha256");
    const paths = tree.files.keys().toArray();
    // Keep the publisher's original code-unit ordering across locales.
    paths.sort(compareStrings);
    for (const relativePath of paths) {
        const content = Buffer.from(tree.files.get(relativePath)!);
        hash.update(`${relativePath}\0${content.length}\0`);
        hash.update(content);
    }
    hash.update(`node_modules\0${tree.nodeModules}`);
    return `${RUNTIME_SOURCE_GENERATION_PREFIX}${hash.digest("hex").slice(0, 16)}`;
}

/**
Accept a canonical content name or an incarnation name for the same bytes.
*/
export function isRuntimeSourceGenerationNameMatchingTree(name: string, tree: RuntimeSourceTree): boolean {
    const contentName = runtimeSourceGenerationName(tree);
    return isRuntimeSourceGenerationName(name) && (name === contentName || name.startsWith(contentName + "-"));
}

async function readSourceFile(file: string): Promise<Buffer> {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1) {
            throw new RuntimeReleaseIntegrityError("Runtime release source must be an independent regular file");
        }
        return await handle.readFile();
    } finally {
        await handle.close();
    }
}

async function readReleaseFiles(directory: string, relative: string, files: Map<string, Buffer>): Promise<void> {
    const entries = await readdir(path.join(directory, relative), {
        withFileTypes: true
    });
    // Walk manually so source symlinks are rejected without traversing them.
    for (const entry of entries) {
        if (relative === "" && entry.name === "node_modules") continue;
        const child = path.join(relative, entry.name);
        if (entry.isDirectory()) {
            // eslint-disable-next-line no-await-in-loop -- keep disk reads and open descriptors bounded.
            await readReleaseFiles(directory, child, files);
        } else if (entry.isFile()) {
            // eslint-disable-next-line no-await-in-loop -- keep disk reads and open descriptors bounded.
            files.set(child, await readSourceFile(path.join(directory, child)));
        } else {
            throw new RuntimeReleaseIntegrityError("Unexpected entry in Runtime release: " + child);
        }
    }
}

async function readReleaseDependencyLink(releasesRoot: string, directory: string): Promise<string> {
    const nodeModules = await readlink(path.join(directory, "node_modules"));
    const target = path.resolve(directory, nodeModules);
    const closureName = path.basename(path.dirname(target));
    const expected = path.join(releasesRoot, closureName, "node_modules");
    const physicalTarget = await realpath(target);
    const info = await stat(physicalTarget);
    if (physicalTarget !== expected || !info.isDirectory() || !DEPENDENCY_CLOSURE_PATTERN.test(closureName)) {
        throw new RuntimeReleaseIntegrityError("Runtime release must reference a protected dependency closure");
    }
    return nodeModules;
}

export async function resolveRuntimeWorkerRelease(releasesDirectory: string, entry: string): Promise<RuntimeWorkerRelease> {
    if (!path.isAbsolute(entry)) throw new RuntimeReleaseIntegrityError("Worker entry must be absolute");
    const [root, resolved] = await Promise.all([realpath(releasesDirectory), realpath(entry)]);
    const directory = path.dirname(path.dirname(resolved));
    const releaseName = path.basename(directory);
    if (path.dirname(directory) !== root || !isRuntimeSourceGenerationName(releaseName) || resolved !== path.join(directory, RUNTIME_WORKER_ENTRY)) {
        throw new RuntimeReleaseIntegrityError("Worker entry must be router/server.ts in a published Runtime release");
    }

    return { name: releaseName, directory, entry: resolved };
}

/**
Read and verify the same source bytes used for release comparisons.
*/
export async function readVerifiedRuntimeRelease(release: RuntimeWorkerRelease): Promise<RuntimeSourceTree> {
    const { directory, name } = release;
    const nodeModules = await readReleaseDependencyLink(path.dirname(directory), directory);
    const files = new Map<string, Buffer>();
    await readReleaseFiles(directory, "", files);
    const packageFile = files.get("package.json");
    let manifest: unknown = null;
    if (packageFile) {
        try {
            manifest = JSON.parse(packageFile.toString("utf8"));
        } catch {
            throw new RuntimeReleaseIntegrityError("Invalid Runtime release package manifest: " + name);
        }
    }
    if (
        !isRecord(manifest) ||
        manifest.name !== "@simulatorlife/autodev-runtime" ||
        manifest.type !== "module" ||
        !files.has(RUNTIME_WORKER_ENTRY) ||
        !files.has(path.join("router", "ingress-main.ts"))
    ) {
        throw new RuntimeReleaseIntegrityError("Incomplete Runtime release: " + name);
    }
    if (!isRuntimeSourceGenerationNameMatchingTree(name, { files, nodeModules })) {
        throw new RuntimeReleaseIntegrityError("Runtime release content does not match its name: " + name);
    }
    return { files, nodeModules };
}

export async function verifyRuntimeWorkerRelease(release: RuntimeWorkerRelease): Promise<void> {
    const tree = await readVerifiedRuntimeRelease(release);
    const manifest = JSON.parse(tree.files.get("package.json")!.toString()) as Record<string, unknown>;
    if (manifest.autodevQuotaAuthority !== RUNTIME_QUOTA_AUTHORITY) {
        throw new RuntimeQuotaAuthorityError(!Object.hasOwn(manifest, "autodevQuotaAuthority"));
    }
}
