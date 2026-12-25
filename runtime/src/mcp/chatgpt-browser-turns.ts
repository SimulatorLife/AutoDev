/**
Lifecycle observation and same-conversation submission for an explicitly
enrolled, operator-opened ChatGPT Chat tab.

A tab is bound through the bridge's explicit conversation-binding action.
The gateway establishes authenticated identity before requesting a binding;
operator diagnostics/recovery require an explicit native conversation target.
Nothing here opens, navigates or focuses tabs, and the managed provider
browser is never involved. Observation reuses
OpenCLI's single ChatGPT generation detector and its in-page turn journal
(`getChatGPTTurnState`), which report content-free metadata only: no message
text is read, stored or exported. Submission reuses OpenCLI's composer path
(`sendChatGPTMessage`). Neither decides whether to continue a goal: the gateway
goal coordinator alone owns eligibility, reservation and settlement.
*/
import { lstatSync } from "node:fs";
import path from "node:path";

import { type CHATGPT_GOAL_BROWSER_LIFECYCLES, isChatgptConversationDigest } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { checkOpencliBrowserBridgeReadiness, type OpencliBrowserBridgeReadiness } from "../shared/opencli-bridge-readiness.ts";
import { privateRead, privateWrite } from "../shared/private-service-files.ts";
import type { BrowserEnrollmentProofTarget } from "./chatgpt-browser-enrollments.ts";
import { withGoalStoreWriteLock } from "./chatgpt-goals.ts";

/**
Seconds a settled page must stay unchanged before its turn counts as finished.
Mirrors OpenCLI's `CHATGPT_STABLE_SECONDS`; the driver checks they agree.
*/
export const CHATGPT_TURN_STABLE_MS = 6000;

/**
The only host an enrolled ChatGPT tab may live on.
*/
const CHATGPT_HOST = "chatgpt.com";

const epochSchema = z.number().int().nonnegative();
const nullableEpochSchema = epochSchema.nullable();

/**
The page's report is untrusted input from a browser: validate its shape and
reject anything beyond the documented metadata.
*/
const chatgptTurnStateSchema = z.strictObject({
    host: z.string().max(253),
    conversationId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,128}$/u)
        .nullable(),
    unitCount: z.number().int().nonnegative(),
    userUnitCount: z.number().int().nonnegative(),
    assistantUnitCount: z.number().int().nonnegative(),
    lastRole: z.enum(["user", "assistant", "other"]).nullable(),
    lastAssistantFinal: z.boolean(),
    lastUserPromptId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/u)
        .nullable(),
    composerReady: z.boolean(),
    composerHasDraft: z.boolean(),
    generating: z.boolean(),
    journal: z.strictObject({
        instanceId: z.string().uuid(),
        installedAt: epochSchema,
        generating: z.boolean(),
        generationStartedAt: nullableEpochSchema,
        generationEndedAt: nullableEpochSchema,
        generations: z.number().int().nonnegative(),
        lastMutationAt: epochSchema,
        stopActivatedAt: nullableEpochSchema,
        humanSubmitAt: nullableEpochSchema,
        humanInputAt: nullableEpochSchema,
        automatedInput: z.boolean()
    }),
    observedAt: epochSchema
});
export type ChatgptTurnState = z.infer<typeof chatgptTurnStateSchema>;

export type ChatgptTabLifecycle = (typeof CHATGPT_GOAL_BROWSER_LIFECYCLES)[number];

export interface ChatgptTabLifecycleObservation {
    readonly lifecycle: ChatgptTabLifecycle;
    readonly reason: string;
    /**
  Identity of the observed turn: journal instance, generation ordinal and the
  accepted prompt that started it. Present only for terminal turns.
  */
    readonly turnKey: string | null;
}

