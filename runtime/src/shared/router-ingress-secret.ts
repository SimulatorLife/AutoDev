import { randomBytes } from "node:crypto";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

import { privateRead } from "./private-service-files.ts";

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
