/**
Durable, verified bindings between an operator-enrolled ChatGPT browser tab and
the authenticated MCP conversation it hosts.

A browser conversation UUID and the anonymized `openai/session` identity the
plugin receives are never assumed equal. Enrollment proves the mapping with a
one-time challenge: the operator binds their focused tab, AutoDev submits a
message carrying a random challenge into exactly that tab, and the binding is
verified only when an authenticated `workspace__get_goal` call presents the
challenge. Only the conversation that received the message can know it.

Records live in the gateway's private goal directory and share its write
lease. They also carry the in-flight automatic dispatch (including its
settlement token), so a gateway restart neither forgets nor repeats a
submission.
*/
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";

import { CHATGPT_GOAL_BROWSER_DECISIONS, CHATGPT_GOAL_BROWSER_LIFECYCLES, type ChatgptGoalBrowserTabView } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { privateRead, privateWrite } from "../shared/private-service-files.ts";
import { BROWSER_ENROLLMENT_CHALLENGE_PATTERN, withGoalStoreWriteLock } from "./chatgpt-goals.ts";

export const BROWSER_ENROLLMENT_CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_ENROLLMENTS = 64;
const MAX_FILE_BYTES = 256 * 1024;
const FILE_NAME = "browser-tabs.json";

const isoSchema = z.iso.datetime();
const reasonSchema = z.string().trim().min(1).max(240);

export type BrowserContinuationDecision = (typeof CHATGPT_GOAL_BROWSER_DECISIONS)[number];

const inFlightSchema = z.strictObject({
    dispatchId: z.string().uuid(),
    revision: z.number().int().positive(),
    settlementToken: z.string().uuid(),
    baselinePromptId: z.string().max(128).nullable(),
    baselineJournal: z.string().uuid(),
    claimedAt: isoSchema,
    sentAt: isoSchema.nullable(),
    sendResult: z.enum(["pending", "acknowledged", "not_sent", "error"])
});
export type BrowserInFlightDispatch = z.infer<typeof inFlightSchema>;

const observationSchema = z.strictObject({
    lifecycle: z.enum(CHATGPT_GOAL_BROWSER_LIFECYCLES).nullable(),
    reason: reasonSchema,
    decision: z.enum(CHATGPT_GOAL_BROWSER_DECISIONS),
    observedAt: isoSchema
});

const enrollmentFields = {
    id: z.string().uuid(),
    browserConversationId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
    openCliSession: z.string().regex(/^autodev-goal-[a-f0-9]{12}$/u),
    contextId: z.string().max(128).nullable(),
    createdAt: isoSchema,
    challengeDigest: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .nullable(),
    challengeExpiresAt: isoSchema.nullable(),
    conversationKey: z.string().max(128).nullable(),
    role: z
        .string()
        .regex(/^[a-z0-9-]+$/u)
        .nullable(),
    conversationIdentity: z.string().max(512).nullable(),
    verifiedAt: isoSchema.nullable(),
    revokedAt: isoSchema.nullable(),
    revokedReason: reasonSchema.nullable(),
    lastContinuedTurnKey: z.string().max(400).nullable(),
    inFlight: inFlightSchema.nullable(),
    observation: observationSchema.nullable()
};

const pageIdSchema = z.string().min(1).max(128);
const liveEnrollmentSchema = z.strictObject({
    ...enrollmentFields,
    pageId: pageIdSchema,
    status: z.enum(["challenging", "verified"])
});
const revokedEnrollmentSchema = z.strictObject({
    ...enrollmentFields,
    pageId: pageIdSchema.nullable(),
    status: z.literal("revoked")
});
const enrollmentSchema = z.discriminatedUnion("status", [liveEnrollmentSchema, revokedEnrollmentSchema]);
export type BrowserTabEnrollment = z.infer<typeof enrollmentSchema>;

const fileSchema = z.strictObject({
    version: z.literal(2),
    enrollments: z.array(enrollmentSchema).max(MAX_ENROLLMENTS)
});
const versionOneEnrollmentSchema = z.strictObject({
    ...enrollmentFields,
    tabPage: z.unknown().optional(),
    status: z.enum(["challenging", "verified", "revoked"])
});
const versionOneFileSchema = z.strictObject({
    version: z.literal(1),
    enrollments: z.array(versionOneEnrollmentSchema).max(MAX_ENROLLMENTS)
});

function digest(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
}

function isDigestMatch(expected: string, candidate: string): boolean {
    const left = Buffer.from(expected, "hex");
    const right = Buffer.from(digest(candidate), "hex");
    return left.length === right.length && timingSafeEqual(left, right);
}

function revokedEnrollment(entry: BrowserTabEnrollment, reason: string, nowIso: string): BrowserTabEnrollment {
    if (entry.status === "revoked") return entry;
    return {
        ...entry,
        status: "revoked",
        challengeDigest: null,
        challengeExpiresAt: null,
        revokedAt: nowIso,
        revokedReason: reason.slice(0, 240)
    };
}

