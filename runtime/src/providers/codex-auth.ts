import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ProviderCredential } from "@simulatorlife/autodev-core";

/**
The Codex auth file the codex route authenticates with. It is resolved per
call so a deployment -- or a test -- can point the router at a specific
file without restarting the process.
*/
function nativeCodexAuthFile(environment: NodeJS.ProcessEnv): string {
    // quota-axi treats an empty CODEX_HOME as the default HOME/.codex.
    const codexHome = environment.CODEX_HOME || path.join(environment.HOME || homedir(), ".codex");
    return path.join(codexHome, "auth.json");
}

function codexAuthFile(environment: NodeJS.ProcessEnv): string {
    return environment.CODEX_ROUTER_AUTH_FILE ?? nativeCodexAuthFile(environment);
}

export async function loadCodexAuth(environment: NodeJS.ProcessEnv = process.env): Promise<{
    token: string;
    accountId: string;
}> {
    const file = codexAuthFile(environment);
    return parseCodexAuth(await readFile(file, "utf8"), file);
}

function parseCodexAuth(content: string, file: string): { token: string; accountId: string } {
    const auth = JSON.parse(content);
    const token: unknown = auth.tokens?.access_token;
    const accountId: unknown = auth.tokens?.account_id;
    if (typeof token !== "string" || !token || typeof accountId !== "string" || !accountId)
        throw new Error(`Codex auth is missing access_token or account_id in ${file}`);
    return { token, accountId };
}

/**
Only bind the native credential file that both the Router and quota-axi
select. The digest distinguishes token rotation as well as account changes.
No raw credential or account identity crosses the persistence boundary.
*/
export function readCodexQuotaCredential(environment: NodeJS.ProcessEnv = process.env): ProviderCredential | null {
    try {
        const file = codexAuthFile(environment);
        const quotaFile = nativeCodexAuthFile(environment);
        if (path.resolve(file) !== path.resolve(quotaFile)) return null;
        const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
            const identity = (info: Stats) => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
            const before = fstatSync(descriptor);
            if (!before.isFile() || before.size > 1024 * 1024) return null;
            const { token, accountId } = parseCodexAuth(readFileSync(descriptor, "utf8"), file);
            const fileIdentity = identity(before);
            if (identity(fstatSync(descriptor)) !== fileIdentity || identity(statSync(file)) !== fileIdentity) return null;
            const generation = createHash("sha256")
                .update(JSON.stringify(["autodev-codex-quota-credential-v1", fileIdentity, accountId, token]))
                .digest("hex");
            return { accountId, generation };
        } finally {
            closeSync(descriptor);
        }
    } catch {
        return null;
    }
}
