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
  conversationId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u).nullable(),
  unitCount: z.number().int().nonnegative(),
  userUnitCount: z.number().int().nonnegative(),
  assistantUnitCount: z.number().int().nonnegative(),
  lastRole: z.enum(["user", "assistant", "other"]).nullable(),
  lastAssistantFinal: z.boolean(),
  lastUserPromptId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u).nullable(),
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
export function classifyChatgptTurn(
  state: ChatgptTurnState,
  expectedConversationId: string,
  now = state.observedAt
): ChatgptTabLifecycleObservation {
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
  readonly tabPage: string;
}

export interface ChatgptBrowserTabDriver {
  observe(target: ChatgptBrowserTabTarget): Promise<ChatgptTurnState>;
  /**
  Type and submit `text`. `true` means the send control was activated (an
  acknowledgment, not observed delivery); `false` means nothing was submitted.
  */
  send(target: ChatgptBrowserTabTarget, text: string): Promise<boolean>;
  /**
  Bind the operator's focused Chrome tab to a new session and report its URL
  and page identity.
  */
  bindFocusedTab(openCliSession: string): Promise<{ readonly url: string; readonly tabPage: string }>;
  /**
  Whether the bridge still holds the target's page in its session. `false` is
  the bridge's own report that the tab was closed or its binding released.
  */
  isTabOpen(target: ChatgptBrowserTabTarget): Promise<boolean>;
  unbind(target: ChatgptBrowserTabTarget): Promise<void>;
}

const sessionTabsSchema = z.array(z.object({ page: z.string().min(1).max(128) }));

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
  const pageFor = async ({ openCliSession, contextId, tabPage }: ChatgptBrowserTabTarget) => {
    const { Page, chatgpt } = await loaded();
    const page = new Page(openCliSession, undefined, contextId ?? undefined);
    page.setActivePage(tabPage);
    return { page, chatgpt };
  };
  const sessionTabs = async (openCliSession: string, contextId: string | null) => {
    const { daemon } = await loaded();
    return sessionTabsSchema.parse(await daemon.sendCommand("tabs", {
      op: "list",
      session: openCliSession,
      surface: "browser",
      ...(contextId && { contextId })
    }));
  };
  return {
    async observe(target) {
      const { page, chatgpt } = await pageFor(target);
      return chatgptTurnStateSchema.parse(await chatgpt.getChatGPTTurnState(page));
    },
    async send(target, text) {
      const { page, chatgpt } = await pageFor(target);
      if (!(await chatgpt.setChatGPTAutomatedInput(page, true))) return false;
      try {
        return await chatgpt.sendChatGPTMessage(page, text);
      } finally {
        try {
          await chatgpt.setChatGPTAutomatedInput(page, false);
        } catch {
          // A closed tab has no journal left to mark.
        }
      }
    },
    async bindFocusedTab(openCliSession) {
      const { daemon } = await loaded();
      const bound = z.object({ url: z.string() }).parse(await daemon.bindTab(openCliSession));
      const [tab, ...others] = await sessionTabs(openCliSession, null);
      if (!tab || others.length > 0) throw new Error("The browser bridge did not bind exactly one tab.");
      return { url: bound.url, tabPage: tab.page };
    },
    async isTabOpen({ openCliSession, contextId, tabPage }) {
      const tabs = await sessionTabs(openCliSession, contextId);
      return tabs.some((tab) => tab.page === tabPage);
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