/**
Classify one observation of an enrolled tab.

Only an observed generation that ended on a final assistant response, then
stayed unchanged for the stability window, is `completed`. A stop-control
activation during the turn is `cancelled` (AutoDev never activates it). A
settled turn without a final assistant response is `unknown`: ChatGPT shows
the same metadata while it waits on a tool between steps. A navigation,
another conversation, an unknown history (no generation observed since the
journal was installed, e.g. after a reload) or an unavailable composer is
`unknown`; a turn still settling is `inactive`. Idle alone is never completion.
*/
export function classifyChatgptTurn(state: ChatgptTurnState, expectedConversationId: string, now = state.observedAt): ChatgptTabLifecycleObservation {
    const unknown = (reason: string): ChatgptTabLifecycleObservation => ({
        lifecycle: "unknown",
        reason,
        turnKey: null
    });
    if (state.host !== CHATGPT_HOST) return unknown(`The enrolled tab is not on ${CHATGPT_HOST}.`);
    if (state.conversationId !== expectedConversationId) {
        return unknown("The enrolled tab is not showing its enrolled conversation.");
    }
    if (!state.composerReady) return unknown("The conversation composer is unavailable.");
    const { journal } = state;
    if (state.generating || journal.generating) {
        return { lifecycle: "generating", reason: "ChatGPT is generating a response.", turnKey: null };
    }
    const settledAt = Math.max(journal.lastMutationAt, journal.generationEndedAt ?? 0);
    if (now - settledAt < CHATGPT_TURN_STABLE_MS) {
        return { lifecycle: "inactive", reason: "The conversation is still settling.", turnKey: null };
    }
    if (journal.generations === 0 || journal.generationStartedAt === null) {
        return unknown("No turn has been observed since the page loaded; its outcome is unknown.");
    }
    const turnKey = `${journal.instanceId}:${String(journal.generations)}:${state.lastUserPromptId ?? "-"}`;
    if (journal.stopActivatedAt !== null && journal.stopActivatedAt >= journal.generationStartedAt) {
        return { lifecycle: "cancelled", reason: "The response was stopped in the browser.", turnKey };
    }
    if (state.lastRole === "assistant" && state.lastAssistantFinal) {
        return { lifecycle: "completed", reason: "The response finished and stayed settled.", turnKey };
    }
    // ChatGPT hides its stop control between the steps of a multi-tool turn, so
    // a settled page without a final assistant response is indistinguishable
    // from a tool wait; an error turn looks the same. Never call it failed.
    return unknown("The turn has no final assistant response yet (a tool wait or an interrupted turn).");
}

/**
Re-evaluate an enrolled tab when the goal already has a durable pending
continuation obligation (`pendingTurnKey`) from a previously observed completed
turn. Survives page reloads, browser restarts and returning to the enrolled
conversation after navigating away, while still failing closed on wrong
conversation, active generation, missing final assistant response, stop
activation, or human activity.
*/
export function classifyChatgptPendingTurnResume(
    state: ChatgptTurnState,
    expectedConversationId: string,
    pendingTurnKey: string,
    now = state.observedAt
): ChatgptTabLifecycleObservation {
    const direct = classifyChatgptTurn(state, expectedConversationId, now);
    if (direct.lifecycle !== "unknown") return direct;
    if (state.host !== CHATGPT_HOST || state.conversationId !== expectedConversationId || !state.composerReady) return direct;
    const { journal } = state;
    if (state.generating || journal.generating) return direct;
    const settledAt = Math.max(journal.lastMutationAt, journal.generationEndedAt ?? 0);
    if (now - settledAt < CHATGPT_TURN_STABLE_MS) {
        return { lifecycle: "inactive", reason: "The conversation is still settling.", turnKey: null };
    }
    if (journal.generations > 0 && journal.generationStartedAt !== null) return direct;
    if (journal.stopActivatedAt !== null) {
        return { lifecycle: "cancelled", reason: "The response was stopped in the browser.", turnKey: pendingTurnKey };
    }
    if (state.lastRole !== "assistant" || !state.lastAssistantFinal) return direct;
    // The durable obligation is bound to one accepted prompt. Without an
    // observed generation the page cannot prove which turn produced the final
    // response, so only the exact pending prompt qualifies. A different prompt
    // (a human message or the recovery challenge's own turn) or an absent or
    // unknown identity fails closed instead of being credited as progress.
    const pendingPromptId = pendingTurnKey.split(":").slice(2).join(":");
    if (pendingPromptId === "" || pendingPromptId === "-" || state.lastUserPromptId !== pendingPromptId) {
        return {
            lifecycle: "unknown",
            reason: "The settled conversation does not show the pending turn's prompt; its outcome is unobserved.",
            turnKey: null
        };
    }
    return {
        lifecycle: "completed",
        reason: "Recovered durable pending turn after reload or navigation; conversation is settled on a final assistant response.",
        turnKey: pendingTurnKey
    };
}

