/**
Conservative optimistic JSON-object file snapshot and atomic publish helpers.

Shared across client config reconcilers that preserve operator-owned keys while
managing a subset of entries. Client schemas, managed-entry matching, and drift
semantics remain owned by each client module.

Concurrency boundary: an external editor cannot be made to honor AutoDev's
advisory locks. Optimistic concurrency re-verifies the observed file digest
immediately before publishing (and uses exclusive `atomicCreateSync` when
creating a previously absent file) so a concurrent operator edit detected
between planning and apply fails with `JsonConfigConflictError` instead of
being overwritten. A narrow POSIX TOCTOU window remains between the pre-rename
digest check and `rename(2)` for existing files, which is the realistic bound
without cooperative locking.
*/

import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";

import { atomicCreateSync, atomicWriteSync } from "./atomic-write.ts";

export interface JsonConfigSnapshot {
    readonly exists: boolean;
    /**
    SHA-256 hex digest of the raw file bytes observed when `exists` is `true`,
    or `null` when the file was absent.
    */
    readonly fingerprint: string | null;
    /**
    Permission bits (`mode & 0o777`) of the file observed when `exists` is
    `true`, or `null` when the file was absent.
    */
    readonly mode: number | null;
    /**
    Parsed top-level JSON object when `exists` is `true`, or `undefined` when
    the file was absent.
    */
    readonly value: Record<string, unknown> | undefined;
}

export class JsonConfigConflictError extends Error {
    readonly filePath: string;

    constructor(filePath: string) {
        super(`Refusing to overwrite ${filePath}: the file changed after it was read for reconciliation.`);
        this.name = "JsonConfigConflictError";
        this.filePath = filePath;
    }
}

export interface CommitJsonConfigOptions {
    readonly filePath: string;
    readonly snapshot: JsonConfigSnapshot;
    readonly nextObject: Readonly<Record<string, unknown>>;
    readonly changed: boolean;
    readonly mode?: number;
    readonly parentMode?: number;
    /**
    Optional test seam invoked immediately before the optimistic concurrency
    check and atomic publish.
    */
    readonly beforeWrite?: () => void;
}

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (error as NodeJS.ErrnoException | null | undefined)?.code === code;
}

/**
Read a JSON-object configuration file into a fingerprinted snapshot.

Returns `{ exists: false, fingerprint: null, value: undefined }` when the file
does not exist. Throws without modifying the file when it contains unreadable
JSON or a non-object root value.
*/
export function readJsonObjectSnapshotSync(filePath: string, label: string): JsonConfigSnapshot {
    let rawBytes: Buffer;
    let fileMode: number;
    let descriptor: number | null = null;
    try {
        descriptor = openSync(filePath, "r");
        fileMode = fstatSync(descriptor).mode & 0o777;
        rawBytes = readFileSync(descriptor);
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            return { exists: false, fingerprint: null, mode: null, value: undefined };
        }
        throw error;
    } finally {
        if (descriptor !== null) closeSync(descriptor);
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawBytes.toString("utf8"));
    } catch {
        throw new Error(`${label} is not readable JSON: ${filePath}`);
    }
    if (!isRecord(parsed)) {
        throw new Error(`${label} is not a JSON object: ${filePath}`);
    }
    return {
        exists: true,
        fingerprint: sha256Hex(rawBytes),
        mode: fileMode,
        value: parsed
    };
}

/**
Publish a planned JSON-object update atomically while skipping no-op writes and
refusing to clobber a detected concurrent edit.

Repairs file permissions atomically when an existing file's mode differs from
`options.mode` (default `0o600`), even when `options.changed` is `false`, while
still verifying the observed digest before publishing.

Returns `{ written: true }` when the file was written and `{ written: false }`
when both content and mode already matched.
*/
export function commitJsonObjectSnapshotSync(options: CommitJsonConfigOptions): { readonly written: boolean } {
    const mode = options.mode ?? 0o600;
    const needsModeRepair = options.snapshot.exists && options.snapshot.mode !== null && (options.snapshot.mode & 0o777) !== (mode & 0o777);
    if (!needsModeRepair && !options.changed) return { written: false };
    options.beforeWrite?.();

    const serialized = `${JSON.stringify(options.nextObject, null, 2)}\n`;

    if (!options.snapshot.exists) {
        mkdirSync(path.dirname(options.filePath), {
            recursive: true,
            ...(options.parentMode !== undefined && { mode: options.parentMode })
        });
        try {
            atomicCreateSync(options.filePath, serialized, { mode });
        } catch (error) {
            if (isErrnoCode(error, "EEXIST")) {
                throw new JsonConfigConflictError(options.filePath);
            }
            throw error;
        }
        return { written: true };
    }

    let currentBytes: Buffer;
    try {
        currentBytes = readFileSync(options.filePath);
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            throw new JsonConfigConflictError(options.filePath);
        }
        throw error;
    }
    if (sha256Hex(currentBytes) !== options.snapshot.fingerprint) {
        throw new JsonConfigConflictError(options.filePath);
    }

    const content = options.changed ? serialized : currentBytes;
    atomicWriteSync(options.filePath, content, { mode, skipUnchanged: true });
    return { written: true };
}
