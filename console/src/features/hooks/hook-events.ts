import {
    compareStrings,
    type ControlApiHooksAppliedResponse,
    type HookAction,
    type HookDefinition,
    type HookEvent,
    isHookEvent
} from "@simulatorlife/autodev-core";

/**
What makes the runtime fire each lifecycle event, in the order a session
reaches them.
*/
export const HOOK_EVENT_TRIGGERS: Readonly<Record<HookEvent, string>> = {
    sessionStart: "When a session starts or resumes",
    beforeSubmitPrompt: "When a prompt is submitted, before the model sees it",
    preToolUse: "Before a tool runs",
    permissionRequest: "When a tool call needs approval",
    postToolUse: "After a tool runs",
    subagentStart: "When a subagent starts",
    subagentStop: "When a subagent finishes",
    preCompact: "Before the conversation is compacted",
    postCompact: "After the conversation is compacted",
    stop: "When a turn finishes",
    stopCancelled: "When a turn is cancelled",
    sessionEnd: "When a session ends"
};

const LIFECYCLE_ORDER: readonly HookEvent[] = Object.keys(HOOK_EVENT_TRIGGERS).filter((event) => isHookEvent(event));

/**
How one event's applied handlers compare with its declaration. `unknown` means
one of the two sides was not read, so there is nothing to compare.
*/
export type HookEventComparison = "same" | "different" | "missing" | "undeclared" | "unknown";

export interface HookEventEntry {
    readonly event: HookEvent;
    readonly declared: HookDefinition | null;
    readonly applied: readonly HookAction[] | null;
    readonly comparison: HookEventComparison;
}

function actionKey(action: HookAction): string {
    return JSON.stringify([action.type, action.matcher ?? null, action.command, action.statusMessage ?? null]);
}

/**
Whether two lists hold the same handlers. The projection groups handlers by
matcher, so a different order is not a difference.
*/
export function hasSameActions(left: readonly HookAction[], right: readonly HookAction[]): boolean {
    const keys = (actions: readonly HookAction[]): string => JSON.stringify(actions.map((action) => actionKey(action)).toSorted(compareStrings));
    return keys(left) === keys(right);
}

function compareEvent(declared: HookDefinition | null, applied: readonly HookAction[] | null, isComparable: boolean): HookEventComparison {
    if (!isComparable) return "unknown";
    if (declared === null) return "undeclared";
    if (applied === null) return declared.actions.length === 0 ? "same" : "missing";
    return hasSameActions(declared.actions, applied) ? "same" : "different";
}

/**
Every event that is declared or applied, once, in the order a session reaches
them. The two sides are compared only when both were read.
*/
export function hookEventEntries(
    hooks: readonly HookDefinition[],
    applied: ControlApiHooksAppliedResponse | null,
    isDeclarationRead: boolean
): readonly HookEventEntry[] {
    const isComparable = isDeclarationRead && applied?.available === true;
    return LIFECYCLE_ORDER.flatMap((event) => {
        const declared = hooks.find((hook) => hook.event === event) ?? null;
        const published = applied?.available === true ? (applied.events.find((entry) => entry.event === event)?.actions ?? null) : null;
        if (declared === null && published === null) return [];
        return { event, declared, applied: published, comparison: compareEvent(declared, published, isComparable) };
    });
}