/**
Whether the tab is in the middle of a turn: generating, or settled on a user
prompt or a non-final assistant step (ChatGPT hides its stop control while a
turn waits on a tool). The conversation that is calling a gateway tool right
now always satisfies this; an idle tab showing a finished turn never does, so
it can never be a `/goal` request's originating tab.
*/
export function isChatgptTurnInProgress(state: ChatgptTurnState): boolean {
    if (state.generating || state.journal.generating) return true;
    return state.lastRole === "user" || (state.lastRole === "assistant" && !state.lastAssistantFinal);
}

/**
Why an enrollment challenge cannot be typed into the candidate tab yet, or
null when it can: the tab shows the candidate conversation, its last turn
ended on a final assistant response and stayed settled, and the human is not
steering it. Unlike continuation readiness this does not require a generation
observed by the journal, because the journal is installed mid-turn when the
`/goal` request binds the tab.
*/
export function chatgptEnrollmentWait(state: ChatgptTurnState, expectedConversationId: string, now = state.observedAt): string | null {
    if (state.host !== CHATGPT_HOST) return `The candidate tab is not on ${CHATGPT_HOST}.`;
    if (state.conversationId !== expectedConversationId) return "The candidate tab is not showing the requesting conversation.";
    if (!state.composerReady) return "The conversation composer is unavailable.";
    if (state.generating || state.journal.generating) return "ChatGPT is still responding to the /goal request.";
    if (state.lastRole !== "assistant" || !state.lastAssistantFinal) return "The /goal turn has not finished yet.";
    if (now - Math.max(state.journal.lastMutationAt, state.journal.generationEndedAt ?? 0) < CHATGPT_TURN_STABLE_MS) {
        return "The conversation is still settling.";
    }
    return chatgptHumanActivity(state, now);
}

/**
Whether the human is steering the tab right now: a draft in the composer or
composer input during the stability window. Automation never interrupts it.
*/
export function chatgptHumanActivity(state: ChatgptTurnState, now = state.observedAt): string | null {
    if (state.composerHasDraft) return "The composer holds an unsent draft.";
    const { humanInputAt } = state.journal;
    if (humanInputAt !== null && now - humanInputAt < CHATGPT_TURN_STABLE_MS) {
        return "The composer received input in the browser.";
    }
    return null;
}

/**
An enrolled tab as the OpenCLI Browser Bridge addresses it.
*/
export interface ChatgptBrowserTabTarget {
    readonly openCliSession: string;
    readonly contextId: string | null;
    /**
  The bound tab's page identity (CDP target id). Every command is pinned to
  it, so a closed tab fails instead of the bridge provisioning a replacement.
  */
    readonly pageId: string;
}

export interface ChatgptTabGoneResult {
    readonly kind: "tab_gone";
}

export const CHATGPT_TAB_GONE: ChatgptTabGoneResult = Object.freeze({ kind: "tab_gone" });

export function isChatgptTabGone(value: unknown): value is ChatgptTabGoneResult {
    return typeof value === "object" && value !== null && "kind" in value && value.kind === "tab_gone";
}

export const UNVERIFIED_BROWSER_PROFILE_REASON =
    "Legacy enrollment has no verified browser profile; explicitly re-enroll the saved conversation after reconciling outstanding delivery.";

type ChatgptTabUnavailableKind = "bridge_unavailable" | "tab_missing" | "observation_error" | "profile_unverified";

const CHATGPT_TAB_UNAVAILABLE_KINDS: ReadonlySet<string> = new Set<ChatgptTabUnavailableKind>([
    "bridge_unavailable",
    "tab_missing",
    "observation_error",
    "profile_unverified"
]);

export interface ChatgptTabUnavailableResult {
    readonly kind: ChatgptTabUnavailableKind;
    readonly reason: string;
}

export function isChatgptTabUnavailable(value: unknown): value is ChatgptTabUnavailableResult {
    if (typeof value !== "object" || value === null || !("kind" in value)) return false;
    const kind = (value as { readonly kind?: unknown }).kind;
    return typeof kind === "string" && CHATGPT_TAB_UNAVAILABLE_KINDS.has(kind);
}

