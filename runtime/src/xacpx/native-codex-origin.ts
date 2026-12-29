/**
Transport-only provenance for a fresh managed Codex prompt. Nothing in this
module grants transcript access; the journal and physical reader must verify
their own exact task and file ownership before reading diagnostics.
*/
import path from "node:path";

import { isPathWithin, isPrivateOwnedDirectory, resolveExistingPhysicalDirectory } from "@simulatorlife/autodev-data/files";
import type { AcpProviderLaunchSpec } from "@simulatorlife/autodev-runtime/acp/provider-profiles";
import { z } from "zod";

import { findRuntimePackageBin, findRuntimePackageVersion } from "../shared/executables.ts";

const ORIGIN_META_KEY = "autodev/native-codex-origin";
const CODEX_ADAPTER = "@agentclientprotocol/codex-acp";

const nativeThreadId = z.uuidv7();
const boundedPath = z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => path.isAbsolute(value) && !value.includes("\0"));
const originVersion = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,5}$/u);

const adapterOriginSchema = z.strictObject({
    version: z.literal(1),
    source: z.literal("codex-thread-start"),
    nativeThreadId,
    cwd: boundedPath,
    codexHome: boundedPath,
    rolloutPath: boundedPath.nullable()
});

export const nativeCodexOriginSchema = z.strictObject({
    version: z.literal(1),
    provider: z.literal("codex"),
    transport: z.literal("acp"),
    adapterVersion: originVersion,
    nativeThreadId,
    cwd: boundedPath,
    nativeRoot: boundedPath,
    rolloutPath: boundedPath.nullable()
});

export type NativeCodexOrigin = Readonly<z.infer<typeof nativeCodexOriginSchema>>;

// A symbol carrier cannot change either the HTTP turn result or raw task RPC
// JSON, even when those existing owners serialize the whole returned object.
export const FRESH_CODEX_TURN_ORIGIN = Symbol("fresh-codex-turn-origin");

interface CodexAdapterIdentity {
    readonly name?: string;
    readonly version?: string;
}

/**
Only the actual installed native Codex adapter and the trusted provider launch
home are eligible. An adapter-reported root outside that home is not authority
to access it. Missing metadata/physical private root is ordinary unavailable
evidence, never a provider-turn failure.
*/
export function resolveNativeCodexOrigin(
    launch: AcpProviderLaunchSpec,
    agentInfo: CodexAdapterIdentity | null | undefined,
    sessionId: string,
    meta: Record<string, unknown> | null | undefined,
    isActualTransport: boolean
): NativeCodexOrigin | null {
    if (
        !isActualTransport ||
        process.platform === "win32" ||
        launch.provider !== "codex" ||
        launch.routingProvider !== "codex" ||
        launch.modelApi !== null ||
        launch.program !== process.execPath ||
        launch.programArgs.length !== 1 ||
        launch.programArgs[0] !== findRuntimePackageBin(CODEX_ADAPTER, "codex-acp") ||
        agentInfo?.name !== CODEX_ADAPTER ||
        !agentInfo.version ||
        agentInfo.version !== findRuntimePackageVersion(CODEX_ADAPTER)
    )
        return null;
    const parsed = adapterOriginSchema.safeParse(meta?.[ORIGIN_META_KEY]);
    if (!parsed.success || parsed.data.nativeThreadId !== sessionId || parsed.data.cwd !== launch.cwd) return null;

    try {
        const platformHome = launch.env.HOME;
        if (!platformHome || !path.isAbsolute(platformHome)) return null;
        const trustedHome = launch.env.CODEX_HOME ?? path.join(platformHome, ".codex");
        if (!path.isAbsolute(trustedHome)) return null;
        const nativeRoot = resolveExistingPhysicalDirectory(trustedHome, { rejectLeafSymlink: true });
        if (
            !isPrivateOwnedDirectory(nativeRoot) ||
            resolveExistingPhysicalDirectory(parsed.data.codexHome, { rejectLeafSymlink: true }) !== nativeRoot ||
            resolveExistingPhysicalDirectory(launch.cwd) !== launch.cwd
        )
            return null;
        const rawRollout = parsed.data.rolloutPath;
        let rolloutPath: string | null = null;
        if (rawRollout !== null) {
            const relative = path.relative(parsed.data.codexHome, rawRollout);
            const candidate = path.join(nativeRoot, relative);
            if (
                !["sessions", "archived_sessions"].some((directory) => {
                    const root = path.join(nativeRoot, directory);
                    return candidate !== root && isPathWithin(root, candidate);
                }) ||
                !path.basename(candidate).startsWith("rollout-") ||
                !path.basename(candidate).endsWith("-" + sessionId + ".jsonl")
            )
                return null;
            rolloutPath = candidate;
        }
        return Object.freeze(
            nativeCodexOriginSchema.parse({
                version: 1,
                provider: "codex",
                transport: "acp",
                adapterVersion: agentInfo.version,
                nativeThreadId: sessionId,
                cwd: launch.cwd,
                nativeRoot,
                rolloutPath
            })
        );
    } catch {
        return null;
    }
}
