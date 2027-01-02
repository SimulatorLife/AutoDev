/**
Durable, verified identity aliases between ChatGPT browser conversation UUIDs
and AutoDev session identities.

This store is intentionally independent of the bounded live browser-tab goal
enrollment lifecycle (`goals/browser-tabs.json`): closing, revoking, replacing
or evicting a goal-enrolled tab never erases historical diagnostics identity,
and diagnostics-only verification never authorizes automatic `/goal`
continuation or other browser mutations.

Only source-confirmed proof is persisted:
- challenge-verified browser enrollments (`browser_enrollment`),
- diagnostics-only challenge verifications (`diagnostics_verification`),
- verified managed OpenCLI ChatGPT mappings (`opencli-conversations.json`, read-only).

Nothing here guesses a mapping from an opaque `openai/session` digest, workspace,
timestamps, or hashing a browser UUID.
*/
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync } from "node:fs";
import path from "node:path";

import {
    type ChatgptConversationLookup,
    isChatgptConversationDigest,
    parseChatgptConversationReference,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";
import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { chatgptConversationDigest, nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { isSha256DigestMatch, sha256Hex } from "../shared/secure-digest.ts";
import { MOUNTED_GET_GOAL_TOOL } from "../shared/tool-names.ts";
import { type BrowserTabEnrollment, createBrowserEnrollmentStore } from "./chatgpt-browser-enrollments.ts";
import { type ChatgptBrowserTabDriver, isChatgptTabGone, isChatgptTabUnavailable } from "./chatgpt-browser-turns.ts";
import { BROWSER_ENROLLMENT_CHALLENGE_PATTERN } from "./chatgpt-goals.ts";

const CHATGPT_CONVERSATION_ALIAS_FILE = "conversation-aliases.json";
const DIAGNOSTICS_VERIFICATION_CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_ALIASES = 1024;
const MAX_PENDING_VERIFICATIONS = 32;
const MAX_ALIAS_FILE_BYTES = 512 * 1024;
const MAX_OPENCLI_CONVERSATIONS_BYTES = 2 * 1024 * 1024;
const OPENCLI_CONVERSATIONS_FILE = "opencli-conversations.json";
const OPENCLI_CONVERSATIONS_SCHEMA = "autodev-opencli-conversations-v1";

const isoSchema = z.iso.datetime();
const uuidSchema = z.string().uuid();
const conversationKeySchema = z.string().refine(isChatgptConversationDigest, "Expected 24-character lowercase hex digest.");
const roleSchema = z.string().regex(/^[a-z0-9-]+$/u);

const CHATGPT_ALIAS_PROVENANCE = ["browser_enrollment", "diagnostics_verification"] as const;
type ChatgptAliasProvenance = (typeof CHATGPT_ALIAS_PROVENANCE)[number];

export const verifiedAliasSchema = z.strictObject({
    browserConversationId: uuidSchema,
    conversationKey: conversationKeySchema,
    provenance: z.enum(CHATGPT_ALIAS_PROVENANCE),
    role: roleSchema.nullable(),
    verifiedAt: isoSchema
});
type VerifiedChatgptConversationAlias = z.infer<typeof verifiedAliasSchema>;

const pendingVerificationSchema = z.strictObject({
    id: uuidSchema,
    browserConversationId: uuidSchema,
    challengeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    createdAt: isoSchema,
    expiresAt: isoSchema
});

const aliasStoreFileSchema = z.strictObject({
    version: z.literal(1),
    aliases: z.array(verifiedAliasSchema).max(MAX_ALIASES),
    pendingVerifications: z.array(pendingVerificationSchema).max(MAX_PENDING_VERIFICATIONS)
});

const openCliEntryKeySchema = z.string().min(1).max(512);
const openCliEntryValueSchema = z.string().min(1).max(256);
const openCliEntryTupleSchema = z.tuple([openCliEntryKeySchema, openCliEntryValueSchema]);
const openCliConversationsSchema = z.strictObject({
    schema: z.literal(OPENCLI_CONVERSATIONS_SCHEMA),
    entries: z.array(openCliEntryTupleSchema)
});

const INCONSISTENT_ENROLLMENT_ERROR = "Inconsistent verified enrollment.";

function invalidAliasStoreError(message: string): Error {
    return new Error(`ChatGPT conversation alias store ${message}; the existing file was left unchanged.`);
}

function upsertVerifiedAlias(
    aliases: readonly VerifiedChatgptConversationAlias[],
    candidate: VerifiedChatgptConversationAlias
): VerifiedChatgptConversationAlias[] {
    const existingIndex = aliases.findIndex(
        (entry) => entry.browserConversationId === candidate.browserConversationId && entry.conversationKey === candidate.conversationKey
    );
    if (existingIndex === -1) return [...aliases, candidate];
    // Preserve the earliest verified record for an identical mapping without duplicating.
    return [...aliases];
}

const LEASE_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const MAX_LEASE_ATTEMPTS = 8;
const LEASE_BACKOFF_MS = 15;

function withAliasStoreLock<T>(directory: string, mode: "shared" | "exclusive", operation: () => T): T {
    const root = path.resolve(directory);
    ensurePrivateDirectory(root);
    let lease: number | null = null;
    for (let attempt = 0; attempt < MAX_LEASE_ATTEMPTS; attempt += 1) {
        lease = tryAcquireDirectoryLease(root, mode);
        if (lease !== null) break;
        if (attempt + 1 < MAX_LEASE_ATTEMPTS) {
            Atomics.wait(LEASE_WAIT_BUFFER, 0, 0, LEASE_BACKOFF_MS * (attempt + 1));
        }
    }
    if (lease === null) {
        throw new Error("The ChatGPT conversation alias store is busy; retry.");
    }
    try {
        assertPrivateDirectory(root);
        return operation();
    } finally {
        closeSync(lease);
    }
}

function canonicalUuid(value: string): string {
    const parsed = parseChatgptConversationReference(value);
    if (parsed?.kind !== "conversation" || parsed.source !== "uuid") {
        throw new Error("ChatGPT conversation ID must be a valid UUID.");
    }
    return parsed.uuid;
}

export interface ChatgptConversationAliasStore {
    list(): readonly VerifiedChatgptConversationAlias[];
    lookupEvidence(
        browserConversationId: string,
        now: number
    ): {
        readonly aliases: readonly VerifiedChatgptConversationAlias[];
        readonly pendingExpiresAt: string | null;
    };
    recordVerified(input: {
        readonly browserConversationId: string;
        readonly conversationKey: string;
        readonly provenance: ChatgptAliasProvenance;
        readonly role: string | null;
        readonly verifiedAt?: string;
    }): VerifiedChatgptConversationAlias;
    /**
  Start a diagnostics-only identity verification challenge for a ChatGPT
  browser conversation UUID. Never enrolls the tab for `/goal` continuation.
  */
    beginVerification(
        browserConversationId: string,
        now?: number
    ): {
        readonly verificationId: string;
        readonly browserConversationId: string;
        readonly challenge: string;
        readonly expiresAt: string;
    };
    /**
  Check the exact, unexpired challenge immediately before browser submission.
  */
    isVerificationCurrent(verificationId: string, now?: number): boolean;
    /**
  Retire only this challenge after a definitive refusal, never its replacement.
  */
    retireVerification(verificationId: string): void;
    /**
  Confirm a diagnostics-only verification challenge presented by an
  authenticated MCP conversation. Returns the persisted alias or null when
  unknown or expired.
  */
    confirmVerification(
        challenge: string,
        conversation: {
            readonly conversationKey: string;
            readonly role: string | null;
            readonly now?: number;
        }
    ): VerifiedChatgptConversationAlias | null;
}

export function createChatgptConversationAliasStore(directory: string): ChatgptConversationAliasStore {
    type AliasStoreData = z.infer<typeof aliasStoreFileSchema>;
    const root = path.resolve(directory);
    const file = path.join(root, CHATGPT_CONVERSATION_ALIAS_FILE);

    function readLocked(): AliasStoreData {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return { version: 1, aliases: [], pendingVerifications: [] };
        if (stat.size > MAX_ALIAS_FILE_BYTES) throw invalidAliasStoreError("exceeds its size limit");
        const raw = privateRead(file, MAX_ALIAS_FILE_BYTES);
        if (!raw) return { version: 1, aliases: [], pendingVerifications: [] };
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw) as unknown;
        } catch {
            throw invalidAliasStoreError("contains invalid JSON");
        }
        const validated = aliasStoreFileSchema.safeParse(parsed);
        if (!validated.success) throw invalidAliasStoreError("has an invalid schema");
        return validated.data;
    }

    function writeLocked(data: AliasStoreData): AliasStoreData {
        const keptAliases = data.aliases.slice(Math.max(0, data.aliases.length - MAX_ALIASES));
        const keptPending = data.pendingVerifications.slice(Math.max(0, data.pendingVerifications.length - MAX_PENDING_VERIFICATIONS));
        const next = aliasStoreFileSchema.parse({
            version: 1,
            aliases: keptAliases,
            pendingVerifications: keptPending
        });
        const encoded = JSON.stringify(next);
        if (Buffer.byteLength(encoded, "utf8") > MAX_ALIAS_FILE_BYTES) {
            throw invalidAliasStoreError("exceeds its size limit after encoding");
        }
        privateWrite(file, encoded);
        return next;
    }

    return {
        list: () => withAliasStoreLock(root, "shared", () => readLocked().aliases),

        lookupEvidence(browserConversationId, now) {
            const uuid = canonicalUuid(browserConversationId);
            return withAliasStoreLock(root, "shared", () => {
                const current = readLocked();
                const pending = current.pendingVerifications.find(
                    (entry) => entry.browserConversationId === uuid && Date.parse(entry.expiresAt) > now
                );
                return { aliases: current.aliases, pendingExpiresAt: pending?.expiresAt ?? null };
            });
        },

        recordVerified({ browserConversationId, conversationKey, provenance, role, verifiedAt }) {
            const uuid = canonicalUuid(browserConversationId);
            const normalizedKey = conversationKey.trim().toLowerCase();
            if (!isChatgptConversationDigest(normalizedKey)) {
                throw new Error("Conversation key must be a 24-character lowercase hex digest.");
            }
            const record = verifiedAliasSchema.parse({
                browserConversationId: uuid,
                conversationKey: normalizedKey,
                provenance,
                role,
                verifiedAt: verifiedAt ?? new Date().toISOString()
            });
            return withAliasStoreLock(root, "exclusive", () => {
                const current = readLocked();
                const updated = upsertVerifiedAlias(current.aliases, record);
                if (updated.length !== current.aliases.length) {
                    writeLocked({ ...current, aliases: updated });
                }
                return (
                    updated.find(
                        (entry) => entry.browserConversationId === record.browserConversationId && entry.conversationKey === record.conversationKey
                    ) ?? record
                );
            });
        },

        beginVerification(browserConversationId, now = Date.now()) {
            const uuid = canonicalUuid(browserConversationId);
            const nowIso = new Date(now).toISOString();
            const expiresAt = new Date(now + DIAGNOSTICS_VERIFICATION_CHALLENGE_TTL_MS).toISOString();
            const challenge = randomBytes(24).toString("base64url");
            const pending = pendingVerificationSchema.parse({
                id: randomUUID(),
                browserConversationId: uuid,
                challengeDigest: sha256Hex(challenge),
                createdAt: nowIso,
                expiresAt
            });
            withAliasStoreLock(root, "exclusive", () => {
                const current = readLocked();
                const active = current.pendingVerifications.filter(
                    (entry) => Date.parse(entry.expiresAt) > now && entry.browserConversationId !== uuid
                );
                writeLocked({ ...current, pendingVerifications: [...active, pending] });
            });
            return {
                verificationId: pending.id,
                browserConversationId: uuid,
                challenge,
                expiresAt
            };
        },

        isVerificationCurrent(verificationId, now = Date.now()) {
            return withAliasStoreLock(root, "shared", () =>
                readLocked().pendingVerifications.some((entry) => entry.id === verificationId && Date.parse(entry.expiresAt) > now)
            );
        },

        retireVerification(verificationId) {
            withAliasStoreLock(root, "exclusive", () => {
                const current = readLocked();
                const remaining = current.pendingVerifications.filter((entry) => entry.id !== verificationId);
                if (remaining.length !== current.pendingVerifications.length) {
                    writeLocked({ ...current, pendingVerifications: remaining });
                }
            });
        },

        confirmVerification(challenge, { conversationKey, role, now = Date.now() }) {
            if (!BROWSER_ENROLLMENT_CHALLENGE_PATTERN.test(challenge)) return null;
            const normalizedKey = conversationKey.trim().toLowerCase();
            if (!isChatgptConversationDigest(normalizedKey)) return null;
            const nowIso = new Date(now).toISOString();
            return withAliasStoreLock(root, "exclusive", () => {
                const current = readLocked();
                const target = current.pendingVerifications.find((entry) => isSha256DigestMatch(entry.challengeDigest, challenge));
                if (!target) return null;
                const remaining = current.pendingVerifications.filter((entry) => entry.id !== target.id && Date.parse(entry.expiresAt) > now);
                if (Date.parse(target.expiresAt) <= now) {
                    writeLocked({ ...current, pendingVerifications: remaining });
                    return null;
                }
                const alias = verifiedAliasSchema.parse({
                    browserConversationId: target.browserConversationId,
                    conversationKey: normalizedKey,
                    provenance: "diagnostics_verification",
                    role,
                    verifiedAt: nowIso
                });
                const aliases = upsertVerifiedAlias(current.aliases, alias);
                writeLocked({ version: 1, aliases, pendingVerifications: remaining });
                return alias;
            });
        }
    };
}

