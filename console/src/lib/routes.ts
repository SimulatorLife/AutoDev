import type { UsageCustomRange } from "@simulatorlife/autodev-core";
import { CANONICAL_NAVIGATION, type CanonicalNavSection } from "./navigation.ts";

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
Canonical Console routes for named detail resources.

Every link that leads to one named resource is built here, so a provider, a
model, an agent role, an MCP server, a tool, a skill, a workspace or a hook
event has one address in the whole Console. A view that spells the path out
is a second answer to "where does this live", and the two answers drift.
*/
export const AGENTS_PATH = "/agents";

export function agentDetailHref(agent: string): string {
    return `${AGENTS_PATH}/${encodeURIComponent(agent)}`;
}

const AGENT_SEGMENT_PATTERN = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
const AGENTS_RETURN_PATH_PATTERN = new RegExp(`^${AGENTS_PATH}(?:/${AGENT_SEGMENT_PATTERN})?$`, "u");

/**
Only Agents pages may be a toggle's return destination.
*/
export function isAgentsReturnPath(value: string | null): value is string {
    return value !== null && AGENTS_RETURN_PATH_PATTERN.test(value);
}

/**
The gateway tool identity and detail URL for one MCP server/tool pair.
*/
export function qualifiedMcpToolName(server: string, tool: string): string {
    return `mcp__${server}__${tool}`;
}

export function mcpToolPath(server: string, tool: string): string {
    return `/tools/${encodeURIComponent(qualifiedMcpToolName(server, tool))}`;
}

/**
Canonical detail route for one MCP server.
*/
export function mcpDetailHref(name: string): string {
    return `/mcps/${encodeURIComponent(name)}`;
}

/**
Canonical detail route for one skill.
*/
export function skillDetailHref(name: string): string {
    return `/skills/${encodeURIComponent(name)}`;
}

/**
Canonical Console URL for the permission policy.
*/
export const PERMISSIONS_PATH = "/permissions";

/**
Canonical Console routes for the Hooks resource.
*/
export const HOOKS_PATH = "/hooks";

/**
One hook event's own page.

The event is the item's name, and the path is the item's address: the same
event named in the declaration is the event whose page this is.
*/
export function hookEventPath(event: string): string {
    return `${HOOKS_PATH}/${encodeURIComponent(event)}`;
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

/**
Canonical URLs for the Providers resource.
*/
export const PROVIDERS_PATH = "/providers";
export const PROVIDERS_TABS = ["providers", "models"] as const;
export type ProvidersTab = (typeof PROVIDERS_TABS)[number];

const PROVIDER_SEGMENT_PATTERN = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
const PROVIDERS_RETURN_PATH_PATTERN = new RegExp(
    "^/providers(?:[?]tab=(?:providers|models)|/" + PROVIDER_SEGMENT_PATTERN + "(?:/models/" + PROVIDER_SEGMENT_PATTERN + ")?)?$",
    "u"
);

export function providersPath(tab: ProvidersTab = "providers"): string {
    return tab === "providers" ? PROVIDERS_PATH : PROVIDERS_PATH + "?tab=" + tab;
}

export function providerPath(provider: string): string {
    return PROVIDERS_PATH + "/" + encodeURIComponent(provider);
}

export function modelPath(provider: string, model: string): string {
    return providerPath(provider) + "/models/" + encodeURIComponent(model);
}

/**
Only Providers pages may be a toggle's return destination.
*/
export function isProvidersReturnPath(value: string | null): value is string {
    return value !== null && PROVIDERS_RETURN_PATH_PATTERN.test(value);
}

/**
Canonical Console URLs for Workspaces identities (owner/repository).
*/
export const WORKSPACES_PATH = "/workspaces";

const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;

export function isWorkspaceId(value: string): value is string {
    return WORKSPACE_ID_PATTERN.test(value);
}

function segmentsForWorkspaceId(workspaceId: string): readonly [string, string] {
    if (!isWorkspaceId(workspaceId)) {
        throw new TypeError("Workspace id must be a canonical owner/repository key.");
    }
    const [owner, repository] = workspaceId.split("/", 2);
    if (owner === undefined || repository === undefined) {
        throw new TypeError("Workspace id must be a canonical owner/repository key.");
    }
    return [owner, repository];
}

/**
Use two path segments; encoded slashes are not a reliable Next route key.
*/
export function workspacePath(workspaceId: string): string {
    const [owner, repository] = segmentsForWorkspaceId(workspaceId);
    return WORKSPACES_PATH + "/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository);
}

/**
Same-origin Console mutation URL for the corresponding Runtime approval route.
*/
export function workspacePlaytestApprovalPath(workspaceId: string, shouldRevoke = false): string {
    const [owner, repository] = segmentsForWorkspaceId(workspaceId);
    const base = "/api/workspaces/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository) + "/playtesting-approval";
    return shouldRevoke ? base + "/revoke" : base;
}

/**
Same-origin Console mutation URL for one workspace's canonical configuration.
*/
export function workspaceConfigPath(workspaceId: string): string {
    const [owner, repository] = segmentsForWorkspaceId(workspaceId);
    return "/api/workspaces/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository);
}

export function workspaceVisualPlaytestTargetsPath(workspaceId: string): string {
    const [owner, repository] = segmentsForWorkspaceId(workspaceId);
    return "/api/workspaces/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository) + "/playtesting-visual-targets";
}

export function workspaceVisualPlaytestTargetRevocationPath(workspaceId: string, targetId: string): string {
    return workspaceVisualPlaytestTargetsPath(workspaceId) + "/" + encodeURIComponent(targetId) + "/revoke";
}

/**
Only the canonical workspace detail page (or list) may be a return target.
*/
export function isWorkspacesReturnPath(value: string | null): value is string {
    if (value === null) return false;
    if (value === WORKSPACES_PATH) return true;
    const prefix = WORKSPACES_PATH + "/";
    if (!value.startsWith(prefix)) return false;
    const segments = value.slice(prefix.length).split("/");
    if (segments.length !== 2) return false;
    try {
        const workspaceId = decodeURIComponent(segments[0]!) + "/" + decodeURIComponent(segments[1]!);
        return isWorkspaceId(workspaceId) && workspacePath(workspaceId) === value;
    } catch {
        return false;
    }
}
