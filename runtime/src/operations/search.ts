import {
    type ChatgptConversationLookup,
    CONTROL_API_SEARCH_SCHEMA_ID,
    type ControlApiSearchResponse,
    controlApiSearchResponseSchema,
    type ControlApiSearchResult,
    type ControlApiSearchSource,
    exactGoalId,
    exactSessionReference,
    exactTaskId,
    formatClientSurface,
    hasAllSearchWords,
    isExactExecutionReference,
    parseChatgptConversationReference,
    searchWords,
    usageExecutionPath
} from "@simulatorlife/autodev-core";
import { RuleSyncRepository } from "@simulatorlife/autodev-data";
import { searchObservedSessions } from "@simulatorlife/autodev-data/diagnostics";

import { readAgentsCatalog } from "../control-api/agents-catalog.ts";
import { readHooksCatalog } from "../control-api/hooks-applied.ts";
import { readControlApiModelCatalog } from "../control-api/model-catalog.ts";
import { readPromptsCatalog } from "../control-api/prompt-catalog.ts";
import { readSkillsCatalog } from "../control-api/skill-catalog.ts";
import { resolveChatgptConversationAlias } from "../mcp/chatgpt-conversation-aliases.ts";
import { readExternalWorkspaceState } from "../mcp/external-workspace-state.ts";
import { createGatewayGoalStore } from "../mcp/gateway-goal-store.ts";
import { ROUTING_POLICY } from "../router/routing-state.ts";
import { coordinatorJournalDirectory, searchRetainedTaskEvidence } from "../router/xacpx-journal.ts";
import { tryMcpToolName } from "../shared/tool-names.ts";
import { diagnosticsRouterLog, lookupAutoDevelopmentTaskEvidence, resolveAutoDevelopmentCodexHome } from "./autodev-diagnostics.ts";
import { readToolsCatalog } from "./tools-catalog.ts";
import { readWorkspaceCatalog } from "./workspace-catalog.ts";

const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;

export interface AutoDevelopmentSearchInput {
    readonly query: string;
    readonly limit: number;
    readonly repositoryRoot: string;
    readonly environment?: NodeJS.ProcessEnv;
}