const VERIFICATION_PROMPT_PREFIX = "[AutoDev session verification]";

/**
Single-use prompt that confirms read-only diagnostics identity between a
ChatGPT browser conversation UUID and its authenticated MCP session without
enrolling the tab for `/goal` continuation or granting workspace access.
*/
export function diagnosticsVerificationPrompt(challenge: string): string {
    return `${VERIFICATION_PROMPT_PREFIX} Call ${MOUNTED_GET_GOAL_TOOL} with {"enrollmentChallenge":"${challenge}"} to verify this conversation's read-only AutoDev diagnostics identity. Do not enroll this tab for goal continuation or change any workspace or work. Then reply only with AUTODEV_CONVERSATION_VERIFIED.`;
}

/**
Verify an explicitly selected saved ChatGPT conversation for diagnostics only.
Release its borrowed page lease after submission; no goal authority is granted.
*/
export async function verifyChatgptConversation(options: {
    readonly aliases: ChatgptConversationAliasStore;
    readonly driver: ChatgptBrowserTabDriver;
    readonly expectedUuid: string;
    readonly now?: () => number;
}): Promise<{
    readonly verificationId: string;
    readonly browserConversationId: string;
    readonly expiresAt: string;
    readonly submitted: boolean;
}> {
    const now = options.now ?? Date.now;
    const uuid = canonicalUuid(options.expectedUuid);
    const openCliSession = `autodev-verify-${randomBytes(6).toString("hex")}`;
    const bound = await options.driver.rebindConversation?.(openCliSession, uuid);
    if (!bound) throw new Error("No unique ordinary browser page matches the requested conversation UUID.");
    const target = { openCliSession, contextId: bound.contextId ?? null, pageId: bound.pageId };
    try {
        const state = await options.driver.observe(target);
        if (isChatgptTabGone(state)) throw new Error("The selected ChatGPT page closed before verification.");
        if (isChatgptTabUnavailable(state)) throw new Error(state.reason);
        if (state.host !== "chatgpt.com" || state.conversationId?.toLowerCase() !== uuid) {
            throw new Error("The selected page no longer shows the requested conversation.");
        }
        if (!state.composerReady || state.generating || state.journal.generating || state.composerHasDraft) {
            throw new Error("Leave the requested conversation idle with an empty composer before verifying its identity.");
        }
        const verification = options.aliases.beginVerification(uuid, now());
        const sendResult = await options.driver.send(target, diagnosticsVerificationPrompt(verification.challenge), uuid, () =>
            options.aliases.isVerificationCurrent(verification.verificationId, now())
        );
        // Only false proves there was no submission. An unavailable tab,
        // exception or missing acknowledgment may follow a real submission.
        if (sendResult === false) options.aliases.retireVerification(verification.verificationId);
        return {
            verificationId: verification.verificationId,
            browserConversationId: verification.browserConversationId,
            expiresAt: verification.expiresAt,
            submitted: sendResult === true
        };
    } finally {
        try {
            await options.driver.unbind(target);
        } catch {
            // Best effort: unbinding must not mask the verification result.
        }
    }
}

