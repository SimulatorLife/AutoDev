import {
    type ControlApiAgentsResponse,
    type ControlApiModelsResponse,
    type ControlApiProvidersResponse,
    type ControlApiWorkspacesResponse,
    exactGoalId,
    exactSessionId,
    exactTaskId,
    parseChatgptConversationReference
} from "@simulatorlife/autodev-core";

import { modelPath, providerPath } from "../../lib/provider-paths.ts";
import { workspacePath } from "../../lib/workspace-paths.ts";

export interface SearchableDestination {
    readonly title: string;
    readonly detail: string;
    readonly type?: string;
}

export interface SearchDestination extends SearchableDestination {
    readonly id: string;
    readonly type: "Provider" | "Model" | "Agent role" | "Workspace";
    readonly path: string;
}

export type SearchSource = "providers" | "models" | "agentRoles" | "workspaces" | "configuration" | "endpoint";

const SEARCH_SOURCE_LABELS: Readonly<Record<SearchSource, string>> = {
    providers: "Providers",
    models: "Models",
    agentRoles: "Agent roles",
    workspaces: "Workspaces",
    configuration: "search configuration",
    endpoint: "search service"
};

const SEARCH_WORD_SEPARATOR = /\s+/u;

export function isSearchSource(value: unknown): value is SearchSource {
    return typeof value === "string" && Object.hasOwn(SEARCH_SOURCE_LABELS, value);
}

export function searchFailureMessage(unavailableSources: readonly SearchSource[]): string {
    const sources = unavailableSources.map((source) => SEARCH_SOURCE_LABELS[source]).join(", ");
    const isTotalFailure =
        unavailableSources.includes("configuration") ||
        unavailableSources.includes("endpoint") ||
        ["providers", "models", "agentRoles", "workspaces"].every((source) => unavailableSources.includes(source as SearchSource));
    const prefix = isTotalFailure ? "Search records are unavailable" : "Some search records are unavailable";
    return `${prefix}: ${sources || "search service"}. Section results remain available. Reopen Search to retry.`;
}

export function searchDestinations(data: {
    readonly providers?: ControlApiProvidersResponse | undefined;
    readonly models?: ControlApiModelsResponse | undefined;
    readonly agents?: ControlApiAgentsResponse | undefined;
    readonly workspaces?: ControlApiWorkspacesResponse | undefined;
}): readonly SearchDestination[] {
    return [
        ...(data.providers?.providers.map((provider) => ({
            id: `provider:${provider.id}`,
            title: provider.id,
            detail: "Provider",
            type: "Provider" as const,
            path: providerPath(provider.id)
        })) ?? []),
        ...(data.models?.models.map((model) => ({
            id: `model:${model.provider}:${model.id}`,
            title: model.displayName ?? model.id,
            detail: `${model.provider} · ${model.id}`,
            type: "Model" as const,
            path: modelPath(model.provider, model.id)
        })) ?? []),
        ...(data.agents?.agents.map((agent) => ({
            id: `role:${agent.role}`,
            title: agent.role,
            detail: "Agent role",
            type: "Agent role" as const,
            path: `/agents/${encodeURIComponent(agent.id)}`
        })) ?? []),
        ...(data.workspaces?.catalogStatus === "valid"
            ? data.workspaces.workspaces.map((workspace) => ({
                  id: `workspace:${workspace.id}`,
                  title: workspace.id,
                  detail: "Workspace",
                  type: "Workspace" as const,
                  path: workspacePath(workspace.id)
              }))
            : [])
    ];
}

export function isSearchDestinationMatch(result: SearchableDestination, query: string): boolean {
    const words = query.toLowerCase().trim().split(SEARCH_WORD_SEPARATOR).filter(Boolean);
    const text = `${result.title} ${result.detail} ${result.type}`.toLowerCase();
    return words.every((word) => text.includes(word));
}

export function executionLookupResults(query: string): readonly SearchableLookup[] {
    const trimmed = query.trim();
    const taskId = exactTaskId(trimmed);
    if (taskId)
        return [
            {
                id: `task-lookup:${taskId}`,
                title: "Look up delegated task",
                detail: taskId,
                path: `/usage?${new URLSearchParams({ taskId })}`
            }
        ];
    const results: SearchableLookup[] = [];
    const goalId = exactGoalId(trimmed);
    if (goalId) {
        results.push({
            id: `goal-lookup:${goalId}`,
            title: "Look up goal",
            detail: goalId,
            path: `/usage?${new URLSearchParams({ goalId })}`
        });
    }
    // A session id is looked up as the host showed it: `mvs_...` for MiniMax
    // Code, a UUID for Claude Code or a Codex rollout, `child-<role>-<hex>`
    // for an AutoDev delegated session, or a host-native identity copied whole.
    // The Usage page resolves it against observed evidence.
    const sessionId = exactSessionId(trimmed);
    if (sessionId) {
        results.push({
            id: `session-lookup:${sessionId}`,
            title: "Look up AutoDev session",
            detail: sessionId,
            path: `/usage?${new URLSearchParams({ sessionId })}`
        });
    }
    return results;
}

interface SearchableLookup {
    readonly section?: undefined;
    readonly id: string;
    readonly title: string;
    readonly detail: string;
    readonly path: string;
}

export type ChatgptLookupResult =
    | {
          readonly kind: "lookup";
          readonly id: string;
          readonly title: string;
          readonly detail: string;
          readonly path: string;
      }
    | { readonly kind: "rejected"; readonly message: string };

/**
Read a typed ChatGPT conversation UUID or canonical URL as lookup text.

The result only links to the Usage session filter, which owns resolution and
reports an unresolved alias explicitly. It never maps the UUID to a session,
and a foreign or malformed URL is rejected here rather than searched.
*/
export function chatgptLookupResult(query: string): ChatgptLookupResult | null {
    const reference = parseChatgptConversationReference(query);
    if (reference === null) return null;
    if (reference.kind === "rejected") {
        return {
            kind: "rejected",
            message:
                reference.reason === "foreign-url"
                    ? "Only canonical https://chatgpt.com/c/<uuid> links can be looked up."
                    : "That link is not a ChatGPT conversation URL (https://chatgpt.com/c/<uuid>)."
        };
    }
    return {
        kind: "lookup",
        id: `chatgpt-lookup:${reference.uuid}`,
        title: "Look up ChatGPT conversation",
        detail: `Usage session lookup for ${reference.uuid}; uses verified identity evidence`,
        path: `/usage?${new URLSearchParams({
            sessionId: reference.source === "url" ? `https://chatgpt.com/c/${reference.uuid}` : reference.uuid
        }).toString()}`
    };
}
