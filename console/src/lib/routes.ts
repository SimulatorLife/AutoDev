import { CANONICAL_NAVIGATION, type CanonicalNavSection, type UsageCustomRange } from "@simulatorlife/autodev-core";

const LEADING_SLASHES = /^\/+/u;
const SECTION_BY_SLUG: ReadonlyMap<string, CanonicalNavSection> = new Map(CANONICAL_NAVIGATION.map((section) => [section.toLowerCase(), section]));

export function canonicalNavPath(section: CanonicalNavSection): string {
    return `/${section.toLowerCase()}`;
}

export function canonicalSectionFromPath(pathname: string): CanonicalNavSection | null {
    const route = pathname.replace(LEADING_SLASHES, "");
    const separator = route.indexOf("/");
    const slug = separator === -1 ? route : route.slice(0, separator);
    return SECTION_BY_SLUG.get(slug) ?? null;
}

/**
Link a live session to its default historical diagnostics window.
*/
export function usageSessionEntryHref(sessionId: string): string {
    return `/usage?range=24H&sessionId=${encodeURIComponent(sessionId)}`;
}

/**
What a Usage detail page answers for.

A session scope answers for one session. A task scope answers for one
delegated task, and the task's evidence is read from the session the task ran
in -- so the scope keeps both identities: the task is what the page is about,
and the session is where its evidence lives.
*/
export interface UsageDetailScope {
    readonly kind: "session" | "task";
    /**
  The session the evidence is read from.
  */
    readonly sessionId: string;
    /**
  The task the page answers for, when the scope is a task.
  */
    readonly taskId?: string | undefined;
}

/**
The scope of a session, as a detail scope.
*/
export function sessionDetailScope(sessionId: string): UsageDetailScope {
    return { kind: "session", sessionId };
}

/**
The scope of a delegated task, as a detail scope.
*/
export function taskDetailScope(taskId: string, sessionId: string): UsageDetailScope {
    return { kind: "task", sessionId, taskId };
}

/**
Keep the scope and its historical window together in every diagnostics URL.

A task scope stays a task scope in every link it renders: an operator who
follows a thread or a page of spans inside a task's report is still looking
at that task.
*/
export function usageScopeHref(
    scope: UsageDetailScope,
    window: {
        readonly range: string;
        readonly customRange?: UsageCustomRange;
        readonly tab: string;
    },
    changes: Readonly<Record<string, string | number | undefined>>
): string {
    const parameters = new URLSearchParams({
        range: window.range,
        tab: window.tab
    });
    if (scope.kind === "task" && scope.taskId !== undefined) {
        parameters.set("taskId", scope.taskId);
    } else {
        parameters.set("sessionId", scope.sessionId);
    }
    if (window.range === "CUSTOM" && window.customRange) {
        parameters.set("startDate", window.customRange.startDate);
        parameters.set("endDate", window.customRange.endDate);
    }
    for (const [key, value] of Object.entries(changes)) {
        if (value === undefined || value === "") continue;
        parameters.set(key, String(value));
    }
    return `/usage?${parameters.toString()}`;
}

/**
Keep the session and its historical window together in every diagnostics URL.
*/
export function usageSessionHref(
    scope: {
        readonly sessionId: string;
        readonly range: string;
        readonly customRange?: UsageCustomRange;
        readonly tab: string;
    },
    changes: Readonly<Record<string, string | number | undefined>>
): string {
    return usageScopeHref(sessionDetailScope(scope.sessionId), scope, changes);
}