export interface ChatgptBrowserTabDriver {
    observe(target: ChatgptBrowserTabTarget): Promise<ChatgptTurnState | ChatgptTabGoneResult | ChatgptTabUnavailableResult>;
    /**
  Type and submit `text`. `true` means the send control was activated (an
  acknowledgment, not observed delivery); `false` means nothing was submitted.
  */
    send(
        target: ChatgptBrowserTabTarget,
        text: string,
        expectedConversationId: string,
        isSubmissionCurrent?: () => boolean
    ): Promise<boolean | ChatgptTabGoneResult | ChatgptTabUnavailableResult>;

    /**
  Bind a unique ordinary page by its explicit native conversation identity.
  An already verified profile is mandatory when known. An unavailable or
  ambiguous target returns null; never uses a focused-tab fallback.
  */
    rebindConversation?(
        openCliSession: string,
        expectedBrowserConversationId: string,
        expectedContextId?: string | null
    ): Promise<{ readonly url: string; readonly pageId: string; readonly contextId?: string; readonly state: ChatgptTurnState } | null>;
    /**
    Non-mutating capability discovery; never selects a browser tab.
    */
    enrollmentProofTarget?(): Promise<BrowserEnrollmentProofTarget | null>;
    /**
    Bind exactly the ordinary page proved by the private widget receipt.
    */
    bindEnrollmentProof?(
        openCliSession: string,
        proofDigest: string,
        proofTarget: BrowserEnrollmentProofTarget
    ): Promise<(ChatgptBrowserTabTarget & { readonly browserConversationId: string }) | null>;
    unbind(target: ChatgptBrowserTabTarget): Promise<void>;
}

const sessionTabsSchema = z.array(z.object({ page: z.string().min(1).max(128) }));

const PAGE_NOT_FOUND_PREFIX = "Page not found:";

function isStalePageIdentityError(error: unknown): boolean {
    const pending = [error];
    const seen = new Set<unknown>();
    while (pending.length > 0) {
        const current = pending.pop();
        if (!current || typeof current !== "object" || seen.has(current)) continue;
        seen.add(current);
        const candidate = current as { readonly message?: unknown; readonly code?: unknown; readonly cause?: unknown; readonly errors?: unknown };
        if (
            candidate.code === "tab_gone" ||
            (typeof candidate.message === "string" &&
                (candidate.message.includes("stale page identity") || candidate.message.startsWith(PAGE_NOT_FOUND_PREFIX)))
        ) {
            return true;
        }
        if (candidate.cause) pending.push(candidate.cause);
        if (Array.isArray(candidate.errors)) pending.push(...candidate.errors);
    }
    return false;
}

async function sessionTabs(page: { tabs(): Promise<unknown> }) {
    return sessionTabsSchema.parse(await page.tabs());
}

/**
Pin every evaluated composer operation to the expected native conversation in
the same execution that can mutate the page. A separate readiness read does
not fence navigation between bridge calls. Ordinary interactive tabs must
not use the adapter's native click/type path, which requires visibility.
*/
const EXTENSION_ID = /^[a-p]{32}$/u;
const boundPageIdSchema = z.string().min(1).max(128);
const boundConversationDataSchema = z.object({
    url: z.url(),
    conversationId: z.uuid(),
    extensionId: z.string().regex(EXTENSION_ID)
});
const PROOF_DIGEST = /^[a-f0-9]{64}$/u;

export function conversationScopedBrowserEvaluation(code: string, expectedConversationId: string): string {
    return String.raw`(() => {
        const match = location.pathname.match(/^\/(?:g\/g-p-[^/]+\/)?c\/([A-Za-z0-9_-]{8,})$/);
        if (location.origin !== "https://chatgpt.com" || match?.[1] !== ${JSON.stringify(expectedConversationId)}) {
            throw new Error("The browser page no longer shows the authorized ChatGPT conversation.");
        }
        return (${code});
    })()`;
}

export function oneShotPage<T extends object>(page: T, expectedConversationId: string, isSubmissionCurrent?: () => boolean): T {
    return new Proxy(page, {
        get(target, property, receiver): unknown {
            let value: unknown;
            if (property === "evaluate") {
                const evaluateOnce = Reflect.get(target, "evaluateOnce", target);
                if (typeof evaluateOnce === "function") {
                    value = (code: string) => {
                        if (isSubmissionCurrent && !isSubmissionCurrent()) throw new Error("Browser submission authorization changed.");
                        return evaluateOnce.call(target, conversationScopedBrowserEvaluation(code, expectedConversationId));
                    };
                }
            } else if (property !== "nativeClick" && property !== "nativeType") {
                value = Reflect.get(target, property, receiver);
            }
            return value;
        }
    });
}