function workspaceConsolePath(workspaceId: string): string | null {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) return null;
    const [owner, repository] = workspaceId.split("/", 2);
    if (!owner || !repository) return null;
    return `/workspaces/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
}

/**
The goal bindings that label goals with their workspace; a goal stays
searchable without its label when the bindings cannot be read.
*/
function readGoalBindings(codexHome: string): ReturnType<typeof readExternalWorkspaceState>["bindings"] {
    try {
        return readExternalWorkspaceState(codexHome).bindings;
    } catch {
        return [];
    }
}

function searchGoals(
    codexHome: string,
    trimmed: string,
    words: readonly string[],
    unavailableSources: ControlApiSearchSource[]
): readonly ControlApiSearchResult[] {
    try {
        const store = createGatewayGoalStore(codexHome);
        const goals = store.listOperatorGoals(readGoalBindings(codexHome));
        const matchedGoalId = exactGoalId(trimmed);
        const results: ControlApiSearchResult[] = [];
        for (const entry of goals) {
            const { goal } = entry;
            const isExact = matchedGoalId !== null && goal.id.toLowerCase() === matchedGoalId.toLowerCase();
            const workspace = entry.workspaceLabel ?? entry.workspace ?? "";
            const haystack = `${goal.id} ${goal.title} ${goal.status} ${workspace} ${entry.role}`;
            if (!isExact && !hasAllSearchWords(haystack, words)) continue;
            const workspaceSuffix = workspace ? ` · ${workspace}` : "";
            results.push({
                kind: "goal",
                id: goal.id,
                title: goal.title,
                detail: `Goal · ${goal.status}${workspaceSuffix} · ${goal.id}`,
                consolePath: usageExecutionPath("goalId", goal.id),
                matchType: isExact ? "exact" : "text"
            });
        }
        return results;
    } catch {
        unavailableSources.push("goals");
        return [];
    }
}

function searchTasks(
    codexHome: string,
    trimmed: string,
    words: readonly string[],
    limit: number,
    unavailableSources: ControlApiSearchSource[]
): readonly ControlApiSearchResult[] {
    try {
        const journalRoot = coordinatorJournalDirectory(codexHome);
        const taskId = exactTaskId(trimmed);
        if (taskId) {
            const lookup = lookupAutoDevelopmentTaskEvidence(taskId, codexHome);
            if (lookup.status !== "resolved") return [];
            const { task } = lookup;
            const workspaceSuffix = task.workspace ? ` · ${task.workspace}` : "";
            return [
                {
                    kind: "task",
                    id: task.taskId,
                    title: task.taskId,
                    detail: `Task · ${task.role} · ${task.status}${workspaceSuffix}`,
                    consolePath: usageExecutionPath("taskId", task.taskId),
                    matchType: "exact"
                }
            ];
        }
        if (words.length === 0) return [];
        const tasks = searchRetainedTaskEvidence(journalRoot, trimmed, limit);
        return tasks.map((task) => {
            const workspaceSuffix = task.workspace ? ` · ${task.workspace}` : "";
            return {
                kind: "task",
                id: task.taskId,
                title: task.taskId,
                detail: `Task · ${task.role} · ${task.status}${workspaceSuffix}`,
                consolePath: usageExecutionPath("taskId", task.taskId),
                matchType: "text"
            };
        });
    } catch {
        unavailableSources.push("tasks");
        return [];
    }
}

function conversationLookupDetail(status: ChatgptConversationLookup["status"]): string {
    if (status === "pending") return "ChatGPT conversation · verification pending";
    return `ChatGPT conversation (${status === "conflict" ? "conflicting aliases" : "unresolved"}; open to verify)`;
}

function searchSessions(
    codexHome: string,
    trimmed: string,
    limit: number,
    unavailableSources: ControlApiSearchSource[]
): readonly ControlApiSearchResult[] {
    const results: ControlApiSearchResult[] = [];
    const reference = parseChatgptConversationReference(trimmed);
    if (reference?.kind === "rejected") return [];

    if (reference?.kind === "conversation") {
        try {
            const alias = resolveChatgptConversationAlias(codexHome, reference.uuid);
            if (alias.status === "resolved") {
                results.push({
                    kind: "session",
                    id: alias.sessionId,
                    title: alias.sessionId,
                    detail: `Session · ChatGPT · ${reference.uuid}`,
                    consolePath: usageExecutionPath("sessionId", alias.sessionId),
                    matchType: "exact"
                });
            } else if (reference.source === "url") {
                const canonicalUrl = `https://chatgpt.com/c/${reference.uuid}`;
                results.push({
                    kind: "session",
                    id: reference.uuid,
                    title: canonicalUrl,
                    detail: conversationLookupDetail(alias.status),
                    consolePath: usageExecutionPath("sessionId", canonicalUrl),
                    matchType: "exact"
                });
            }
        } catch {
            unavailableSources.push("sessions");
        }
    }

    try {
        const routerLog = diagnosticsRouterLog(codexHome);
        const hits = searchObservedSessions({ codexHome, routerLog, query: trimmed, limit });
        for (const hit of hits) {
            const surfaceLabel = formatClientSurface(hit.clientSurface);
            const detailParts = [
                "Session",
                ...(hit.clientSurface ? [surfaceLabel] : []),
                ...(hit.role ? [hit.role] : []),
                ...(hit.workspace ? [hit.workspace] : [])
            ];
            results.push({
                kind: "session",
                id: hit.id,
                title: hit.id,
                detail: detailParts.join(" · "),
                consolePath: usageExecutionPath("sessionId", hit.id),
                matchType: hit.matchType
            });
        }
    } catch {
        if (!unavailableSources.includes("sessions")) unavailableSources.push("sessions");
    }

    return results;
}

