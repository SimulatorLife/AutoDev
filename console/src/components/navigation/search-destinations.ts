import {
    type ControlApiSearchResult,
    type ControlApiSearchSource,
    hasAllSearchWords,
    parseChatgptConversationReference,
    searchWords
} from "@simulatorlife/autodev-core";

/**
The palette's own search helpers.

Every AutoDev record (goals, tasks, sessions, workspaces, providers, models,
roles, MCPs, skills, tools, prompts and hooks) is found by the canonical
`search` operation, which infers what the input is. The palette matches only
its own navigation sections locally, and these helpers stay free of zod so the
palette's browser bundle does not carry the contract schemas.
*/

export interface SearchableDestination {
    readonly title: string;
    readonly detail: string;
}

const SEARCH_SOURCE_LABELS: Readonly<Record<ControlApiSearchSource, string>> = {
    goals: "Goals",
    tasks: "Tasks",
    sessions: "Sessions",
    providers: "Providers",
    models: "Models",
    agentRoles: "Agent roles",
    workspaces: "Workspaces",
    mcps: "MCPs",
    skills: "Skills",
    tools: "Tools",
    prompts: "Prompts",
    hooks: "Hooks",
    configuration: "search configuration",
    endpoint: "search service"
};

export function isSearchSource(value: unknown): value is ControlApiSearchSource {
    return typeof value === "string" && Object.hasOwn(SEARCH_SOURCE_LABELS, value);
}

/**
The status line for sources the canonical search could not read.
*/
export function searchFailureMessage(unavailableSources: readonly ControlApiSearchSource[]): string {
    const sources = unavailableSources.map((source) => SEARCH_SOURCE_LABELS[source]).join(", ");
    const isTotalFailure = unavailableSources.includes("configuration") || unavailableSources.includes("endpoint");
    const prefix = isTotalFailure ? "Search is unavailable" : "Some sources could not be searched";
    return `${prefix}: ${sources || "search service"}. Section results remain available.`;
}

export function isSearchDestinationMatch(result: SearchableDestination, query: string): boolean {
    return hasAllSearchWords(`${result.title} ${result.detail}`, searchWords(query));
}

/**
Why a pasted link cannot be searched, when it is a conversation link the
canonical search rejects (a foreign host, or not a ChatGPT conversation
URL). Every other input, an unmatched id included, is answered by the
canonical search itself.
*/
export function rejectedSearchReference(query: string): string | null {
    const reference = parseChatgptConversationReference(query.trim());
    if (reference?.kind !== "rejected") return null;
    return reference.reason === "foreign-url"
        ? "Only canonical https://chatgpt.com/c/<uuid> links can be looked up."
        : "That link is not a ChatGPT conversation URL (https://chatgpt.com/c/<uuid>).";
}

export function isControlApiSearchResult(value: unknown): value is ControlApiSearchResult {
    if (value === null || typeof value !== "object") return false;
    const candidate = value as Record<string, unknown>;
    return (
        typeof candidate.kind === "string" &&
        typeof candidate.id === "string" &&
        typeof candidate.title === "string" &&
        typeof candidate.detail === "string" &&
        typeof candidate.consolePath === "string" &&
        (candidate.matchType === "exact" || candidate.matchType === "text")
    );
}