/**
The OpenCLI Browser Bridge driver (the operator's own Chrome, through the
Browser Bridge extension and its loopback daemon).
*/
async function loadOpenCliChatgpt() {
    const [{ Page }, chatgpt, daemon] = await Promise.all([
        import("@jackwener/opencli/browser/page"),
        import("@jackwener/opencli/chatgpt"),
        import("@jackwener/opencli/browser/daemon-client")
    ]);
    if (chatgpt.CHATGPT_STABLE_SECONDS * 1000 !== CHATGPT_TURN_STABLE_MS) {
        throw new Error("The installed OpenCLI ChatGPT stability window does not match AutoDev's.");
    }
    return { Page, chatgpt, daemon };
}

type OpenCliDaemon = Awaited<ReturnType<typeof loadOpenCliChatgpt>>["daemon"];
type OpenCliDaemonHealth = Awaited<ReturnType<OpenCliDaemon["getDaemonHealth"]>>;

/**
The daemon's health, or `null` when the bridge cannot be reached at all.
*/
async function readOpenCliDaemonHealth(daemon: OpenCliDaemon): Promise<OpenCliDaemonHealth | null> {
    try {
        return await daemon.getDaemonHealth();
    } catch {
        return null;
    }
}

/**
Machine-level readiness for automatic `/goal` enrollment and continuation:
the patched OpenCLI ChatGPT module agrees with AutoDev's stability window, and
the Browser Bridge extension in the operator's Chrome is connected, unique and
new enough to journal commands (so a retried command is never replayed).
Checks health and the non-mutating explicit-binding capability; never binds,
observes or types into a tab.
*/
const explicitBindingCapabilitySchema = z.object({
    version: z.literal(2),
    exactPage: z.literal(true),
    background: z.literal(true),
    privateEnrollmentProof: z.literal(true),
    extensionId: z.string().regex(EXTENSION_ID)
});

async function readExplicitBindingCapability(daemon: OpenCliDaemon, contextId: string) {
    return explicitBindingCapabilitySchema.parse(
        await daemon.sendCommand("bind-conversation", {
            op: "list",
            surface: "browser",
            session: "autodev-goal-readiness",
            contextId
        })
    );
}

export async function checkChatgptBrowserBridgeReadiness(): Promise<OpencliBrowserBridgeReadiness> {
    let daemon: Awaited<ReturnType<typeof loadOpenCliChatgpt>>["daemon"];
    try {
        ({ daemon } = await loadOpenCliChatgpt());
    } catch (error) {
        return {
            state: "incompatible",
            detail: error instanceof Error ? error.message : "The OpenCLI ChatGPT module could not be loaded.",
            cause: "bridge_module"
        };
    }
    const readiness = await checkOpencliBrowserBridgeReadiness(daemon);
    if (readiness.state !== "ready") return readiness;
    try {
        await readExplicitBindingCapability(daemon, readiness.contextId);
    } catch {
        // The connected extension answered, but not with the capability
        // AutoDev's explicit conversation binding needs. Name the extension the
        // operator actually has loaded: the stock bridge cannot serve this path.
        const connected = readiness.extensionVersion ? `Browser Bridge ${readiness.extensionVersion}` : "The connected Browser Bridge";
        return {
            state: "incompatible",
            detail: `${connected} does not implement explicit conversation binding and private enrollment proof; install the qualified extension.`,
            cause: "extension_unqualified",
            ...(readiness.extensionVersion && { extensionVersion: readiness.extensionVersion })
        };
    }
    return readiness;
}

