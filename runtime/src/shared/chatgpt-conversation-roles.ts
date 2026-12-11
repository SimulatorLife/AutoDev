/**
Which AutoDev role each ChatGPT conversation acts as.

ChatGPT reaches AutoDev through one app, so every conversation lands on the
same published surface. The gateway decides a call's role from the
conversation it belongs to: a conversation the operator opens is the primary
role's, and a conversation a role turn opens is bound to that role by a
single-use challenge. The Runtime issues the challenge before the turn, the
turn's first message asks the model to present it through
`workspace__bind_role`, and the gateway binds the presenting conversation's
platform identity (`_meta["openai/session"]`) to the challenge's role. The
platform identity is opaque, so nothing here derives a binding from a browser
conversation ID, a timestamp or a workspace.
*/
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, lstatSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { mcpGatewayDirectory } from "./local-admission.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "./private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "./runtime-directory-lease.ts";

const CONVERSATION_ROLES_FILE = "conversation-roles.json";
const CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_BINDINGS = 1024;
const MAX_CHALLENGES = 64;
const MAX_FILE_BYTES = 512 * 1024;

export const ROLE_BINDING_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{32}$/u;
const CONVERSATION_KEY_PATTERN = /^[0-9a-f]{24}$/u;

const isoSchema = z.iso.datetime();
const roleSchema = z.string().regex(/^[a-z0-9-]+$/u);
const conversationKeySchema = z.string().regex(CONVERSATION_KEY_PATTERN);

const bindingSchema = z.strictObject({
    conversationKey: conversationKeySchema,
    role: roleSchema,
    boundAt: isoSchema
});
const challengeSchema = z.strictObject({
    id: z.string().uuid(),
    role: roleSchema,
    challengeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    expiresAt: isoSchema,
    // Set once a conversation presents the challenge; the issuer reads it back.
    conversationKey: conversationKeySchema.nullable()
});
const fileSchema = z.strictObject({
    version: z.literal(1),
    bindings: z.array(bindingSchema).max(MAX_BINDINGS),
    challenges: z.array(challengeSchema).max(MAX_CHALLENGES)
});
type RoleStoreData = z.infer<typeof fileSchema>;
export type ChatgptConversationRoleBinding = z.infer<typeof bindingSchema>;

const EMPTY: RoleStoreData = { version: 1, bindings: [], challenges: [] };
const LEASE_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const MAX_LEASE_ATTEMPTS = 8;
const LEASE_BACKOFF_MS = 15;

function sha256Hex(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
}

function isDigestMatch(expectedHex: string, candidate: string): boolean {
    const left = Buffer.from(expectedHex, "hex");
    const right = Buffer.from(sha256Hex(candidate), "hex");
    return left.length === right.length && timingSafeEqual(left, right);
}

export interface ChatgptConversationRoleStore {
    /**
  The role a conversation is bound to, or null when it has none.
  */
    roleOf(conversationKey: string): string | null;
    /**
  Issue a single-use challenge that binds the presenting conversation to a role.
  */
    issueChallenge(role: string, now?: number): { readonly id: string; readonly challenge: string; readonly expiresAt: string };
    /**
  Bind the presenting conversation to the challenge's role. Returns the
  binding, or null when the challenge is unknown, expired or already used.
  */
    confirm(challenge: string, conversationKey: string, now?: number): ChatgptConversationRoleBinding | null;
    /**
  The conversation that presented an issued challenge, or null while none has.
  */
    presentedBy(challengeId: string): string | null;
    /**
  Withdraw an issued challenge its issuer no longer needs.
  */
    withdraw(challengeId: string): void;
}

function withLock<T>(root: string, mode: "shared" | "exclusive", operation: () => T): T {
    ensurePrivateDirectory(root);
    let lease: number | null = null;
    for (let attempt = 0; lease === null && attempt < MAX_LEASE_ATTEMPTS; attempt += 1) {
        if (attempt > 0) Atomics.wait(LEASE_WAIT_BUFFER, 0, 0, LEASE_BACKOFF_MS * attempt);
        lease = tryAcquireRuntimeDirectoryLease(root, mode);
    }
    if (lease === null) throw new Error("The ChatGPT conversation role store is busy; retry.");
    try {
        assertPrivateDirectory(root);
        return operation();
    } finally {
        closeSync(lease);
    }
}

