/**
Read-only identity of the protected Runtime and the ChatGPT adapter it resolves.
The digest covers the actual continuation-related adapter files, not just the
package version (different pnpm patches can have the same version).
*/
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { readBoundedJsonResponse } from "./bounded-response.ts";
import { findRuntimePackageBin, findRuntimePackageDirectory } from "./executables.ts";
import { isRuntimeSourceGenerationName } from "./runtime-source-release.ts";

export const OPENCLI_RUNTIME_IDENTITY_PATH = "/internal/runtime-identity";
const PACKAGE = "@jackwener/opencli";
const ADAPTER_FILES = ["clis/chatgpt/utils.js", "clis/chatgpt/ask.js", "clis/chatgpt/ask-file.js", "clis/chatgpt/send.js"] as const;
const MAX_FILE_BYTES = 1024 * 1024;

const identitySchema = z.strictObject({
    release: z.string().refine(isRuntimeSourceGenerationName).nullable(),
    adapter: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("managed"), version: z.string().min(1).max(80), digest: z.string().regex(/^[a-f0-9]{64}$/u) }),
        z.strictObject({ kind: z.literal("override") }),
        z.strictObject({ kind: z.literal("unavailable") })
    ])
});
export type OpencliRuntimeIdentity = z.infer<typeof identitySchema>;

/**
Resolve from the same Runtime dependency walk as the spawn path. An explicit
operator override is deliberately unverified; never inspect an arbitrary
override executable or report its path.
*/
export function readOpencliRuntimeIdentity(moduleDirectory: string, environment: NodeJS.ProcessEnv = process.env): OpencliRuntimeIdentity {
    let release: string | null = null;
    try {
        const directory = realpathSync(moduleDirectory);
        const runtime = path.dirname(directory);
        const name = path.basename(runtime);
        release = isRuntimeSourceGenerationName(name) ? name : null;
        if (environment.OPENCLI_BIN?.trim()) return { release, adapter: { kind: "override" } };

        const located = findRuntimePackageDirectory(PACKAGE, directory);
        if (located !== path.join(runtime, "node_modules", PACKAGE)) return { release, adapter: { kind: "unavailable" } };
        const root = realpathSync(located);
        const read = (relative: string): Buffer => {
            const file = path.join(root, relative);
            const physical = realpathSync(file);
            const info = statSync(physical);
            if (physical !== file || !info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("Unverified OpenCLI adapter file.");
            return readFileSync(physical);
        };
        const manifest = z.object({ version: z.string().min(1).max(80) }).parse(JSON.parse(read("package.json").toString("utf8")));
        const entry = findRuntimePackageBin(PACKAGE, "opencli", directory);
        if (!entry || !entry.startsWith(root + path.sep)) return { release, adapter: { kind: "unavailable" } };
        const hash = createHash("sha256");
        for (const file of [path.relative(root, entry), ...ADAPTER_FILES]) {
            const bytes = read(file);
            hash.update(file + "\u0000" + bytes.length + "\u0000");
            hash.update(bytes);
        }
        return { release, adapter: { kind: "managed", version: manifest.version, digest: hash.digest("hex") } };
    } catch {
        return { release, adapter: { kind: "unavailable" } };
    }
}

/**
Observe the authenticated owner without launching browser work or acquiring a
maintenance lease. Missing, legacy, malformed and denied responses are not
evidence of release parity.
*/
export async function queryOpencliRuntimeIdentity(baseUrl: string, token: string): Promise<OpencliRuntimeIdentity | null> {
    const signal = AbortSignal.timeout(5000);
    try {
        const response = await fetch(baseUrl + OPENCLI_RUNTIME_IDENTITY_PATH, {
            headers: { authorization: "Bearer " + token },
            redirect: "error",
            signal
        });
        if (!response.ok) return null;
        const body = await readBoundedJsonResponse(response, { maxBytes: 4096, signal, label: "OpenCLI runtime identity" });
        const parsed = identitySchema.safeParse(body.kind === "ok" ? body.data : null);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}
