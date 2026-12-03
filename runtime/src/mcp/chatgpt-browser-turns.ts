/**
Lifecycle observation and same-conversation submission for an explicitly
enrolled, operator-opened ChatGPT Chat tab.

The operator binds one tab of their own Chrome to an OpenCLI Browser Bridge
session (`opencli browser bind`); nothing here opens, navigates or selects
tabs, and the managed provider browser is never involved. Observation reuses
OpenCLI's single ChatGPT generation detector and its in-page turn journal
(`getChatGPTTurnState`), which report content-free metadata only: no message
text is read, stored or exported. Submission reuses OpenCLI's composer path
(`sendChatGPTMessage`). Neither decides whether to continue a goal: the gateway
goal coordinator alone owns eligibility, reservation and settlement.
*/
import type { CHATGPT_GOAL_BROWSER_LIFECYCLES } from "@simulatorlife/autodev-core";
import { z } from "zod";

/**
Seconds a settled page must stay unchanged before its turn counts as finished.
Mirrors OpenCLI's `CHATGPT_STABLE_SECONDS`; the driver checks they agree.
*/
export const CHATGPT_TURN_STABLE_MS = 6000;

const epochSchema = z.number().int().nonnegative();
const nullableEpochSchema = epochSchema.nullable();

/**
The page's report is untrusted input from a browser: validate its shape and
reject anything beyond the documented metadata.
*/
export const chatgptTurnStateSchema = z.strictObject({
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
    if (state.host !== "chatgpt.com") return unknown("The enrolled tab is not on chatgpt.com.");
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

export interface ChatgptBrowserTabDriver {
    observe(target: ChatgptBrowserTabTarget): Promise<ChatgptTurnState | ChatgptTabGoneResult>;
    /**
  Type and submit `text`. `true` means the send control was activated (an
  acknowledgment, not observed delivery); `false` means nothing was submitted.
  */
    send(target: ChatgptBrowserTabTarget, text: string): Promise<boolean | ChatgptTabGoneResult>;
    /**
  Bind the operator's focused Chrome tab to a new session and report its URL
  and page identity.
  */
    bindFocusedTab(openCliSession: string): Promise<{ readonly url: string; readonly pageId: string }>;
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

function oneShotPage<T extends object>(page: T): T {
    return new Proxy(page, {
        get(target, property, receiver) {
            if (property === "evaluate") {
                const evaluateOnce = Reflect.get(target, "evaluateOnce", target);
                return typeof evaluateOnce === "function" ? evaluateOnce.bind(target) : undefined;
            }
            return Reflect.get(target, property, receiver);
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

export function createOpenCliChatgptTabDriver(): ChatgptBrowserTabDriver {
    let modules: ReturnType<typeof loadOpenCliChatgpt> | null = null;
    const loaded = () => {
        modules ??= loadOpenCliChatgpt();
        return modules;
    };
    const pageFor = async ({ openCliSession, contextId, pageId }: ChatgptBrowserTabTarget) => {
        const { Page, chatgpt } = await loaded();
        const page = new Page(openCliSession, undefined, contextId ?? undefined);
        page.setActivePage(pageId);
        const tabs = await sessionTabs(page);
        if (tabs.every((tab) => tab.page !== pageId)) return CHATGPT_TAB_GONE;
        return { page, chatgpt };
    };
    return {
        async observe(target) {
            try {
                const result = await pageFor(target);
                if (isChatgptTabGone(result)) return result;
                const { page, chatgpt } = result;
                return chatgptTurnStateSchema.parse(await chatgpt.getChatGPTTurnState(page));
            } catch (error) {
                if (isStalePageIdentityError(error)) return CHATGPT_TAB_GONE;
                throw error;
            }
        },
        async send(target, text) {
            try {
                const result = await pageFor(target);
                if (isChatgptTabGone(result)) return result;
                const { page, chatgpt } = result;
                const oncePage = oneShotPage(page);
                if (!(await chatgpt.setChatGPTAutomatedInput(oncePage, true))) return false;
                try {
                    return await chatgpt.sendChatGPTMessage(oncePage, text);
                } finally {
                    try {
                        await chatgpt.setChatGPTAutomatedInput(oncePage, false);
                    } catch {
                        // A closed tab has no journal left to mark.
                    }
                }
            } catch (error) {
                if (isStalePageIdentityError(error)) return CHATGPT_TAB_GONE;
                throw error;
            }
        },
        async bindFocusedTab(openCliSession) {
            const { Page, daemon } = await loaded();
            const page = new Page(openCliSession, undefined, undefined);
            const bound = z.object({ url: z.string() }).parse(await daemon.bindTab(openCliSession));
            const tabs = await sessionTabs(page);
            const [tab, ...others] = tabs;
            if (!tab || others.length > 0) throw new Error("The browser bridge did not bind exactly one tab.");
            return { url: bound.url, pageId: tab.page };
        },
        async unbind({ openCliSession, contextId }) {
            const { daemon } = await loaded();
            await daemon.sendCommand("close-window", {
                session: openCliSession,
                surface: "browser",
                ...(contextId && { contextId })
            });
        }
    };
}
