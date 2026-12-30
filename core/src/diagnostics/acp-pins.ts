import { z } from "zod";

import { safeAutoDevelopmentSessionId as validateSessionId } from "../usage/session-id.ts";
import { CLIENT_SURFACES, CLIENT_VERSION_SOURCES, isClientVersion } from "./client-surface.ts";

export const ACP_PIN_LEDGER_SCHEMA = "autodev-acp-pins-v1" as const;
export const MAX_ACP_PIN_LEDGER_ENTRIES = 500;

const observedClientVersionSchema = z.object({
    version: z.string().refine(isClientVersion),
    source: z.enum(CLIENT_VERSION_SOURCES)
});

/**
The client version a pin kept, with the surface that reported it. The
surface is absent only in a ledger written before a pin carried it; such a
version is evidence for no surface and is never trusted.
*/
const persistedClientVersionSchema = observedClientVersionSchema.extend({
    surface: z.enum(CLIENT_SURFACES).optional()
});

/**
One pinned runtime/ACP/OpenCLI session published to `$CODEX_HOME/run/acp-pins.json`.
*/
export const acpPinRecordSchema = z
    .object({
        sessionId: z.string().min(1).max(256),
        parentSessionId: z.string().min(1).max(256).nullable(),
        acpSessionId: z.string().min(1).max(256).nullable(),
        role: z.string().min(1).max(128),
        provider: z.string().min(1).max(128),
        model: z.string().min(1).max(256),
        // The provider-confirmed identity is distinct from the Router's allocation.
        servedModel: z.string().min(1).max(256).nullable().optional(),
        // The ChatGPT conversation an OpenCLI-transport session is pinned to: that
        // transport's own session identity, as `acpSessionId` is ACP's.
        opencliConversationId: z.string().min(1).max(256).nullable().optional(),
        reasoningEffort: z.string().min(1).max(64).nullable(),
        transport: z.enum(["acp", "opencli"]),
        cwd: z.string().min(1).max(1024),
        clientSurface: z.enum(CLIENT_SURFACES).optional(),
        clientVersion: persistedClientVersionSchema.optional(),
        createdAt: z.string().min(1),
        updatedAt: z.string().min(1),
        closedAt: z.string().min(1).nullable()
    })
    .refine((pin) => pin.clientVersion === undefined || pin.clientSurface !== undefined);

export type AcpPinRecord = z.infer<typeof acpPinRecordSchema>;

export const acpPinLedgerSchema = z.object({
    schema: z.literal(ACP_PIN_LEDGER_SCHEMA),
    pid: z.number().int().positive(),
    updatedAt: z.string().min(1),
    pins: z.array(acpPinRecordSchema).max(MAX_ACP_PIN_LEDGER_ENTRIES)
});

export type AcpPinLedger = z.infer<typeof acpPinLedgerSchema>;

export function parseAcpPinLedger(value: unknown): AcpPinLedger | null {
    const parsed = acpPinLedgerSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
}

const CHATGPT_CONVERSATION_DIGEST_PATTERN = /^[0-9a-f]{24}$/u;

/**
Extract a source-confirmed thread or session identity from a coordinator pin.

Local gateway coordinator handles use `local:<role>:<workspace>:<session>`,
where `<session>` is checked with `validateSessionId` rather than inferred from
role or workspace names. Unbound ChatGPT coordinator handles use
`chatgpt:<role>:<workspace>:conversation-<24hex>`, which maps directly to
`native:chatgpt:<24hex>`. Bound ChatGPT handles use an opaque binding session
and are linked separately through verified external-workspace bindings; other
handles must pass `validateSessionId` directly.
*/
export function extractCoordinatorThreadId(parentSessionId: string | null | undefined): string | null {
    if (!parentSessionId) return null;
    if (parentSessionId.startsWith("local:")) {
        const firstColon = parentSessionId.indexOf(":");
        const secondColon = parentSessionId.indexOf(":", firstColon + 1);
        const lastColon = parentSessionId.lastIndexOf(":");
        if (secondColon <= firstColon + 1 || lastColon <= secondColon + 1 || lastColon >= parentSessionId.length - 1) {
            return null;
        }
        const candidate = parentSessionId.slice(lastColon + 1);
        return candidate === "catalogue" ? null : validateSessionId(candidate);
    }
    if (parentSessionId.startsWith("chatgpt:")) {
        const firstColon = parentSessionId.indexOf(":");
        const secondColon = parentSessionId.indexOf(":", firstColon + 1);
        const lastColon = parentSessionId.lastIndexOf(":");
        if (secondColon <= firstColon + 1 || lastColon <= secondColon + 1 || lastColon >= parentSessionId.length - 1) {
            return null;
        }
        const candidate = parentSessionId.slice(lastColon + 1);
        if (!candidate.startsWith("conversation-")) return null;
        const digest = candidate.slice("conversation-".length);
        return CHATGPT_CONVERSATION_DIGEST_PATTERN.test(digest) ? validateSessionId(`native:chatgpt:${digest}`) : null;
    }
    return validateSessionId(parentSessionId);
}