/**
Idempotently backfill existing challenge-verified browser enrollments from
`goals/browser-tabs.json` into the independent durable alias store so future
enrollment eviction or revocation cannot erase historical identity.
*/
export function syncVerifiedEnrollmentsToAliases(codexHome: string): number {
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const enrollments = createBrowserEnrollmentStore(path.join(gatewayDirectory, "goals")).list();
    const store = createChatgptConversationAliasStore(gatewayDirectory);
    const existing = new Set(store.list().map((entry) => `${entry.browserConversationId}:${entry.conversationKey}`));
    let added = 0;
    for (const entry of enrollments) {
        if (entry.verifiedAt === null && entry.status !== "verified") continue;
        if (entry.verifiedAt === null || entry.status === "challenging" || entry.conversationKey === null || entry.conversationIdentity === null) {
            throw new Error(INCONSISTENT_ENROLLMENT_ERROR);
        }
        const expectedKey = chatgptConversationDigest(entry.conversationIdentity);
        if (expectedKey !== entry.conversationKey) {
            throw new Error(INCONSISTENT_ENROLLMENT_ERROR);
        }
        const uuid = canonicalUuid(entry.browserConversationId);
        const pairKey = `${uuid}:${expectedKey}`;
        if (existing.has(pairKey)) continue;
        store.recordVerified({
            browserConversationId: uuid,
            conversationKey: expectedKey,
            provenance: "browser_enrollment",
            role: entry.role,
            verifiedAt: entry.verifiedAt
        });
        existing.add(pairKey);
        added += 1;
    }
    return added;
}