/**
One catalog record as a search candidate: its result, the text its words are
matched against, and the names an exact query equals.
*/
interface CatalogCandidate {
    readonly result: Omit<ControlApiSearchResult, "matchType">;
    readonly text: string;
    readonly exactNames: readonly string[];
}

/**
A searchable catalog. `read` returns null when the catalog is invalid, and a
throw is an unreadable catalog; both report the source as unavailable.
*/
interface CatalogSource {
    readonly source: ControlApiSearchSource;
    readonly read: (repositoryRoot: string) => readonly CatalogCandidate[] | null;
}

const CATALOG_SOURCES: readonly CatalogSource[] = [
    {
        source: "providers",
        read: () =>
            ROUTING_POLICY.providerIds().map((provider) => ({
                result: {
                    kind: "provider",
                    id: provider,
                    title: provider,
                    detail: "Provider",
                    consolePath: `/providers/${encodeURIComponent(provider)}`
                },
                text: `provider ${provider}`,
                exactNames: [provider]
            }))
    },
    {
        source: "models",
        read: (repositoryRoot) =>
            readControlApiModelCatalog(repositoryRoot).models.map((model) => {
                const title = model.displayName ?? model.id;
                return {
                    result: {
                        kind: "model",
                        id: `${model.provider}:${model.id}`,
                        title,
                        detail: `${model.provider} · ${model.id}`,
                        consolePath: `/providers/${encodeURIComponent(model.provider)}/models/${encodeURIComponent(model.id)}`
                    },
                    text: `model ${model.id} ${title} ${model.provider}`,
                    exactNames: [model.id, title]
                };
            })
    },
    {
        source: "agentRoles",
        read: (repositoryRoot) =>
            readAgentsCatalog(repositoryRoot).agents.map((agent) => ({
                result: {
                    kind: "role",
                    id: agent.id,
                    title: agent.role,
                    detail: "Agent role",
                    consolePath: `/agents/${encodeURIComponent(agent.id)}`
                },
                text: `agent role ${agent.id} ${agent.role} ${agent.status}`,
                exactNames: [agent.id, agent.role]
            }))
    },
    {
        source: "workspaces",
        read: (repositoryRoot) => {
            const catalog = readWorkspaceCatalog(repositoryRoot);
            if (catalog.catalogStatus !== "valid") return null;
            return catalog.workspaces
                .map((workspace) => ({ id: workspace.id, consolePath: workspaceConsolePath(workspace.id) }))
                .filter((workspace): workspace is { id: string; consolePath: string } => workspace.consolePath !== null)
                .map(({ id, consolePath }) => ({
                    result: { kind: "workspace", id, title: id, detail: "Workspace", consolePath },
                    text: `workspace ${id}`,
                    exactNames: [id, id.slice(id.indexOf("/") + 1)]
                }));
        }
    },
    {
        source: "mcps",
        read: (repositoryRoot) => {
            const state = new RuleSyncRepository(repositoryRoot).loadMcpState();
            if (state.valid !== true) return null;
            return state.servers.map((server) => ({
                result: {
                    kind: "mcp",
                    id: server.name,
                    title: server.name,
                    detail: `MCP server · ${server.transport}`,
                    consolePath: `/mcps/${encodeURIComponent(server.name)}`
                },
                text: `mcp server ${server.name} ${server.transport}`,
                exactNames: [server.name]
            }));
        }
    },
    {
        source: "skills",
        read: (repositoryRoot) => {
            const catalog = readSkillsCatalog(repositoryRoot);
            if (catalog.valid !== true) return null;
            return catalog.skills.map((skill) => ({
                result: {
                    kind: "skill",
                    id: skill.name,
                    title: skill.name,
                    detail: "Skill",
                    consolePath: `/skills/${encodeURIComponent(skill.name)}`
                },
                text: `skill ${skill.name} ${skill.description}`,
                exactNames: [skill.name]
            }));
        }
    },
    {
        source: "tools",
        read: (repositoryRoot) => {
            const entries: CatalogCandidate[] = [];
            for (const tool of readToolsCatalog(repositoryRoot).tools) {
                const qualified = tool.server ? tryMcpToolName(tool.server, tool.name) : tool.name;
                if (qualified === null) continue;
                entries.push({
                    result: {
                        kind: "tool",
                        id: qualified,
                        title: qualified,
                        detail: tool.server ? `Tool · ${tool.server}` : `Tool · ${tool.source}`,
                        consolePath: `/tools/${encodeURIComponent(qualified)}`
                    },
                    text: `tool ${qualified} ${tool.description}`,
                    exactNames: [tool.name, qualified]
                });
            }
            return entries;
        }
    },
    {
        source: "prompts",
        read: (repositoryRoot) => {
            const catalog = readPromptsCatalog(repositoryRoot);
            return [
                ...catalog.commands.map((command) => ({
                    result: {
                        kind: "prompt" as const,
                        id: command.name,
                        title: command.name,
                        detail: "Prompt command",
                        consolePath: `/prompts/${encodeURIComponent(command.name)}`
                    },
                    text: `prompt command ${command.name} ${command.description ?? ""}`,
                    exactNames: [command.name]
                })),
                ...(catalog.rolePrompts ?? []).map((rolePrompt) => ({
                    result: {
                        kind: "prompt" as const,
                        id: rolePrompt.role,
                        title: rolePrompt.role,
                        detail: "Role prompt",
                        consolePath: `/prompts/${encodeURIComponent(rolePrompt.role)}`
                    },
                    text: `prompt role ${rolePrompt.role}`,
                    exactNames: [rolePrompt.role]
                }))
            ];
        }
    },
    {
        source: "hooks",
        read: (repositoryRoot) => {
            const catalog = readHooksCatalog(repositoryRoot);
            if (catalog.valid !== true) return null;
            return catalog.events.map((hook) => ({
                result: {
                    kind: "hook",
                    id: hook.event,
                    title: hook.event,
                    detail: "Hook event",
                    consolePath: `/hooks/${encodeURIComponent(hook.event)}`
                },
                text: `hook event ${hook.event}`,
                exactNames: [hook.event]
            }));
        }
    }
];