export function createOpenCliChatgptTabDriver(): ChatgptBrowserTabDriver {
    let modules: ReturnType<typeof loadOpenCliChatgpt> | null = null;
    const loaded = () => {
        modules ??= loadOpenCliChatgpt();
        return modules;
    };
    const loadedDaemon = async (): Promise<OpenCliDaemon | null> => {
        try {
            const { daemon } = await loaded();
            return daemon;
        } catch {
            return null;
        }
    };
    const classifyMissingHandle = async (
        daemon: Awaited<ReturnType<typeof loadOpenCliChatgpt>>["daemon"],
        fallbackReason: string
    ): Promise<ChatgptTabUnavailableResult> => {
        try {
            const health = await daemon.getDaemonHealth();
            if (health.state !== "ready") {
                return {
                    kind: "bridge_unavailable",
                    reason: `Browser Bridge is ${health.state}; waiting for reconnection.`
                };
            }
        } catch {
            return {
                kind: "bridge_unavailable",
                reason: "Browser Bridge health could not be verified; waiting for reconnection."
            };
        }
        return { kind: "tab_missing", reason: fallbackReason };
    };
    const pageFor = async ({ openCliSession, contextId, pageId }: ChatgptBrowserTabTarget) => {
        if (!contextId) {
            return {
                kind: "profile_unverified",
                reason: UNVERIFIED_BROWSER_PROFILE_REASON
            } satisfies ChatgptTabUnavailableResult;
        }
        const { Page, chatgpt, daemon } = await loaded();
        const page = new Page(openCliSession, undefined, contextId);
        page.setActivePage(pageId);
        const tabs = await sessionTabs(page);
        if (tabs.every((tab) => tab.page !== pageId)) {
            return classifyMissingHandle(
                daemon,
                tabs.length === 0
                    ? "Browser Bridge returned no bound tabs for this session; verifying whether the tab is still open."
                    : "The enrolled tab handle is missing from Browser Bridge enumeration."
            );
        }
        return { page, chatgpt };
    };

    const unbind = async ({ openCliSession, contextId }: ChatgptBrowserTabTarget) => {
        if (!contextId) throw new Error("Cannot release a legacy browser lease without its verified profile.");
        const { daemon } = await loaded();
        await daemon.sendCommand("close-window", {
            session: openCliSession,
            surface: "browser",
            contextId
        });
    };
    const unbindQuietly = async (target: ChatgptBrowserTabTarget): Promise<void> => {
        try {
            await unbind(target);
        } catch {
            // The tab is already gone or the bridge is unreachable; there is nothing left to unbind.
        }
    };
    const bindConversation = async (
        openCliSession: string,
        request: { readonly url: string; readonly expectedId: string } | { readonly proofDigest: string; readonly extensionId: string },
        contextId: string
    ) => {
        const { daemon } = await loaded();
        const capability = await readExplicitBindingCapability(daemon, contextId);
        if ("extensionId" in request && capability.extensionId !== request.extensionId) return null;
        const parameters = {
            session: openCliSession,
            surface: "browser" as const,
            contextId,
            ...("url" in request ? { url: request.url } : { proofDigest: request.proofDigest })
        };
        const bound = await daemon.sendCommandFull("bind-conversation", parameters);
        const pageId = boundPageIdSchema.parse(bound.page);
        const target = { openCliSession, contextId, pageId };
        try {
            const parsed = boundConversationDataSchema.parse(bound.data);
            const expectedId = "expectedId" in request ? request.expectedId : parsed.conversationId;
            if (parsed.extensionId !== capability.extensionId || parsed.conversationId !== expectedId) {
                await unbindQuietly(target);
                return null;
            }
            const result = await pageFor(target);
            if (isChatgptTabGone(result) || isChatgptTabUnavailable(result)) {
                await unbindQuietly(target);
                return null;
            }
            const state = chatgptTurnStateSchema.parse(await result.chatgpt.getChatGPTTurnState(result.page));
            if (state.host !== CHATGPT_HOST || state.conversationId !== expectedId) {
                await unbindQuietly(target);
                return null;
            }
            return { url: parsed.url, pageId, contextId, state };
        } catch {
            await unbindQuietly(target);
            return null;
        }
    };
    return {
        async observe(target) {
            try {
                const result = await pageFor(target);
                if (isChatgptTabGone(result) || isChatgptTabUnavailable(result)) return result;
                const { page, chatgpt } = result;
                return chatgptTurnStateSchema.parse(await chatgpt.getChatGPTTurnState(page));
            } catch (error) {
                const daemon = await loadedDaemon();
                if (daemon && isStalePageIdentityError(error)) {
                    return classifyMissingHandle(daemon, "The enrolled tab handle became stale; verifying whether the tab can be recovered.");
                }
                if (daemon) {
                    const health = await readOpenCliDaemonHealth(daemon);
                    if (!health || health.state !== "ready") {
                        return {
                            kind: "bridge_unavailable",
                            reason: `Browser Bridge is ${health?.state ?? "unreachable"}; waiting for reconnection.`
                        };
                    }
                }
                throw error;
            }
        },
        async send(target, text, expectedConversationId, isSubmissionCurrent) {
            try {
                const result = await pageFor(target);
                if (isChatgptTabGone(result) || isChatgptTabUnavailable(result)) return result;
                const { page, chatgpt } = result;
                const state = chatgptTurnStateSchema.parse(await chatgpt.getChatGPTTurnState(page));
                if (
                    state.host !== CHATGPT_HOST ||
                    state.conversationId !== expectedConversationId ||
                    !state.composerReady ||
                    state.generating ||
                    state.journal.generating ||
                    chatgptHumanActivity(state)
                )
                    return false;
                if (isSubmissionCurrent && !isSubmissionCurrent()) return false;
                const oncePage = oneShotPage(page, expectedConversationId, isSubmissionCurrent);
                if (!(await chatgpt.setChatGPTAutomatedInput(oncePage, true))) return false;
                try {
                    if (isSubmissionCurrent && !isSubmissionCurrent()) return false;
                    return await chatgpt.sendChatGPTMessage(oncePage, text);
                } finally {
                    try {
                        await chatgpt.setChatGPTAutomatedInput(oneShotPage(page, expectedConversationId), false);
                    } catch {
                        // A closed tab has no journal left to mark.
                    }
                }
            } catch (error) {
                if (isStalePageIdentityError(error)) {
                    const daemon = await loadedDaemon();
                    return daemon
                        ? classifyMissingHandle(daemon, "The enrolled tab handle became stale during submission.")
                        : {
                              kind: "observation_error",
                              reason: "Browser Bridge health could not be observed during submission; delivery remains uncertain."
                          };
                }
                throw error;
            }
        },
        async enrollmentProofTarget() {
            try {
                const { daemon } = await loaded();
                const readiness = await checkOpencliBrowserBridgeReadiness(daemon);
                if (readiness.state !== "ready") return null;
                const capability = await readExplicitBindingCapability(daemon, readiness.contextId);
                return { contextId: readiness.contextId, extensionId: capability.extensionId };
            } catch {
                return null;
            }
        },
        async bindEnrollmentProof(openCliSession, proofDigest, proofTarget) {
            if (!PROOF_DIGEST.test(proofDigest)) return null;
            const { daemon } = await loaded();
            const readiness = await checkOpencliBrowserBridgeReadiness(daemon, proofTarget.contextId);
            if (readiness.state !== "ready" || readiness.contextId !== proofTarget.contextId) return null;
            const bound = await bindConversation(openCliSession, { proofDigest, extensionId: proofTarget.extensionId }, readiness.contextId);
            if (!bound?.state.conversationId) return null;
            return { openCliSession, contextId: bound.contextId, pageId: bound.pageId, browserConversationId: bound.state.conversationId };
        },
        async rebindConversation(openCliSession, expectedBrowserConversationId, expectedContextId) {
            const { daemon } = await loaded();
            const readiness = await checkOpencliBrowserBridgeReadiness(daemon, expectedContextId ?? undefined);
            if (readiness.state !== "ready") return null;
            return bindConversation(
                openCliSession,
                {
                    url: `https://chatgpt.com/c/${encodeURIComponent(expectedBrowserConversationId)}`,
                    expectedId: expectedBrowserConversationId
                },
                readiness.contextId
            );
        },
        unbind
    };
}

