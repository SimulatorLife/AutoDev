import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, type Stats, writeSync } from "node:fs";
import path from "node:path";

import { hasModeBits } from "@simulatorlife/autodev-core";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

function privateFileStat(file: string) {
    try {
        return lstatSync(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

/**
The service owns its parent directory; refuse redirected file leaves.
*/
export function privateWrite(file: string, content: string): void {
    const stat = privateFileStat(file);
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))) {
        throw new Error("Refusing non-private service file: " + file);
    }
    atomicWriteSync(file, content, { mode: 0o600, skipUnchanged: true });
    chmodSync(file, 0o600);
}

/**
Validate and read the same opened inode, without following a leaf symlink.
*/
export function privateRead(file: string, maxBytes = Infinity): string {
    let descriptor: number;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return "";
        // O_NOFOLLOW refuses a symlinked leaf: it is not a private regular file.
        if (code === "ELOOP") throw new Error("Service file must be a private regular file: " + file, { cause: error });
        throw error;
    }
    try {
        const stat = fstatSync(descriptor);
        if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            hasModeBits(stat.mode, 0o077, process.platform) ||
            (process.getuid && stat.uid !== process.getuid())
        ) {
            throw new Error("Service file must be a private regular file: " + file);
        }
        if (stat.size > maxBytes) throw new Error("Service file exceeds read capacity.");
        return readFileSync(descriptor, "utf8").trim();
    } finally {
        closeSync(descriptor);
    }
}

/**
Open a private, empty file for append without following a leaf symlink. The
caller supplies the domain-specific refusal message.
*/
export function openPrivateEmptyFile(file: string, failureMessage: string): number {
    const descriptor = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(descriptor);
        if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size > 0 ||
            hasModeBits(stat.mode, 0o077, process.platform) ||
            (process.getuid && stat.uid !== process.getuid())
        ) {
            throw new Error(failureMessage);
        }
        return descriptor;
    } catch (error) {
        closeSync(descriptor);
        throw error;
    }
}

/**
Persist a complete record on an already-open private service file.
*/
export function writeAndSyncPrivateRecord(descriptor: number, entry: string): void {
    const bytes = Buffer.from(entry, "utf8");
    if (writeSync(descriptor, bytes) !== bytes.length) throw new Error("Private service record was incomplete.");
    fsyncSync(descriptor);
}

export function isPrivateOwnedDirectory(stat: Stats): boolean {
    return stat.isDirectory() && !hasModeBits(stat.mode, 0o077, process.platform) && (!process.getuid || stat.uid === process.getuid());
}

export function assertPrivateDirectory(directory: string): void {
    if (!isPrivateOwnedDirectory(lstatSync(directory))) {
        throw new Error("Service directory must be private and owned: " + directory);
    }
}

/**
Create (or verify) an owned service directory, tightening its mode.
*/
export function ensurePrivateDirectory(directory: string): void {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error("Service directory must be an owned directory, not a symlink: " + directory);
    }
    chmodSync(directory, 0o700);
}

function assertPrivateOwnedFile(file: string, stat: Stats, label: string): void {
    if (!stat.isFile() || stat.nlink !== 1 || hasModeBits(stat.mode, 0o077, process.platform) || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error(label + " must be a private owned file: " + file);
    }
}

/**
Create (or verify) a private SQLite database file inside an owned service
directory and return its path. The database file is created without following
a leaf symlink, and it plus any existing journal/WAL/SHM sidecar must be a
private, single-link regular file owned by this user. `label` names the store
in refusal messages.
*/
export function ensurePrivateSqliteFile(directory: string, fileName: string, label: string): string {
    ensurePrivateDirectory(directory);
    const file = path.join(directory, fileName);
    const descriptor = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
        assertPrivateOwnedFile(file, fstatSync(descriptor), label);
    } finally {
        closeSync(descriptor);
    }
    for (const suffix of ["-journal", "-wal", "-shm"]) {
        const sidecar = file + suffix;
        const stat = lstatSync(sidecar, { throwIfNoEntry: false });
        if (stat) assertPrivateOwnedFile(sidecar, stat, label);
    }
    return file;
}

const INVALID_TOKEN_CHARACTER = /[^!-~]/u;

export function controlTokenFileForSocket(socketPath: string): string {
    return path.join(path.dirname(socketPath), "control-token");
}

export function readControlTokenFile(tokenFile: string): string | null {
    const token = privateRead(tokenFile);
    return token.length >= 32 && !INVALID_TOKEN_CHARACTER.test(token) ? token : null;
}

export function replaceControlTokenFile(tokenFile: string): string {
    const token = randomBytes(32).toString("hex");
    atomicWriteSync(tokenFile, `${token}\n`, { mode: 0o600 });
    return token;
}
