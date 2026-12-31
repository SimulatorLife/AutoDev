/**
Canonical AutoDev Console navigation.

The grouping below is the single authoritative definition of the Console
resource surface. Configure/Observe/Operate are presentation groups; the
14 resources remain first-class routes. Any flattened section list, route
slug lookup, or section-order helper is derived from this definition so
membership and order can never diverge between parallel declarations.

Authority: docs/autodev-console-target-state.md §2 "Canonical resource
surface" — Configure = Overview, Agents, Providers, MCPs, Skills, Hooks, Prompts,
Permissions, Tools; Observe = Usage, Evaluations, Playtesting;
Operate = Workspaces, GitHub.
*/

export type CanonicalNavGroupId = "Configure" | "Observe" | "Operate";

export interface CanonicalNavGroup<TSection extends string = string> {
    readonly id: CanonicalNavGroupId;
    readonly label: CanonicalNavGroupId;
    readonly description: string;
    readonly sections: readonly TSection[];
}

export const CANONICAL_NAV_GROUPS = [
    {
        id: "Configure",
        label: "Configure",
        description: "Canonical desired state for AutoDev resources.",
        sections: ["Overview", "Agents", "Providers", "MCPs", "Skills", "Hooks", "Prompts", "Permissions", "Tools"]
    },
    {
        id: "Observe",
        label: "Observe",
        description: "Telemetry, evaluations, and playtesting behavior.",
        sections: ["Usage", "Evaluations", "Playtesting"]
    },
    {
        id: "Operate",
        label: "Operate",
        description: "Workspaces and operator workflows.",
        sections: ["Workspaces", "GitHub"]
    }
] as const satisfies readonly CanonicalNavGroup[];

export type CanonicalNavSection = (typeof CANONICAL_NAV_GROUPS)[number]["sections"][number];

/**
What each canonical resource is for, in one sentence.

A resource's purpose belongs to the resource, not to the page that renders
it. A page that states its own purpose can state it on the happy path and
forget it on the path where the operator most needs to know what they are
looking at -- which is how the Playtesting page came to be the one resource
whose header named a surface without saying what it owns, and how the
detail pages of the other thirteen came to name a resource without saying
what it is for either.

The sentence lives here, beside the navigation that lists the resource, so
there is one answer per resource, no page can have a different one, and a
resource added to the navigation cannot be added without one.
*/
const CANONICAL_SECTION_PURPOSE = {
    Overview: "What is running now, what needs attention, and the health of this installation.",
    Agents: "The roles agents work in, whether each is on, how many may run, and which provider each uses.",
    Providers: "Which providers to use, which model each role gets, and how many agents may run.",
    MCPs: "The MCP servers agents can use, the roles that may use them, and their connections.",
    Skills: "The instructions agents can load, and the roles that may use each one.",
    Hooks: "What runs automatically before and after agent actions.",
    Prompts: "The saved commands agents and operators can run, and their versions.",
    Permissions: "The policy for what each role is allowed to do, and the tools it may call.",
    Tools: "Every tool an agent can call, from built-in tools, servers, plugins and apps.",
    Usage: "Sessions running now, and requests, tokens, cost, latency and traces over time.",
    Evaluations: "Evaluation results, their scores, and the traces behind them.",
    Playtesting: "Playtest sessions recorded for each game, what the analyst found, and comparisons between builds.",
    Workspaces: "The repositories and folders agents work in, their settings, playtesting approvals and recent requests.",
    GitHub: "Scheduled and manual GitHub workflows, and their recent runs."
} as const satisfies Record<CanonicalNavSection, string>;

/**
The one sentence that says what a canonical resource is for.
*/
export function canonicalSectionPurpose(section: CanonicalNavSection): string {
    return CANONICAL_SECTION_PURPOSE[section];
}

/**
Flattened canonical section list, derived from `CANONICAL_NAV_GROUPS`.
Order matches Configure → Observe → Operate; do not redefine it elsewhere.
*/
export const CANONICAL_NAVIGATION: readonly CanonicalNavSection[] = CANONICAL_NAV_GROUPS.flatMap((group) => group.sections);