function readStore(file: string): RoleStoreData {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return EMPTY;
    if (stat.size > MAX_FILE_BYTES) throw new Error("ChatGPT conversation role store exceeds its size limit.");
    const raw = privateRead(file, MAX_FILE_BYTES);
    if (!raw) return EMPTY;
    const parsed = fileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error("ChatGPT conversation role store has an invalid schema.");
    return parsed.data;
}

function writeStore(file: string, data: RoleStoreData, now: number): void {
    const next = fileSchema.parse({
        version: 1,
        bindings: data.bindings.slice(-MAX_BINDINGS),
        challenges: data.challenges.filter((entry) => Date.parse(entry.expiresAt) > now).slice(-MAX_CHALLENGES)
    });
    privateWrite(file, JSON.stringify(next));
}

export function createChatgptConversationRoleStore(codexHome: string): ChatgptConversationRoleStore {
    const root = path.resolve(mcpGatewayDirectory(codexHome));
    const file = path.join(root, CONVERSATION_ROLES_FILE);
    const read = () => readStore(file);
    const write = (data: RoleStoreData, now: number) => writeStore(file, data, now);

    return {
        roleOf(conversationKey) {
            return withLock(root, "shared", () => read().bindings.find((entry) => entry.conversationKey === conversationKey)?.role ?? null);
        },

        issueChallenge(role, now = Date.now()) {
            const challenge = randomBytes(24).toString("base64url");
            const entry = challengeSchema.parse({
                id: randomUUID(),
                role,
                challengeDigest: sha256Hex(challenge),
                expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
                conversationKey: null
            });
            withLock(root, "exclusive", () => {
                const current = read();
                write({ ...current, challenges: [...current.challenges, entry] }, now);
            });
            return { id: entry.id, challenge, expiresAt: entry.expiresAt };
        },

        confirm(challenge, conversationKey, now = Date.now()) {
            if (!ROLE_BINDING_CHALLENGE_PATTERN.test(challenge) || !CONVERSATION_KEY_PATTERN.test(conversationKey)) return null;
            return withLock(root, "exclusive", () => {
                const current = read();
                const target = current.challenges.find(
                    (entry) => entry.conversationKey === null && Date.parse(entry.expiresAt) > now && isDigestMatch(entry.challengeDigest, challenge)
                );
                if (!target) return null;
                const binding = bindingSchema.parse({ conversationKey, role: target.role, boundAt: new Date(now).toISOString() });
                write(
                    {
                        version: 1,
                        bindings: [...current.bindings.filter((entry) => entry.conversationKey !== conversationKey), binding],
                        challenges: current.challenges.map((entry) => (entry.id === target.id ? { ...entry, conversationKey } : entry))
                    },
                    now
                );
                return binding;
            });
        },

        presentedBy(challengeId) {
            return withLock(root, "shared", () => read().challenges.find((entry) => entry.id === challengeId)?.conversationKey ?? null);
        },

        withdraw(challengeId) {
            withLock(root, "exclusive", () => {
                const current = read();
                if (current.challenges.every((entry) => entry.id !== challengeId)) return;
                write({ ...current, challenges: current.challenges.filter((entry) => entry.id !== challengeId) }, Date.now());
            });
        }
    };
}

const ROLE_BINDING_PROMPT_PREFIX = "[AutoDev role binding]";

/**
The single message that binds a new conversation to its role before any work
is sent to it.
*/
export function roleBindingPrompt(challenge: string): string {
    return `${ROLE_BINDING_PROMPT_PREFIX} Call workspace__bind_role with {"challenge":"${challenge}"} and do no other work. Then reply only with AUTODEV_ROLE_BOUND.`;
}