const BROWSER_TURN_HISTORY_FILE = "browser-turn-history.json";
const MAX_BROWSER_TURN_RECORDS = 512;
const MAX_BROWSER_TURN_FILE_BYTES = 512 * 1024;

const browserObservedTurnRecordSchema = z.strictObject({
    turnKey: z.string().min(1).max(400),
    conversationKey: z.string().refine(isChatgptConversationDigest, "Expected 24-hex conversation digest."),
    browserConversationId: z.string().uuid(),
    journalInstanceId: z.string().uuid(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
    interTurnMs: z.number().int().nonnegative().nullable(),
    outcome: z.enum(["completed", "cancelled"]),
    goalId: z.string().uuid().nullable(),
    continuationDispatchId: z.string().uuid().nullable(),
    observedAt: z.iso.datetime()
});
type BrowserObservedTurnRecord = z.infer<typeof browserObservedTurnRecordSchema>;

const browserTurnHistoryFileSchema = z.strictObject({
    version: z.literal(1),
    turns: z.array(browserObservedTurnRecordSchema).max(MAX_BROWSER_TURN_RECORDS)
});

export interface BrowserTurnHistoryStore {
    list(conversationKey?: string): readonly BrowserObservedTurnRecord[];
    record(input: {
        readonly turnKey: string;
        readonly conversationKey: string;
        readonly browserConversationId: string;
        readonly journalInstanceId: string;
        readonly startedAt: string;
        readonly endedAt: string;
        readonly outcome: "completed" | "cancelled";
        readonly goalId: string | null;
        readonly continuationDispatchId: string | null;
        readonly observedAt: string;
    }): BrowserObservedTurnRecord | null;
}

/**
Content-free durable journal of terminal native ChatGPT turns observed through
the existing OpenCLI turn detector on explicitly enrolled tabs. Never stores
message text, prompts, or credentials; deduplicates by `turnKey`.
*/
export function createBrowserTurnHistoryStore(directory: string): BrowserTurnHistoryStore {
    const root = path.resolve(directory);
    const file = path.join(root, BROWSER_TURN_HISTORY_FILE);

    function readLocked(): BrowserObservedTurnRecord[] {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat || stat.size > MAX_BROWSER_TURN_FILE_BYTES) return [];
        const raw = privateRead(file, MAX_BROWSER_TURN_FILE_BYTES);
        if (!raw) return [];
        const parsed = browserTurnHistoryFileSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data.turns : [];
    }

    function writeLocked(turns: readonly BrowserObservedTurnRecord[]): void {
        const kept = turns.slice(Math.max(0, turns.length - MAX_BROWSER_TURN_RECORDS));
        const encoded = JSON.stringify(browserTurnHistoryFileSchema.parse({ version: 1, turns: kept }));
        if (Buffer.byteLength(encoded, "utf8") > MAX_BROWSER_TURN_FILE_BYTES) return;
        privateWrite(file, encoded);
    }

    return {
        list(conversationKey) {
            return withGoalStoreWriteLock(root, () => {
                const turns = readLocked();
                return conversationKey ? turns.filter((entry) => entry.conversationKey === conversationKey) : turns;
            });
        },
        record(input) {
            const startedMs = Date.parse(input.startedAt);
            const endedMs = Date.parse(input.endedAt);
            if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs)) return null;
            return withGoalStoreWriteLock(root, () => {
                const turns = readLocked();
                const existingIndex = turns.findIndex((entry) => entry.conversationKey === input.conversationKey && entry.turnKey === input.turnKey);
                if (existingIndex !== -1) {
                    const existing = turns[existingIndex]!;
                    // Allow attaching continuationDispatchId or goalId once observed without duplicating the turn.
                    const isNeedsUpdate =
                        (existing.continuationDispatchId === null && input.continuationDispatchId !== null) ||
                        (existing.goalId === null && input.goalId !== null);
                    if (!isNeedsUpdate) return existing;
                    const updated: BrowserObservedTurnRecord = {
                        ...existing,
                        goalId: existing.goalId ?? input.goalId,
                        continuationDispatchId: existing.continuationDispatchId ?? input.continuationDispatchId
                    };
                    writeLocked(turns.map((entry, index) => (index === existingIndex ? updated : entry)));
                    return updated;
                }
                const previousSameInstance = turns.findLast(
                    (entry) => entry.conversationKey === input.conversationKey && entry.journalInstanceId === input.journalInstanceId
                );
                const previousEndedMs = previousSameInstance ? Date.parse(previousSameInstance.endedAt) : NaN;
                const interTurnMs = Number.isFinite(previousEndedMs) && startedMs >= previousEndedMs ? Math.round(startedMs - previousEndedMs) : null;
                const record = browserObservedTurnRecordSchema.parse({
                    turnKey: input.turnKey,
                    conversationKey: input.conversationKey,
                    browserConversationId: input.browserConversationId.toLowerCase(),
                    journalInstanceId: input.journalInstanceId,
                    startedAt: new Date(startedMs).toISOString(),
                    endedAt: new Date(Math.max(startedMs, endedMs)).toISOString(),
                    durationMs: Math.max(0, Math.round(endedMs - startedMs)),
                    interTurnMs,
                    outcome: input.outcome,
                    goalId: input.goalId,
                    continuationDispatchId: input.continuationDispatchId,
                    observedAt: input.observedAt
                });
                writeLocked([...turns, record]);
                return record;
            });
        }
    };
}