function readCatalogCandidates(catalog: CatalogSource, repositoryRoot: string): readonly CatalogCandidate[] | null {
    try {
        return catalog.read(repositoryRoot);
    } catch {
        return null;
    }
}

function searchCatalogResources(
    repositoryRoot: string,
    lowerQuery: string,
    words: readonly string[],
    unavailableSources: ControlApiSearchSource[]
): readonly ControlApiSearchResult[] {
    const results: ControlApiSearchResult[] = [];
    for (const catalog of CATALOG_SOURCES) {
        const candidates = readCatalogCandidates(catalog, repositoryRoot);
        if (candidates === null) {
            unavailableSources.push(catalog.source);
            continue;
        }
        for (const candidate of candidates) {
            if (!hasAllSearchWords(candidate.text, words)) continue;
            const isExact = lowerQuery !== "" && candidate.exactNames.some((name) => name.toLowerCase() === lowerQuery);
            results.push({ ...candidate.result, matchType: isExact ? "exact" : "text" });
        }
    }
    return results;
}

const KIND_PRIORITY: Readonly<Record<ControlApiSearchResult["kind"], number>> = {
    goal: 0,
    task: 1,
    session: 2,
    workspace: 3,
    provider: 4,
    model: 5,
    role: 6,
    mcp: 7,
    skill: 8,
    tool: 9,
    prompt: 10,
    hook: 11
};

function deduplicateAndRank(results: readonly ControlApiSearchResult[], limit: number): readonly ControlApiSearchResult[] {
    const byPath = new Map<string, ControlApiSearchResult>();
    for (const item of results) {
        const existing = byPath.get(item.consolePath);
        if (!existing || (existing.matchType === "text" && item.matchType === "exact")) {
            byPath.set(item.consolePath, item);
        }
    }
    return byPath
        .values()
        .toArray()
        .sort((a, b) => {
            if (a.matchType !== b.matchType) return a.matchType === "exact" ? -1 : 1;
            return KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
        })
        .slice(0, limit);
}