export interface BrowserEnrollmentStore {
    list(): readonly BrowserTabEnrollment[];
    begin(input: {
        readonly browserConversationId: string;
        readonly openCliSession: string;
        readonly contextId: string | null;
        readonly pageId: string;
        readonly now?: number;
    }): { readonly enrollment: BrowserTabEnrollment; readonly challenge: string };
    /**
  Verify a challenge presented by an authenticated MCP conversation. Returns
  the verified enrollment, or null for an unknown, expired or used challenge.
  */
    confirm(
        challenge: string,
        conversation: {
            readonly conversationKey: string;
            readonly role: string;
            readonly conversationIdentity: string;
            readonly now?: number;
        }
    ): BrowserTabEnrollment | null;
    verifiedFor(conversationKey: string, role: string): BrowserTabEnrollment | null;
    /**
  Apply `change` to one live enrollment under the store lease. Returns the
  updated record, or null when it was revoked or replaced meanwhile.
  */
    update(id: string, change: (enrollment: BrowserTabEnrollment) => BrowserTabEnrollment): BrowserTabEnrollment | null;
    revoke(id: string, reason: string, now?: number): BrowserTabEnrollment | null;
}

export function createBrowserEnrollmentStore(directory: string): BrowserEnrollmentStore {
    const root = path.resolve(directory);
    const file = path.join(root, FILE_NAME);

    function invalidStore(message: string, error?: z.ZodError): Error {
        const fields = error
            ? [...new Set(error.issues.map((issue) => issue.path.map(String).join(".") || "root"))].slice(0, 8).join(", ")
            : "";
        return new Error(
            "Browser tab enrollment store " +
                message +
                "; the existing file was left unchanged." +
                (fields ? " Invalid fields: " + fields + "." : "") +
                " Restore a valid backup or re-enroll only after the record is repaired."
        );
    }

    function migrateVersionOne(entry: z.infer<typeof versionOneEnrollmentSchema>): BrowserTabEnrollment {
        const { tabPage, ...historical } = entry;
        const parsedPageId = pageIdSchema.safeParse(tabPage);
        if (parsedPageId.success) return enrollmentSchema.parse({ ...historical, pageId: parsedPageId.data });
        if (entry.status === "revoked") return enrollmentSchema.parse({ ...historical, pageId: null });

        return revokedEnrollmentSchema.parse({
            ...historical,
            pageId: null,
            status: "revoked",
            challengeDigest: null,
            challengeExpiresAt: null,
            revokedAt: entry.verifiedAt ?? entry.createdAt,
            revokedReason: "Legacy enrollment has no valid page identity; re-enrollment is required."
        });
    }

    function readLocked(): BrowserTabEnrollment[] {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return [];
        if (stat.size > MAX_FILE_BYTES) throw invalidStore("exceeds its size limit");
        let raw: string;
        try {
            raw = privateRead(file, MAX_FILE_BYTES);
        } catch (error) {
            if (error instanceof Error && error.message.includes("exceeds read capacity")) {
                throw invalidStore("exceeds its size limit");
            }
            throw error;
        }
        if (Buffer.byteLength(raw, "utf8") > MAX_FILE_BYTES) throw invalidStore("exceeds its size limit");

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw) as unknown;
        } catch {
            throw invalidStore("contains invalid JSON");
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw invalidStore("does not contain an object");
        }

        const version = (parsed as { readonly version?: unknown }).version;
        if (version === 2) {
            const current = fileSchema.safeParse(parsed);
            if (!current.success) throw invalidStore("has an invalid version 2 record", current.error);
            return current.data.enrollments;
        }
        if (version === 1) {
            const legacy = versionOneFileSchema.safeParse(parsed);
            if (!legacy.success) throw invalidStore("has an invalid version 1 record", legacy.error);
            const migrated = legacy.data.enrollments.map(migrateVersionOne);
            return write(migrated);
        }
        throw invalidStore("has an unsupported schema version");
    }

    function write(enrollments: readonly BrowserTabEnrollment[]): BrowserTabEnrollment[] {
        // Revoked history is kept for diagnostics but bounded; live records win.
        const live = enrollments.filter((entry) => entry.status !== "revoked");
        const revoked = enrollments.filter((entry) => entry.status === "revoked");
        const kept = [...revoked.slice(Math.max(0, revoked.length - (MAX_ENROLLMENTS - live.length))), ...live];
        if (live.length > MAX_ENROLLMENTS) throw new Error("Too many enrolled browser tabs.");
        const encoded = JSON.stringify(fileSchema.parse({ version: 2, enrollments: kept }));
        if (Buffer.byteLength(encoded, "utf8") > MAX_FILE_BYTES) {
            throw new Error("The browser tab enrollment record is full.");
        }
        privateWrite(file, encoded);
        return kept;
    }

    return {
        list: () => withGoalStoreWriteLock(root, () => readLocked()),

        begin({ browserConversationId, openCliSession, contextId, pageId, now = Date.now() }) {
            const nowIso = new Date(now).toISOString();
            const challenge = randomBytes(24).toString("base64url");
            const enrollment: BrowserTabEnrollment = enrollmentSchema.parse({
                id: randomUUID(),
                browserConversationId,
                openCliSession,
                contextId,
                pageId,
                status: "challenging",
                createdAt: nowIso,
                challengeDigest: digest(challenge),
                challengeExpiresAt: new Date(now + BROWSER_ENROLLMENT_CHALLENGE_TTL_MS).toISOString(),
                conversationKey: null,
                role: null,
                conversationIdentity: null,
                verifiedAt: null,
                revokedAt: null,
                revokedReason: null,
                lastContinuedTurnKey: null,
                inFlight: null,
                observation: null
            });
            withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const blocking = current.find((entry) => entry.browserConversationId === browserConversationId && entry.inFlight !== null);
                if (blocking) {
                    throw new Error("This conversation's enrolled tab has an unsettled continuation; reconcile it first.");
                }
                // One live enrollment per browser conversation: a re-enrolment (for
                // example from another tab) replaces the stale one.
                write([
                    ...current.map((entry) =>
                        entry.browserConversationId === browserConversationId
                            ? revokedEnrollment(entry, "Replaced by a newer enrollment of this conversation.", nowIso)
                            : entry
                    ),
                    enrollment
                ]);
            });
            return { enrollment, challenge };
        },

        confirm(challenge, { conversationKey, role, conversationIdentity, now = Date.now() }) {
            if (!BROWSER_ENROLLMENT_CHALLENGE_PATTERN.test(challenge)) return null;
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const target = current.find(
                    (entry) => entry.status === "challenging" && entry.challengeDigest !== null && isDigestMatch(entry.challengeDigest, challenge)
                );
                if (!target || target.status !== "challenging") return null;
                if (!target.challengeExpiresAt || Date.parse(target.challengeExpiresAt) <= now) {
                    write(
                        current.map((entry) =>
                            entry.id === target.id ? revokedEnrollment(entry, "The enrollment challenge expired before confirmation.", nowIso) : entry
                        )
                    );
                    return null;
                }
                const replacement = current.find(
                    (entry) =>
                        entry.id !== target.id && entry.status === "verified" && entry.conversationKey === conversationKey && entry.role === role
                );
                if (replacement?.inFlight) {
                    throw new Error("This conversation's previously enrolled tab has an unsettled continuation.");
                }
                const verified: BrowserTabEnrollment = {
                    ...target,
                    status: "verified",
                    challengeDigest: null,
                    challengeExpiresAt: null,
                    conversationKey,
                    role,
                    conversationIdentity,
                    verifiedAt: nowIso
                };
                write(
                    current.map((entry) => {
                        if (entry.id === target.id) return verified;
                        return entry.id === replacement?.id
                            ? revokedEnrollment(entry, "Replaced by a newly verified tab for this conversation.", nowIso)
                            : entry;
                    })
                );
                return verified;
            });
        },

        verifiedFor(conversationKey, role) {
            return (
                withGoalStoreWriteLock(root, () => readLocked()).find(
                    (entry) => entry.status === "verified" && entry.conversationKey === conversationKey && entry.role === role
                ) ?? null
            );
        },

        update(id, change) {
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (!entry || entry.status === "revoked") return null;
                const updated = enrollmentSchema.parse(change(entry));
                if (updated.id !== entry.id || updated.status !== entry.status) {
                    throw new Error("Enrollment identity and status change only through confirm or revoke.");
                }
                write(current.map((candidate) => (candidate.id === id ? updated : candidate)));
                return updated;
            });
        },

        revoke(id, reason, now = Date.now()) {
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (!entry) return null;
                if (entry.inFlight) {
                    throw new Error("The enrolled tab has an unsettled continuation; reconcile the goal before revoking it.");
                }
                const updated = revokedEnrollment(entry, reason, nowIso);
                write(current.map((candidate) => (candidate.id === id ? updated : candidate)));
                return updated;
            });
        }
    };
}

/**
The operator view of an enrollment: no raw conversation identity, challenge
digest or settlement token ever leaves the gateway's private directory.
*/
export type BrowserTabEnrollmentView = ChatgptGoalBrowserTabView;

export function toBrowserTabEnrollmentView(entry: BrowserTabEnrollment): BrowserTabEnrollmentView {
    return {
        enrollmentId: entry.id,
        status: entry.status,
        browserConversationId: entry.browserConversationId,
        conversationKey: entry.conversationKey,
        role: entry.role,
        createdAt: entry.createdAt,
        verifiedAt: entry.verifiedAt,
        revokedAt: entry.revokedAt,
        revokedReason: entry.revokedReason,
        inFlightDispatchId: entry.inFlight?.dispatchId ?? null,
        lastDecision: entry.observation
    };
}