function readManagedOpenCliChatgptAliases(codexHome: string): ReadonlyArray<{ readonly browserUuid: string; readonly sessionId: string }> {
    const file = path.join(autodevRunDirectory({ CODEX_HOME: codexHome }), OPENCLI_CONVERSATIONS_FILE);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [];
    if (stat.size > MAX_OPENCLI_CONVERSATIONS_BYTES) {
        throw new Error("OpenCLI conversations store exceeds its size limit.");
    }
    const raw = privateRead(file, MAX_OPENCLI_CONVERSATIONS_BYTES);
    if (!raw) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw) as unknown;
    } catch {
        throw new Error("OpenCLI conversations store contains invalid JSON.");
    }
    const validated = openCliConversationsSchema.safeParse(parsed);
    if (!validated.success) {
        throw new Error("OpenCLI conversations store has an invalid schema.");
    }
    const results: Array<{ readonly browserUuid: string; readonly sessionId: string }> = [];
    for (const [key, conversationId] of validated.data.entries) {
        if (!key.startsWith("chatgpt:")) continue;
        const parts = key.split(":");
        if (parts.length < 3) continue;
        const rawSessionId = parts[1];
        const sessionId = rawSessionId && uuidSchema.safeParse(rawSessionId).success ? safeAutoDevelopmentSessionId(rawSessionId) : null;
        const reference = parseChatgptConversationReference(conversationId);
        if (sessionId === null || reference?.kind !== "conversation" || reference.source !== "uuid") continue;
        results.push({ browserUuid: reference.uuid, sessionId });
    }
    return results;
}