/**
Execute a free-form AutoDev search across goals, sessions, tasks, workspaces,
providers, models, roles, MCPs, skills, tools, prompts, and hooks.
*/
export function executeAutoDevelopmentSearch(input: AutoDevelopmentSearchInput): ControlApiSearchResponse {
    const trimmed = input.query.trim();
    const lowerQuery = trimmed.toLowerCase();
    const words = searchWords(trimmed);
    const codexHome = resolveAutoDevelopmentCodexHome(input.environment ?? process.env);
    const unavailableSources: ControlApiSearchSource[] = [];

    const goalMatches = searchGoals(codexHome, trimmed, words, unavailableSources);
    const taskMatches = searchTasks(codexHome, trimmed, words, input.limit, unavailableSources);
    const sessionMatches = searchSessions(codexHome, trimmed, input.limit, unavailableSources);
    const executionMatches = [...goalMatches, ...taskMatches, ...sessionMatches];
    if (isExactExecutionReference(trimmed)) {
        const lookup = executionMatches.length === 0 ? unresolvedExecutionLookup(trimmed) : null;
        return searchResponse(trimmed, deduplicateAndRank(lookup === null ? executionMatches : [lookup], input.limit), unavailableSources);
    }
    const catalogMatches = searchCatalogResources(input.repositoryRoot, lowerQuery, words, unavailableSources);
    return searchResponse(trimmed, deduplicateAndRank([...executionMatches, ...catalogMatches], input.limit), unavailableSources);
}

function searchResponse(
    query: string,
    results: readonly ControlApiSearchResult[],
    unavailableSources: readonly ControlApiSearchSource[]
): ControlApiSearchResponse {
    return controlApiSearchResponseSchema.parse({
        schema: CONTROL_API_SEARCH_SCHEMA_ID,
        query,
        results,
        unavailableSources
    });
}

/**
The one Usage destination for an exact task or session id that no retained
evidence matched. The input's shape already says what it is, and the Usage
page reads the telemetry (OpenLIT, aged-out rollouts) this operation does not,
so an unmatched id still opens its own page rather than nothing. A bare UUID is
both a goal and a session shape: the typed lookup (`lookup=1`) lets the Usage
page resolve it as a goal first and as a session otherwise. A rejected or
already-handled ChatGPT link gets no lookup.
*/
function unresolvedExecutionLookup(query: string): ControlApiSearchResult | null {
    const taskId = exactTaskId(query);
    if (taskId !== null) {
        return {
            kind: "task",
            id: taskId,
            title: taskId,
            detail: "Task · no retained evidence; Usage checks telemetry",
            consolePath: usageExecutionPath("taskId", taskId),
            matchType: "exact"
        };
    }
    const sessionId = exactSessionReference(query);
    if (sessionId === null) return null;
    const isGoalOrSession = exactGoalId(sessionId) !== null;
    return {
        kind: "session",
        id: sessionId,
        title: sessionId,
        detail: isGoalOrSession
            ? "Goal or session · no retained evidence; Usage checks telemetry"
            : "Session · no retained evidence; Usage checks telemetry",
        consolePath: isGoalOrSession
            ? `/usage?${new URLSearchParams({ sessionId, lookup: "1" }).toString()}`
            : usageExecutionPath("sessionId", sessionId),
        matchType: "exact"
    };
}

/**
Render a concise CLI text summary for a free-form search response.
*/
export function renderAutoDevelopmentSearch(response: ControlApiSearchResponse): string {
    const lines =
        response.results.length === 0
            ? [response.query ? `No AutoDev resource matched "${response.query}".` : "No AutoDev resources found."]
            : response.results.map((item) => `[${item.kind}] ${item.title} (${item.detail}) -> ${item.consolePath}`);
    if (response.unavailableSources.length > 0) {
        lines.push(`Unavailable sources: ${response.unavailableSources.join(", ")}`);
    }
    return lines.join("\n");
}
