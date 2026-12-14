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
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { mcpGatewayDirectory } from "./local-admission.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "./private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "./runtime-directory-lease.ts";
import { isSha256DigestMatch, sha256Hex } from "./secure-digest.ts";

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

/**
The delegation a challenge belongs to: the worker it was issued for, the
coordinator that owns it, and the workspace it was admitted to. The issuer
knows these when it issues the challenge.
*/
const delegationContextSchema = z.strictObject({
    workerSession: z.string().min(1).max(512),
    coordinatorSession: z.string().min(1).max(512),
    workspace: z.string().min(1).max(4096)
});
export type ChatgptRoleDelegationContext = z.infer<typeof delegationContextSchema>;

/**
The complete delegation a binding authorizes. The execution id joins it: the
browser service stamps the challenge with the execution it admitted, so a
binding can only ever authorize the one turn it was issued for.
*/
const delegationSchema = delegationContextSchema.extend({
    executionId: z.string().uuid()
});
export type ChatgptRoleDelegation = z.infer<typeof delegationSchema>;

/**
A challenge's delegation before the browser service admitted a turn for it: the
execution id is stamped then, and not before.
*/
const challengeDelegationSchema = delegationContextSchema.extend({
    executionId: z.string().uuid().optional()
});

const bindingSchema = z.strictObject({
    conversationKey: conversationKeySchema,
    role: roleSchema,
    boundAt: isoSchema,
    // The delegation this binding authorizes. A binding without one predates
    // delegated turns and authorizes no delegated work.
    delegation: delegationSchema.optional()
});
const challengeSchema = z.strictObject({
    id: z.string().uuid(),
    role: roleSchema,
    challengeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    expiresAt: isoSchema,
    // Set once a conversation presents the challenge; the issuer reads it back.
    conversationKey: conversationKeySchema.nullable(),
    // The delegation the challenge belongs to. The execution id is stamped
    // when the browser service admits the turn that carries the challenge.
    delegation: challengeDelegationSchema.optional()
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

export interface ChatgptConversationRoleStore {
    /**
  The role a conversation is bound to, or null when it has none.
  */
    roleOf(conversationKey: string): string | null;
    /**
  Issue a single-use challenge that binds the presenting conversation to a role.

  The delegation records who the challenge was issued for, so a binding can be
  checked against the turn that asked for it.
  */
    issueChallenge(
        role: string,
        delegation?: ChatgptRoleDelegationContext,
        now?: number
    ): { readonly id: string; readonly challenge: string; readonly expiresAt: string };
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
  The binding an issued challenge produced, with the delegation it authorizes.
  */
    bindingOf(challengeId: string): ChatgptConversationRoleBinding | null;
    /**
  The binding a conversation holds, with the delegation it authorizes.
  */
    bindingFor(conversationKey: string): ChatgptConversationRoleBinding | null;
    /**
  Withdraw a conversation's binding. A binding whose delegation could not be
  authorized is removed, so it authorizes nothing afterwards.
  */
    revokeBinding(conversationKey: string): boolean;
    /**
  Record the execution a challenge was admitted for. Only the browser service
  that admitted the turn may stamp it, so the execution a binding authorizes is
  the one that actually ran.
  */
    stampExecution(challengeId: string, executionId: string, now?: number): boolean;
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

function roleOfConversation(root: string, file: string, conversationKey: string): string | null {
    return withLock(root, "shared", () => readStore(file).bindings.find((entry) => entry.conversationKey === conversationKey)?.role ?? null);
}

function issueChallenge(
    root: string,
    file: string,
    role: string,
    delegation: ChatgptRoleDelegationContext | undefined,
    now: number
): { readonly id: string; readonly challenge: string; readonly expiresAt: string } {
    const challenge = randomBytes(24).toString("base64url");
    const entry = challengeSchema.parse({
        id: randomUUID(),
        role,
        challengeDigest: sha256Hex(challenge),
        expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
        conversationKey: null,
        ...(delegation && { delegation })
    });
    withLock(root, "exclusive", () => {
        const current = readStore(file);
        writeStore(file, { ...current, challenges: [...current.challenges, entry] }, now);
    });
    return { id: entry.id, challenge, expiresAt: entry.expiresAt };
}

function confirmChallenge(
    root: string,
    file: string,
    challenge: string,
    conversationKey: string,
    now: number
): ChatgptConversationRoleBinding | null {
    if (!ROLE_BINDING_CHALLENGE_PATTERN.test(challenge) || !CONVERSATION_KEY_PATTERN.test(conversationKey)) return null;
    return withLock(root, "exclusive", () => {
        const current = readStore(file);
        const target = current.challenges.find(
            (entry) => entry.conversationKey === null && Date.parse(entry.expiresAt) > now && isSha256DigestMatch(entry.challengeDigest, challenge)
        );
        if (!target) return null;
        // The binding carries the delegation the challenge was issued for.
        // The gateway never chooses it: it can only confirm the challenge that
        // carries it. A challenge that no admitted turn stamped authorizes no
        // delegated work.
        const delegation = target.delegation?.executionId
            ? delegationSchema.parse({ ...target.delegation, executionId: target.delegation.executionId })
            : null;
        const binding = bindingSchema.parse({
            conversationKey,
            role: target.role,
            boundAt: new Date(now).toISOString(),
            ...(delegation && { delegation })
        });
        writeStore(
            file,
            {
                version: 1,
                bindings: [...current.bindings.filter((entry) => entry.conversationKey !== conversationKey), binding],
                challenges: current.challenges.map((entry) => (entry.id === target.id ? { ...entry, conversationKey } : entry))
            },
            now
        );
        return binding;
    });
}

function presentedConversation(root: string, file: string, challengeId: string): string | null {
    return withLock(root, "shared", () => readStore(file).challenges.find((entry) => entry.id === challengeId)?.conversationKey ?? null);
}

function bindingForChallenge(root: string, file: string, challengeId: string): ChatgptConversationRoleBinding | null {
    return withLock(root, "shared", () => {
        const current = readStore(file);
        const challenge = current.challenges.find((entry) => entry.id === challengeId);
        if (!challenge?.conversationKey) return null;
        return current.bindings.find((entry) => entry.conversationKey === challenge.conversationKey) ?? null;
    });
}

function bindingForConversation(root: string, file: string, conversationKey: string): ChatgptConversationRoleBinding | null {
    return withLock(root, "shared", () => readStore(file).bindings.find((entry) => entry.conversationKey === conversationKey) ?? null);
}

/**
Withdraw a conversation's binding and return the binding that was withdrawn.
*/
function withdrawnConversationBinding(root: string, file: string, conversationKey: string): ChatgptConversationRoleBinding | null {
    return withLock(root, "exclusive", () => {
        const current = readStore(file);
        const withdrawn = current.bindings.find((entry) => entry.conversationKey === conversationKey) ?? null;
        if (!withdrawn) return null;
        writeStore(file, { ...current, bindings: current.bindings.filter((entry) => entry.conversationKey !== conversationKey) }, Date.now());
        return withdrawn;
    });
}

/**
Stamp a challenge with the execution it was admitted for, and return the
stamped challenge. A challenge that cannot be stamped authorizes nothing.
*/
function stampedChallenge(
    root: string,
    file: string,
    challengeId: string,
    executionId: string,
    now: number
): RoleStoreData["challenges"][number] | null {
    return withLock(root, "exclusive", () => {
        const current = readStore(file);
        const target = current.challenges.find((entry) => entry.id === challengeId);
        // One challenge authorizes one execution: a second admission cannot
        // re-point it, and a challenge no admitted turn stamped authorizes
        // nothing at all.
        if (
            !target ||
            target.conversationKey !== null ||
            Date.parse(target.expiresAt) <= now ||
            !target.delegation ||
            target.delegation.executionId !== undefined
        ) {
            return null;
        }
        const stamped = challengeSchema.parse({
            ...target,
            delegation: challengeDelegationSchema.parse({ ...target.delegation, executionId })
        });
        writeStore(file, { ...current, challenges: current.challenges.map((entry) => (entry.id === challengeId ? stamped : entry)) }, now);
        return stamped;
    });
}

function withdrawChallenge(root: string, file: string, challengeId: string): void {
    withLock(root, "exclusive", () => {
        const current = readStore(file);
        if (current.challenges.every((entry) => entry.id !== challengeId)) return;
        writeStore(file, { ...current, challenges: current.challenges.filter((entry) => entry.id !== challengeId) }, Date.now());
    });
}

export function createChatgptConversationRoleStore(codexHome: string): ChatgptConversationRoleStore {
    const root = path.resolve(mcpGatewayDirectory(codexHome));
    const file = path.join(root, CONVERSATION_ROLES_FILE);
    return {
        roleOf: (conversationKey) => roleOfConversation(root, file, conversationKey),
        issueChallenge: (role, delegation, now = Date.now()) => issueChallenge(root, file, role, delegation, now),
        confirm: (challenge, conversationKey, now = Date.now()) => confirmChallenge(root, file, challenge, conversationKey, now),
        presentedBy: (challengeId) => presentedConversation(root, file, challengeId),
        bindingOf: (challengeId) => bindingForChallenge(root, file, challengeId),
        bindingFor: (conversationKey) => bindingForConversation(root, file, conversationKey),
        revokeBinding: (conversationKey) => withdrawnConversationBinding(root, file, conversationKey) !== null,
        stampExecution: (challengeId, executionId, now = Date.now()) => stampedChallenge(root, file, challengeId, executionId, now) !== null,
        withdraw: (challengeId) => withdrawChallenge(root, file, challengeId)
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