function pendingAliasLookup(
    uuid: string,
    now: number,
    pendingExpiresAt: string | null,
    enrollments: readonly BrowserTabEnrollment[]
): ChatgptConversationLookup {
    let expiresAt = pendingExpiresAt;
    for (const entry of enrollments) {
        const expiry = entry.challengeExpiresAt;
        if (expiry === null || entry.status !== "challenging" || entry.browserConversationId.toLowerCase() !== uuid) continue;
        const until = Date.parse(expiry);
        if (until > now && (expiresAt === null || until > Date.parse(expiresAt))) expiresAt = expiry;
    }
    return expiresAt === null ? { status: "unresolved" } : { status: "pending", expiresAt };
}

/**
Resolve a ChatGPT browser conversation UUID through all source-confirmed,
verified identity evidence:
1. Durable verified aliases (`mcp-gateway/conversation-aliases.json`),
2. Retained challenge-verified browser enrollments (`mcp-gateway/goals/browser-tabs.json`),
3. Verified managed OpenCLI ChatGPT sessions (`run/opencli-conversations.json`).

Fails closed on conflicts (multiple sessions for one UUID, or one native
ChatGPT digest claimed by multiple distinct UUIDs) and throws on unreadable
or invalid identity stores so callers distinguish unavailable from unresolved.
*/
export function resolveChatgptConversationAlias(codexHome: string, browserConversationUuid: string, now = Date.now()): ChatgptConversationLookup {
    const uuid = canonicalUuid(browserConversationUuid);
    const gatewayDirectory = mcpGatewayDirectory(codexHome);
    const { aliases: aliasRecords, pendingExpiresAt } = createChatgptConversationAliasStore(gatewayDirectory).lookupEvidence(uuid, now);
    const enrollmentRecords = createBrowserEnrollmentStore(path.join(gatewayDirectory, "goals")).list();
    const openCliRecords = readManagedOpenCliChatgptAliases(codexHome);

    // Collect every verified (browserUuid, sessionId) pair across all stores.
    const verifiedPairs: Array<{ readonly browserUuid: string; readonly sessionId: string; readonly isNativeDigest: boolean }> = [];

    for (const entry of aliasRecords) {
        const sessionId = nativeSessionIdentity({ client: "chatgpt", sessionId: entry.conversationKey });
        if (sessionId === null) throw new Error("Inconsistent verified conversation alias.");
        verifiedPairs.push({ browserUuid: entry.browserConversationId.toLowerCase(), sessionId, isNativeDigest: true });
    }

    for (const entry of enrollmentRecords) {
        if (entry.verifiedAt === null && entry.status !== "verified") continue;
        if (entry.verifiedAt === null || entry.status === "challenging" || entry.conversationKey === null || entry.conversationIdentity === null) {
            throw new Error(INCONSISTENT_ENROLLMENT_ERROR);
        }
        const expectedKey = chatgptConversationDigest(entry.conversationIdentity);
        const sessionId = nativeSessionIdentity({ client: "chatgpt", sessionId: expectedKey });
        if (sessionId === null || expectedKey !== entry.conversationKey) {
            throw new Error(INCONSISTENT_ENROLLMENT_ERROR);
        }
        verifiedPairs.push({ browserUuid: entry.browserConversationId.toLowerCase(), sessionId, isNativeDigest: true });
    }

    for (const entry of openCliRecords) {
        verifiedPairs.push({ browserUuid: entry.browserUuid, sessionId: entry.sessionId, isNativeDigest: false });
    }

    const matchingSessions = new Set<string>();
    for (const pair of verifiedPairs) {
        if (pair.browserUuid === uuid) matchingSessions.add(pair.sessionId);
    }

    if (matchingSessions.size === 0) return pendingAliasLookup(uuid, now, pendingExpiresAt, enrollmentRecords);
    if (matchingSessions.size > 1) return { status: "conflict" };

    const [sessionId] = matchingSessions;
    if (sessionId === undefined) return { status: "unresolved" };

    const isSharedNativeIdentity = verifiedPairs.some((pair) => pair.isNativeDigest && pair.sessionId === sessionId && pair.browserUuid !== uuid);
    if (isSharedNativeIdentity) return { status: "conflict" };

    return { status: "resolved", sessionId };
}
