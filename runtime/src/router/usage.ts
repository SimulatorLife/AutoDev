import { createHash } from "node:crypto";

import { type ClientSurface, type ControlApiLiveSessions, isClientSurface, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import { AGENT_ACTIVITY_KINDS, AGENT_ACTIVITY_STATES } from "@simulatorlife/autodev-runtime/agents";
import { declaredDelegatedRoleNames } from "@simulatorlife/autodev-runtime/shared/execution-contract";

import type { AgentActivityTracker } from "./concurrency/index.ts";
import { safeMetricLabel } from "./metric-label.ts";

type LiveAgentActivity = ReturnType<AgentActivityTracker["listLive"]>[number];

export const UNATTRIBUTED_DIMENSION = "unattributed";
export const MAX_UNKNOWN_WORKSPACE_IDS = 100;
/**
How many skill-read identities the tracker remembers to absorb a hook's
retry. A retry arrives within the same turn, so recent identities suffice.
*/
export const MAX_REMEMBERED_SKILL_READS = 5000;

/**
Records `id` as the most recent entry, dropping the oldest beyond `limit`.

This is the retention policy for the bounded sample of ids the router could
not attribute, which is an operator-visible diagnostic: the newest ids are
the useful ones, and the ring must not grow with the number of unknown
workspaces. Re-recording an id moves it to the newest position rather than
duplicating it.
*/
export function rememberRecentId<T>(ids: Set<T>, id: T, limit: number): void {
    ids.delete(id);
    ids.add(id);
    for (let excess = Math.trunc(Math.max(0, ids.size - limit)); excess > 0; excess -= 1) {
        const oldest = ids.values().next();
        if (oldest.done) break;
        ids.delete(oldest.value);
    }
}
const MAX_ACTIVE_USAGE_SUBJECTS = 4096;
const STRING_COLLATOR = new Intl.Collator();

export interface UsageFailureInfo {
    timestamp: string;
    class?: string | null;
    status?: number | string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function isUsageFailureInfo(value: unknown): value is UsageFailureInfo {
    if (!isPlainRecord(value) || typeof value.timestamp !== "string") return false;
    if (Object.hasOwn(value, "class") && value.class !== null && typeof value.class !== "string") {
        return false;
    }
    if (Object.hasOwn(value, "status") && value.status !== null && typeof value.status !== "string" && typeof value.status !== "number") {
        return false;
    }
    return true;
}

export interface UsageBucket {
    attempts: number;
    successes: number;
    failures: number;
    skipped: number;
    active?: number;
    durationMs: number;
    maxDurationMs: number;
    toolCalls: number;
    lastUsedAt: string | null;
    lastFailure: UsageFailureInfo | null;
    averageDurationMs?: number;
}

export interface WorkspaceSkill {
    skill: string;
    total: number;
    uses: number;
    /**
  How often a skill operation did not succeed: the read was refused or
  cancelled, or it ran and failed. It is counted beside the uses rather
  than folded into them, because "the skill was tried and failed" and
  "the skill was never tried" are different facts about the same skill.
  */
    errors: number;
    byStatus: Record<string, number>;
    byInvokeType: Record<string, number>;
    byAgentKind: Record<string, number>;
    byModel: Record<string, number>;
    byPlugin: Record<string, number>;
}

export interface WorkspaceUsageBucket extends UsageBucket {
    cwd: string | null;
    skillUses: number;
    byRole: Record<string, UsageBucket>;
    byModel: Record<string, UsageBucket>;
    byProvider: Record<string, UsageBucket>;
    skills: Map<string, WorkspaceSkill>;
    skillsCapable: boolean;
}

/**
Why an observation could not be attributed to a workspace.

The reasons are the ones the router can actually hit on the live path: the
observation carried no workspace at all, or it carried an id the router was
never told about.
*/
export interface AttributionReasons {
    missing_workspace: number;
    unknown_workspace_id: number;
}

/**
How the router attributed the observations it was given to a workspace.

Every observation the router attributes is counted here, and the counts
agree with each other: `total` is what was attributed plus what was not,
and `byReason` says why an observation was not attributed. An observation
that was not attributed always carries exactly one reason, so the reasons
account for every unattributed observation.

The provider/model identity gaps of the agents the router was told about
are not counted here: an agent is a turn or a spawn, while an attribution
diagnostic counts an observation, and one total that added the two
together would answer neither question. The registry that sees the agents
owns those gaps.
*/
export interface AttributionDiagnostics {
    total: number;
    attributed: number;
    unattributed: number;
    byReason: AttributionReasons;
    unknownWorkspaceIds: Set<string>;
}

export interface AttributionDiagnosticsStatus {
    total: number;
    attributed: number;
    unattributed: number;
    byReason: AttributionReasons;
    unknownWorkspaceIds: string[];
}

/**
One attribution decision.

An observation the router attributed to a workspace, or an observation it
could not, carrying the reason it could not. The reason is required
whenever the observation was not attributed, so the reasons always account
for every unattributed observation, and an unknown workspace id is required
whenever that is the reason.
*/
export type AttributionDecision =
    | { attributed: true }
    | { attributed: false; reason: "missing_workspace" }
    | {
          attributed: false;
          reason: "unknown_workspace_id";
          unknownWorkspaceId: string;
      };

export interface ProjectedAgent {
    provider?: string | null;
    model?: string | null;
    role?: string | null;
    origin?: string | null;
    workspace?: string | null;
    [key: string]: unknown;
}

export interface LiveAgentsProjection {
    at: number;
    directAgents: LiveAgentActivity[];
    allLiveAgents: ProjectedAgent[];
    canonicalTotal: number;
    missingProvider: number;
    missingModel: number;
    byProvider: Record<string, number>;
    byModel: Record<string, number>;
    byRole: Record<string, number>;
    byOrigin: Record<string, number>;
    byWorkspace: Record<string, number>;
    /**
  Live agents per provider, split by the role each agent serves.
  */
    byProviderRole: Record<string, Record<string, number>>;
    /**
  Live agents per `<provider>/<model>`, split by role.
  */
    byModelRole: Record<string, Record<string, number>>;
}

export interface UsageStatus {
    activity: Record<string, unknown>;
    totals: UsageBucket & { active: number; averageDurationMs: number };
    byRole: Record<string, UsageBucket & { active: number; averageDurationMs: number }>;
    byModel: Record<string, UsageBucket & { active: number; averageDurationMs: number }>;
    byOrigin: Record<string, UsageBucket & { active: number; averageDurationMs: number }>;
    byWorkspace: Record<string, unknown>;
}

export interface UsagePersistenceSnapshot {
    schemaVersion: number;
    totals: Record<string, unknown>;
    byRole: Record<string, unknown>;
    byModel: Record<string, unknown>;
    byOrigin: Record<string, unknown>;
    byWorkspace: Record<string, unknown>;
    workspaceRegistry: [string, string][];
}

export interface UsageActiveWorkspaceSnapshot extends UsageBucket {
    averageDurationMs: number;
    cwd: string | null;
    byRole: Record<string, UsageBucket & { averageDurationMs: number }>;
    byModel: Record<string, UsageBucket & { averageDurationMs: number }>;
    skillUses: number;
    bySkill: Array<{ skill: string; count: number }>;
}

export interface UsageActiveSnapshot {
    totals: UsageBucket & { averageDurationMs: number };
    byRole: Record<string, UsageBucket & { averageDurationMs: number }>;
    byModel: Record<string, UsageBucket & { averageDurationMs: number }>;
    byOrigin: Record<string, UsageBucket & { averageDurationMs: number }>;
    byWorkspace: Record<string, UsageActiveWorkspaceSnapshot>;
    skillUses: number;
    bySkill: Array<{ skill: string; count: number }>;
}

// Raw, unserialized accumulators for a single live subject (router thread).
// Kept separate from UsageActiveSnapshot so accumulation can reuse the same
// plain UsageBucket buckets everywhere else in this module.
interface SubjectWorkspaceAccumulator {
    bucket: UsageBucket;
    cwd: string | null;
    byRole: Record<string, UsageBucket>;
    byModel: Record<string, UsageBucket>;
    skillUses: number;
    bySkill: Map<string, number>;
}

interface SubjectUsageAccumulator {
    totals: UsageBucket;
    byRole: Record<string, UsageBucket>;
    byModel: Record<string, UsageBucket>;
    byOrigin: Record<string, UsageBucket>;
    byWorkspace: Record<string, SubjectWorkspaceAccumulator>;
    skillUses: number;
    bySkill: Map<string, number>;
}

function withAverageDuration(bucket: UsageBucket): UsageBucket & { averageDurationMs: number } {
    return {
        ...bucket,
        averageDurationMs: bucket.successes + bucket.failures > 0 ? Math.round(bucket.durationMs / (bucket.successes + bucket.failures)) : 0
    };
}

export interface RecordUsageEventParameters {
    phase: string;
    requestId: string;
    role?: string | null;
    provider: string;
    model: string;
    workspace?: string | { key: string; cwd?: string | null; workspace_id?: string } | null;
    outcome?: "success" | "failure" | string;
    failureClass?: string | null;
    status?: number | string | null;
    elapsedMs?: number | null;
    toolCalls?: number;
    timestamp: string;
    origin?: "orchestrator" | "subagent" | "direct" | string | null;
    // Ephemeral live-agent identity (the router thread/subject). Used to keep
    // a per-agent cumulative usage projection alive while the agent is active,
    // independent of the global RouterEvent ring buffer. Never persisted.
    subject?: string | null;
}

export interface UsageTrackerOptions {
    activityTracker?: AgentActivityTracker;
    roleNames?: readonly string[];
}

export interface UsageTelemetryState {
    totals: UsageBucket;
    byRole: Record<string, UsageBucket>;
    byModel: Record<string, UsageBucket>;
    byOrigin: Record<string, UsageBucket>;
    byWorkspace: Record<string, WorkspaceUsageBucket>;
}

export function emptyUsageBucket(): UsageBucket {
    return {
        attempts: 0,
        successes: 0,
        failures: 0,
        skipped: 0,
        active: 0,
        durationMs: 0,
        maxDurationMs: 0,
        toolCalls: 0,
        lastUsedAt: null,
        lastFailure: null
    };
}

/**
The origin a role implies. A request with no role is direct: the provider
that served it says nothing about where it sits in the agent tree, so a
caller that knows the request's thread passes its origin explicitly.
*/
export function usageOrigin(role?: string | null): "orchestrator" | "subagent" | "direct" {
    if (role === "orchestrator") return "orchestrator";
    if (role) return "subagent";
    return "direct";
}

export function usageKey(requestId: string, provider: string, model: string): string {
    return `${requestId}\0${provider}\0${model}`;
}

/**
Keep path-like identities out of metric dimensions with stable, scoped hashes.
*/
function safePrivateIdentity(value: unknown, prefix: "ws" | "agent", fallback: string): string {
    if (typeof value !== "string" || !value.trim()) return fallback;
    const trimmed = value.trim();
    if (
        trimmed.startsWith("/") ||
        trimmed.startsWith("~") ||
        trimmed.includes("\\") ||
        trimmed.includes("/Users/") ||
        trimmed.includes("/home/") ||
        trimmed.includes("CODEX_HOME")
    ) {
        const digest = createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
        return `${prefix}_${digest}`;
    }
    return safeMetricLabel(trimmed, fallback);
}

export function safeWorkspaceId(value: unknown): string {
    return safePrivateIdentity(value, "ws", "unknown");
}

export function safeAgentIdentity(value: unknown, fallback: string = UNATTRIBUTED_DIMENSION): string {
    return safePrivateIdentity(value, "agent", fallback);
}

export function safePrivacyWorkspace(value: unknown, fallback: string = UNATTRIBUTED_DIMENSION): string {
    return safePrivateIdentity(value, "ws", fallback);
}

export function extractWorkspaceIdWithAmbiguity(attributes: unknown): {
    id: string | null;
    ambiguous: boolean;
} {
    if (!attributes || typeof attributes !== "object") return { id: null, ambiguous: false };
    const attributes_ = attributes as Record<string, unknown>;
    const found: string[] = [];
    for (const key of ["workspace_id", "workspace.id", "workspaceId"]) {
        const value = attributes_[key];
        if (typeof value === "string" && value.trim()) {
            found.push(value.trim());
        }
    }
    const unique = [...new Set(found)];
    if (unique.length > 1) return { id: null, ambiguous: true };
    return { id: unique[0] ?? null, ambiguous: false };
}

export function readNamedAttribute(attributes: Record<string, unknown>, fallback: string, ...keys: string[]): string {
    for (const key of keys) {
        const value = attributes?.[key];
        if (typeof value === "string" && value.trim()) return safeMetricLabel(value, fallback);
    }
    return fallback;
}

export function toolServerAttribute(attributes: Record<string, unknown>, fallback: string = ""): string {
    // The names a server can be recorded under. `mcp.server.name` and
    // `mcp.connector.name` are the names the Runtime's own MCP client writes;
    // a call whose server cannot be named is a call that belongs to no server,
    // and the Console then shows that MCP as unused.
    return readNamedAttribute(attributes, fallback, "server", "mcp_server", "serverName", "server_name", "mcp.server.name", "mcp.connector.name");
}

export function toolNameAttribute(attributes: Record<string, unknown>, fallback: string = "unknown-tool"): string {
    // `tool.name` and `gen_ai.tool.name` are the names the tool-call metrics
    // carry. A call whose tool cannot be named is counted as "unknown-tool",
    // which is a tool nobody has heard of.
    return readNamedAttribute(attributes, fallback, "tool", "toolName", "tool_name", "tool.name", "gen_ai.tool.name");
}

export function toolKey(attributes: Record<string, unknown>): string {
    return [toolNameAttribute(attributes), safeMetricLabel(attributes?.source), toolServerAttribute(attributes)].join("::");
}

export function formatWorkspaceSkills(skillsMap?: Map<string, WorkspaceSkill> | null): WorkspaceSkill[] {
    if (!skillsMap) return [];
    return Array.from(skillsMap.values(), (skill) => ({
        ...skill,
        byStatus: { ...skill.byStatus },
        byInvokeType: { ...skill.byInvokeType },
        byAgentKind: { ...skill.byAgentKind },
        byModel: { ...skill.byModel },
        byPlugin: { ...skill.byPlugin }
    })).sort((a, b) => STRING_COLLATOR.compare(a.skill, b.skill));
}

export function restoreUsageBucket(target: UsageBucket, saved: Record<string, unknown>): void {
    if (!isPlainRecord(saved)) return;
    for (const field of ["attempts", "successes", "failures", "skipped", "durationMs", "maxDurationMs", "toolCalls"] as const) {
        const value = saved[field];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
            target[field] = value;
        }
    }
    if (saved.lastUsedAt === null || typeof saved.lastUsedAt === "string") target.lastUsedAt = saved.lastUsedAt;
    if (saved.lastFailure === null || isUsageFailureInfo(saved.lastFailure)) target.lastFailure = saved.lastFailure;
}

export function usageBucket(collection: Record<string, UsageBucket>, key: string): UsageBucket {
    const existing = collection[key];
    if (existing !== undefined) return existing;
    const created = emptyUsageBucket();
    collection[key] = created;
    return created;
}

function mergeUsageBucketInto(target: UsageBucket, source: UsageBucket): void {
    target.attempts += source.attempts;
    target.successes += source.successes;
    target.failures += source.failures;
    target.skipped += source.skipped;
    target.durationMs += source.durationMs;
    target.maxDurationMs = Math.max(target.maxDurationMs, source.maxDurationMs);
    target.toolCalls += source.toolCalls;
    if (source.lastUsedAt && (!target.lastUsedAt || source.lastUsedAt > target.lastUsedAt)) {
        target.lastUsedAt = source.lastUsedAt;
    }
    if (source.lastFailure && (!target.lastFailure || source.lastFailure.timestamp > target.lastFailure.timestamp)) {
        target.lastFailure = source.lastFailure;
    }
}

function mergeUsageBucketMapInto(target: Record<string, UsageBucket>, source: Record<string, UsageBucket>): void {
    for (const [key, bucket] of Object.entries(source)) {
        mergeUsageBucketInto(usageBucket(target, key), bucket);
    }
}

function mergeSubjectWorkspaceInto(target: Record<string, SubjectWorkspaceAccumulator>, source: Record<string, SubjectWorkspaceAccumulator>): void {
    for (const [key, accumulator] of Object.entries(source)) {
        let entry = target[key];
        if (!entry) {
            entry = {
                bucket: emptyUsageBucket(),
                cwd: accumulator.cwd,
                byRole: {},
                byModel: {},
                skillUses: 0,
                bySkill: new Map()
            };
            target[key] = entry;
        } else if (!entry.cwd && accumulator.cwd) {
            entry.cwd = accumulator.cwd;
        }
        mergeUsageBucketInto(entry.bucket, accumulator.bucket);
        mergeUsageBucketMapInto(entry.byRole, accumulator.byRole);
        mergeUsageBucketMapInto(entry.byModel, accumulator.byModel);
        entry.skillUses += accumulator.skillUses;
        for (const [skill, count] of accumulator.bySkill) {
            entry.bySkill.set(skill, (entry.bySkill.get(skill) ?? 0) + count);
        }
    }
}

function createWorkspaceBucket(cwd: string | null): WorkspaceUsageBucket {
    return {
        ...emptyUsageBucket(),
        cwd,
        skillUses: 0,
        byRole: {},
        byModel: {},
        byProvider: {},
        skills: new Map(),
        skillsCapable: false
    };
}

function normalizeWorkspaceBucket(bucket: WorkspaceUsageBucket, cwd: string | null): WorkspaceUsageBucket {
    if (cwd && !bucket.cwd) bucket.cwd = cwd;
    if (!bucket.skills) bucket.skills = new Map();
    if (typeof bucket.skillUses !== "number") bucket.skillUses = 0;
    if (typeof bucket.skillsCapable !== "boolean") bucket.skillsCapable = false;
    return bucket;
}

export function workspaceBucket(collection: Record<string, WorkspaceUsageBucket>, key: string, cwd: string | null = null): WorkspaceUsageBucket {
    const existing = collection[key];
    const bucket = existing === undefined ? createWorkspaceBucket(cwd) : existing;
    if (existing === undefined) collection[key] = bucket;
    return normalizeWorkspaceBucket(bucket, cwd);
}

export function workspaceSkillBucket(wsBucket: WorkspaceUsageBucket, skillName: string): WorkspaceSkill {
    if (!wsBucket.skills) wsBucket.skills = new Map();
    if (!wsBucket.skills.has(skillName)) {
        wsBucket.skills.set(skillName, {
            skill: skillName,
            total: 0,
            uses: 0,
            errors: 0,
            byStatus: {},
            byInvokeType: {},
            byAgentKind: {},
            byModel: {},
            byPlugin: {}
        });
    }
    return wsBucket.skills.get(skillName)!;
}

export function workspaceDimensionBuckets(
    bucket: WorkspaceUsageBucket,
    { role, provider, model }: { role?: string | null; provider: string; model: string }
): UsageBucket[] {
    return [
        usageBucket(bucket.byRole, role || "unattributed"),
        usageBucket(bucket.byModel, `${provider}/${model}`),
        usageBucket(bucket.byProvider, provider)
    ];
}

/**
Whether a live agent belongs to the bucket `key` of `dimension`.
*/
export function doesMatchProjectedAgent(agent: ProjectedAgent, dimension: string, key: string, extraFilter: Record<string, unknown> = {}): boolean {
    if (extraFilter.workspace !== undefined) {
        const wsTarget = extraFilter.workspace ?? UNATTRIBUTED_DIMENSION;
        const wsAgent = agent.workspace ?? UNATTRIBUTED_DIMENSION;
        if (wsAgent !== wsTarget) return false;
    }
    return projectedAgentDimensionKey(agent, dimension) === key;
}

/**
Dimension key a live agent contributes to, or `null` when the agent carries
no value for that dimension. An agent without a provider contributes to no
provider bucket, and an agent without a provider or a model contributes to no
model bucket; the remaining dimensions fall back to the unattributed key.
*/
function projectedAgentDimensionKey(agent: ProjectedAgent, dimension: string): string | null {
    if (dimension === "role") return agent.role ?? UNATTRIBUTED_DIMENSION;
    if (dimension === "origin") return agent.origin ?? UNATTRIBUTED_DIMENSION;
    if (dimension === "provider") return agent.provider || null;
    if (dimension === "model") {
        if (!agent.provider || !agent.model) return null;
        return agent.model.startsWith(`${agent.provider}/`) ? agent.model : `${agent.provider}/${agent.model}`;
    }
    if (dimension === "workspace") return agent.workspace ?? UNATTRIBUTED_DIMENSION;
    return null;
}

/**
Live agents per dimension key, counted in one pass over the agents.

Counting the keys once keeps the snapshot linear in the number of live agents;
re-scanning the live-agent list for every bucket key made it quadratic.
*/
function liveAgentDimensionCounts(
    agents: readonly ProjectedAgent[],
    dimension: string,
    extraFilter: Record<string, unknown> = {}
): Map<string, number> {
    const counts = new Map<string, number>();
    for (const agent of agents) {
        // A live agent belongs to exactly one bucket per dimension: the one
        // named after the agent itself. The matcher confirms that reading and
        // applies the workspace filter.
        const key = projectedAgentDimensionKey(agent, dimension);
        if (key === null || !doesMatchProjectedAgent(agent, dimension, key, extraFilter)) continue;
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
}

/**
Live agents grouped by workspace key, so every workspace bucket reads its own
agents instead of re-scanning the whole live-agent list.
*/
function groupLiveAgentsByWorkspace(projection: LiveAgentsProjection): Map<string, ProjectedAgent[]> {
    const groups = new Map<string, ProjectedAgent[]>();
    for (const agent of projection.allLiveAgents) {
        const key = agent.workspace ?? UNATTRIBUTED_DIMENSION;
        const group = groups.get(key);
        if (group) group.push(agent);
        else groups.set(key, [agent]);
    }
    return groups;
}

function usageSnapshotFromCounts(
    collection: Record<string, UsageBucket> | undefined,
    dimension: string,
    counts: Map<string, number>
): Record<string, UsageBucket & { active: number; averageDurationMs: number }> {
    const result: Record<string, UsageBucket & { active: number; averageDurationMs: number }> = {};
    const buckets = Object.entries(collection ?? {});
    for (const [key, bucket] of buckets) {
        if (key === UNATTRIBUTED_DIMENSION && (dimension === "provider" || dimension === "model")) continue;
        result[key] = {
            ...bucket,
            active: counts.get(key) ?? 0,
            averageDurationMs: bucket.successes + bucket.failures > 0 ? Math.round(bucket.durationMs / (bucket.successes + bucket.failures)) : 0
        };
    }
    // The role dimension always reports the orchestrator, even when no
    // orchestrator is live at the moment.
    if (dimension === "role" && !Object.hasOwn(result, "orchestrator")) {
        result.orchestrator = { ...emptyUsageBucket(), active: counts.get("orchestrator") ?? 0, averageDurationMs: 0 };
    }
    // Live keys the telemetry collection does not know yet still belong in the
    // snapshot.
    const liveEntries = [...counts];
    for (const [key, active] of liveEntries) {
        if (Object.hasOwn(result, key)) continue;
        result[key] = { ...emptyUsageBucket(), active, averageDurationMs: 0 };
    }
    return result;
}

export function usageSnapshot(
    collection: Record<string, UsageBucket> | undefined,
    dimension: string,
    projection: LiveAgentsProjection,
    extraFilter: Record<string, unknown> = {}
): Record<string, UsageBucket & { active: number; averageDurationMs: number }> {
    return usageSnapshotFromCounts(collection, dimension, liveAgentDimensionCounts(projection.allLiveAgents, dimension, extraFilter));
}

function withoutActive(bucket: UsageBucket): Omit<UsageBucket, "active"> {
    const { active: _active, ...copy } = bucket;
    return copy;
}

function withoutWorkspaceTransientFields(bucket: WorkspaceUsageBucket): Omit<WorkspaceUsageBucket, "active" | "skills"> {
    const { active: _active, skills: _skills, ...copy } = bucket;
    return copy;
}

export class UsageTracker {
    // Ephemeral per-agent (per-thread) cumulative usage, keyed by subject.
    // Not part of usageTelemetry, never persisted, and pruned to the live
    // subject set whenever activeUsageSnapshot() is called.
    private readonly activeUsageBySubject: Map<string, SubjectUsageAccumulator>;

    // First observed client surface per validated session ID. Bounded, oldest first.
    private readonly sessionClientSurfaces: Map<string, ClientSurface>;

    // Recent skill-read identities, oldest first, so a retried post is one read.
    private readonly skillReadIds = new Set<string>();

    readonly roleNames: readonly string[];

    activityTracker: AgentActivityTracker | null;

    readonly usageTelemetry: UsageTelemetryState;

    readonly inFlightUsage: Map<string, { startedAt: number; buckets: UsageBucket[] }>;

    readonly workspaceIdRegistry: Map<string, string>;

    readonly workspaceIdConflicts: Set<string>;

    readonly attributionDiagnostics: AttributionDiagnostics;

    constructor(options: UsageTrackerOptions = {}) {
        this.roleNames = options.roleNames ?? declaredDelegatedRoleNames();
        this.activityTracker = options.activityTracker ?? null;
        this.usageTelemetry = {
            totals: emptyUsageBucket(),
            byRole: Object.fromEntries(this.roleNames.map((role) => [role, emptyUsageBucket()])),
            byModel: {},
            byOrigin: {},
            byWorkspace: {}
        };
        this.inFlightUsage = new Map();
        this.activeUsageBySubject = new Map();
        this.sessionClientSurfaces = new Map();
        this.workspaceIdRegistry = new Map();
        this.workspaceIdConflicts = new Set();
        this.attributionDiagnostics = {
            total: 0,
            attributed: 0,
            unattributed: 0,
            byReason: {
                missing_workspace: 0,
                unknown_workspace_id: 0
            },
            unknownWorkspaceIds: new Set()
        };
    }

    private collectUsageBuckets({
        role,
        provider,
        model,
        workspace,
        origin: originOverride,
        subject = null
    }: {
        role: RecordUsageEventParameters["role"];
        provider: RecordUsageEventParameters["provider"];
        model: RecordUsageEventParameters["model"];
        workspace: RecordUsageEventParameters["workspace"];
        origin: RecordUsageEventParameters["origin"];
        subject?: RecordUsageEventParameters["subject"];
    }): UsageBucket[] {
        const workspaceContext = typeof workspace === "string" ? { key: workspace, cwd: null } : workspace;
        const origin = originOverride ?? usageOrigin(role);
        const roleKey = role ?? (origin === "orchestrator" ? "orchestrator" : "unattributed");
        const modelKey = `${provider}/${model}`;
        const buckets: UsageBucket[] = [
            this.usageTelemetry.totals,
            usageBucket(this.usageTelemetry.byRole, roleKey),
            usageBucket(this.usageTelemetry.byModel, modelKey),
            usageBucket(this.usageTelemetry.byOrigin, origin)
        ];
        if (subject) {
            const activeSnapshot = this.subjectUsageSnapshot(subject);
            buckets.push(
                activeSnapshot.totals,
                usageBucket(activeSnapshot.byRole, roleKey),
                usageBucket(activeSnapshot.byModel, modelKey),
                usageBucket(activeSnapshot.byOrigin, origin)
            );
            if (workspaceContext?.key) {
                const workspaceAccumulator = this.subjectWorkspaceAccumulator(activeSnapshot, workspaceContext.key, workspaceContext.cwd ?? null);
                buckets.push(
                    workspaceAccumulator.bucket,
                    usageBucket(workspaceAccumulator.byRole, roleKey),
                    usageBucket(workspaceAccumulator.byModel, modelKey)
                );
            }
        }
        if (!workspaceContext?.key) return buckets;
        if (workspaceContext.workspace_id) {
            this.registerWorkspaceId(workspaceContext.workspace_id, workspaceContext.key);
        }
        const workspaceUsage = workspaceBucket(this.usageTelemetry.byWorkspace, workspaceContext.key, workspaceContext.cwd);
        buckets.push(
            workspaceUsage,
            ...workspaceDimensionBuckets(workspaceUsage, {
                role: role ?? (origin === "orchestrator" ? "orchestrator" : null),
                provider,
                model
            })
        );
        return buckets;
    }

    private subjectUsageSnapshot(subject: string): SubjectUsageAccumulator {
        let snapshot = this.activeUsageBySubject.get(subject);
        if (snapshot) {
            // Keep recently active subjects at the end of the bounded map so that
            // older inactive identities are the first to leave if no status polls
            // are available to prune them.
            this.activeUsageBySubject.delete(subject);
        } else {
            while (this.activeUsageBySubject.size >= MAX_ACTIVE_USAGE_SUBJECTS) {
                const oldest = this.activeUsageBySubject.keys().next().value;
                if (oldest === undefined) break;
                this.activeUsageBySubject.delete(oldest);
            }
            snapshot = {
                totals: emptyUsageBucket(),
                byRole: {},
                byModel: {},
                byOrigin: {},
                byWorkspace: {},
                skillUses: 0,
                bySkill: new Map()
            };
        }
        this.activeUsageBySubject.set(subject, snapshot);
        return snapshot;
    }

    private subjectWorkspaceAccumulator(snapshot: SubjectUsageAccumulator, key: string, cwd: string | null): SubjectWorkspaceAccumulator {
        let workspaceAccumulator = snapshot.byWorkspace[key];
        if (!workspaceAccumulator) {
            workspaceAccumulator = {
                bucket: emptyUsageBucket(),
                cwd,
                byRole: {},
                byModel: {},
                skillUses: 0,
                bySkill: new Map()
            };
            snapshot.byWorkspace[key] = workspaceAccumulator;
        } else if (cwd && !workspaceAccumulator.cwd) {
            workspaceAccumulator.cwd = cwd;
        }
        return workspaceAccumulator;
    }

    private recordSelectedPhase(key: string, buckets: UsageBucket[], timestamp: string): void {
        this.inFlightUsage.set(key, { startedAt: Date.now(), buckets });
        for (const bucket of buckets) {
            bucket.attempts += 1;
            bucket.lastUsedAt = timestamp;
        }
    }

    private recordSkippedPhase(buckets: UsageBucket[]): void {
        for (const bucket of buckets) bucket.skipped += 1;
    }

    private recordResultPhase({
        key,
        buckets,
        outcome,
        elapsedMs,
        toolCalls,
        timestamp,
        failureClass,
        status
    }: {
        key: string;
        buckets: UsageBucket[];
        outcome: RecordUsageEventParameters["outcome"];
        elapsedMs: RecordUsageEventParameters["elapsedMs"];
        toolCalls: number;
        timestamp: string;
        failureClass: RecordUsageEventParameters["failureClass"];
        status: RecordUsageEventParameters["status"];
    }): void {
        const active = this.inFlightUsage.get(key);
        const duration = this.resolveUsageDuration(elapsedMs, active);
        const resultBuckets = active?.buckets ?? buckets;
        for (const bucket of resultBuckets) {
            this.applyUsageResultToBucket({
                bucket,
                outcome,
                duration,
                toolCalls,
                timestamp,
                failureClass,
                status
            });
        }
        this.inFlightUsage.delete(key);
    }

    private resolveUsageDuration(
        elapsedMs: RecordUsageEventParameters["elapsedMs"],
        active: { startedAt: number; buckets: UsageBucket[] } | undefined
    ): number {
        if (Number.isFinite(elapsedMs)) {
            return Math.max(0, elapsedMs!);
        }
        if (!active) return 0;
        return Math.max(0, Date.now() - active.startedAt);
    }

    private applyUsageResultToBucket({
        bucket,
        outcome,
        duration,
        toolCalls,
        timestamp,
        failureClass,
        status
    }: {
        bucket: UsageBucket;
        outcome: RecordUsageEventParameters["outcome"];
        duration: number;
        toolCalls: number;
        timestamp: string;
        failureClass: RecordUsageEventParameters["failureClass"];
        status: RecordUsageEventParameters["status"];
    }): void {
        if (outcome === "success") bucket.successes += 1;
        else bucket.failures += 1;
        bucket.durationMs += duration;
        bucket.maxDurationMs = Math.max(bucket.maxDurationMs, duration);
        bucket.toolCalls += Number.isSafeInteger(toolCalls) && toolCalls > 0 ? toolCalls : 0;
        if (outcome !== "success") {
            bucket.lastFailure = {
                timestamp,
                ...(failureClass !== undefined && { class: failureClass }),
                ...(status !== undefined && { status })
            };
        }
    }

    /**
  Adds an unresolvable workspace id to the bounded diagnostic ring.
  
  The ring is a sample of the ids the router could not attribute, kept here
  rather than exposed as `attributionDiagnostics.unknownWorkspaceIds` so that
  the bound and the insertion policy have one owner. A caller observing the
  id must not have to know how many are retained to add one correctly.
  */
    private rememberUnknownWorkspaceId(id: string): void {
        rememberRecentId(this.attributionDiagnostics.unknownWorkspaceIds, id, MAX_UNKNOWN_WORKSPACE_IDS);
    }

    setActivityTracker(tracker: AgentActivityTracker): void {
        this.activityTracker = tracker;
    }

    /**
  Record the client surface a session was started from. First observed wins:
  later requests for the same session never overwrite the recorded surface.
  */
    noteSessionClientSurface(sessionId: string | null | undefined, clientSurface: ClientSurface | null | undefined): void {
        const validSessionId = safeAutoDevelopmentSessionId(sessionId);
        if (!validSessionId || !isClientSurface(clientSurface) || this.sessionClientSurfaces.has(validSessionId)) return;
        this.sessionClientSurfaces.set(validSessionId, clientSurface);
        while (this.sessionClientSurfaces.size > 4096) {
            const oldest = this.sessionClientSurfaces.keys().next().value;
            if (oldest === undefined) break;
            this.sessionClientSurfaces.delete(oldest);
        }
    }

    /**
  Return the first observed client surface for a session, or null.
  */
    sessionClientSurface(sessionId: string | null | undefined): ClientSurface | null {
        const validSessionId = safeAutoDevelopmentSessionId(sessionId);
        if (!validSessionId) return null;
        return this.sessionClientSurfaces.get(validSessionId) ?? null;
    }

    /**
  Project live session identities from the activity tracker, attaching each
  session's first observed client surface (or null when absent).
  */
    listLiveSessions(now: number = Date.now(), tracker?: AgentActivityTracker): ControlApiLiveSessions | null {
        const activityTracker = tracker ?? this.activityTracker;
        if (!activityTracker) return null;
        const projection = activityTracker.listLiveSessions(now);
        return {
            ...projection,
            identitiesObserved: projection.identitiesObserved.map((identity) => ({
                ...identity,
                clientSurface: identity.clientSurface ?? this.sessionClientSurface(identity.sessionId)
            }))
        };
    }

    usageBucket(collection: Record<string, UsageBucket>, key: string): UsageBucket {
        return usageBucket(collection, key);
    }

    workspaceBucket(
        collectionOrKey: Record<string, WorkspaceUsageBucket> | string,
        keyOrCwd?: string | null,
        cwd: string | null = null
    ): WorkspaceUsageBucket {
        if (typeof collectionOrKey === "string") {
            return workspaceBucket(this.usageTelemetry.byWorkspace, collectionOrKey, keyOrCwd ?? null);
        }
        return workspaceBucket(collectionOrKey, keyOrCwd!, cwd);
    }

    workspaceSkillBucket(wsBucket: WorkspaceUsageBucket, skillName: string): WorkspaceSkill {
        return workspaceSkillBucket(wsBucket, skillName);
    }

    registerWorkspaceId(workspaceId: unknown, workspaceKey: unknown): boolean {
        if (typeof workspaceKey !== "string" || typeof workspaceId !== "string" || !workspaceId.trim() || !workspaceKey.trim()) {
            return false;
        }
        const id = safeWorkspaceId(workspaceId);
        const key = workspaceKey.trim();
        const existing = this.workspaceIdRegistry.get(id);
        if (this.workspaceIdConflicts.has(id)) return false;
        if (existing && existing !== key) {
            this.workspaceIdRegistry.delete(id);
            this.workspaceIdConflicts.add(id);
            return false;
        }
        this.workspaceIdRegistry.set(id, key);
        return true;
    }

    attributionDiagnosticsStatus(): AttributionDiagnosticsStatus {
        return {
            total: this.attributionDiagnostics.total,
            attributed: this.attributionDiagnostics.attributed,
            unattributed: this.attributionDiagnostics.unattributed,
            byReason: { ...this.attributionDiagnostics.byReason },
            unknownWorkspaceIds: [...this.attributionDiagnostics.unknownWorkspaceIds]
        };
    }

    resetAttributionDiagnostics(): void {
        this.attributionDiagnostics.total = 0;
        this.attributionDiagnostics.attributed = 0;
        this.attributionDiagnostics.unattributed = 0;
        this.attributionDiagnostics.byReason = {
            missing_workspace: 0,
            unknown_workspace_id: 0
        };
        this.attributionDiagnostics.unknownWorkspaceIds.clear();
    }

    /**
  Records one attribution decision.
  
  The counters are the whole point of the record: an observation the router
  could not attribute is counted once as unattributed and once under the
  reason it could not, so the reasons account for every unattributed
  observation. A diagnostic whose reasons disagree with its totals is worse
  than no diagnostic.
  */
    recordAttributionDiagnostic(decision: AttributionDecision): void {
        this.attributionDiagnostics.total += 1;
        if (decision.attributed) {
            this.attributionDiagnostics.attributed += 1;
            return;
        }
        this.attributionDiagnostics.unattributed += 1;
        this.attributionDiagnostics.byReason[decision.reason] += 1;
        if (decision.reason === "unknown_workspace_id") {
            this.rememberUnknownWorkspaceId(decision.unknownWorkspaceId);
        }
    }

    recordUsageEvent({
        phase,
        requestId,
        role,
        provider,
        model,
        workspace = null,
        outcome,
        failureClass = null,
        status = null,
        elapsedMs,
        toolCalls = 0,
        timestamp,
        origin: originOverride = null,
        subject = null
    }: RecordUsageEventParameters): void {
        const buckets = this.collectUsageBuckets({
            role,
            provider,
            model,
            workspace,
            origin: originOverride,
            subject
        });
        const key = usageKey(requestId, provider, model);
        if (phase === "selected") {
            this.recordSelectedPhase(key, buckets, timestamp);
            return;
        }
        if (phase === "skipped") {
            this.recordSkippedPhase(buckets);
            return;
        }
        if (phase !== "result") return;
        this.recordResultPhase({
            key,
            buckets,
            outcome,
            elapsedMs,
            toolCalls,
            timestamp,
            failureClass,
            status
        });
    }

    /**
  Add a confirmed skill use to the exact live thread/workspace projection.
  */
    recordAgentSkillUse(subject: unknown, workspace: unknown, skill: unknown, count: number = 1): void {
        if (
            typeof subject !== "string" ||
            typeof skill !== "string" ||
            subject === UNATTRIBUTED_DIMENSION ||
            !subject.trim() ||
            !skill.trim() ||
            !Number.isFinite(count) ||
            count <= 0
        ) {
            return;
        }
        const snapshot = this.subjectUsageSnapshot(subject.trim());
        const skillName = safeMetricLabel(skill, "unknown");
        snapshot.skillUses += count;
        snapshot.bySkill.set(skillName, (snapshot.bySkill.get(skillName) ?? 0) + count);
        if (workspace === UNATTRIBUTED_DIMENSION || typeof workspace !== "string" || !workspace.trim()) {
            return;
        }
        const row = this.subjectWorkspaceAccumulator(snapshot, workspace.trim(), null);
        row.skillUses += count;
        row.bySkill.set(skillName, (row.bySkill.get(skillName) ?? 0) + count);
    }

    resetUsageTelemetry(): void {
        this.usageTelemetry.totals = emptyUsageBucket();
        this.usageTelemetry.byRole = Object.fromEntries(this.roleNames.map((role) => [role, emptyUsageBucket()]));
        this.usageTelemetry.byModel = {};
        this.usageTelemetry.byOrigin = {};
        this.usageTelemetry.byWorkspace = {};
        this.inFlightUsage.clear();
        this.activeUsageBySubject.clear();
        this.sessionClientSurfaces.clear();
        this.workspaceIdRegistry.clear();
        this.workspaceIdConflicts.clear();
        this.skillReadIds.clear();
        this.resetAttributionDiagnostics();
    }

    /**
  Count one observed `SKILL.md` read (a hook's or the MCP gateway's) under its
  workspace: a use, or a skill error when the read failed.

  The read's identity is stable per turn (or call) and skill, so a retried
  post is the same read and is not counted again. A read whose session reported no
  workspace is counted as an unattributed observation rather than assigned to
  one. Returns whether the read was new.
  */
    recordSkillRead(read: { eventId: string; skill: string; outcome: "read" | "error"; workspace: string | null }): boolean {
        if (this.skillReadIds.has(read.eventId)) return false;
        this.skillReadIds.add(read.eventId);
        if (this.skillReadIds.size > MAX_REMEMBERED_SKILL_READS) {
            const [oldest] = this.skillReadIds;
            if (oldest !== undefined) this.skillReadIds.delete(oldest);
        }
        if (read.workspace === null) {
            this.recordAttributionDiagnostic({
                attributed: false,
                reason: "missing_workspace"
            });
            return true;
        }
        this.recordAttributionDiagnostic({ attributed: true });
        const bucket = this.workspaceBucket(this.usageTelemetry.byWorkspace, safePrivacyWorkspace(read.workspace));
        bucket.skillsCapable = true;
        const skill = workspaceSkillBucket(bucket, safeMetricLabel(read.skill, "unknown"));
        // A failed read delivered no skill, so it is a skill error, not a use.
        if (read.outcome === "error") {
            skill.errors += 1;
            return true;
        }
        bucket.skillUses += 1;
        skill.uses += 1;
        return true;
    }

    /**
  Returns a merged route/skill usage projection for the currently live
  `subjects` (router thread identities). This ephemeral view survives
  eviction from global event rings while an agent remains live; it is never
  persisted and does not affect All/lifetime usage or wall-clock lookbacks.
  Any tracked subject not present in `subjects` is pruned as part of this
  call.
  */
    activeUsageSnapshot(subjects: readonly string[]): UsageActiveSnapshot {
        const live = new Set(subjects.flatMap((subject) => [subject, safeAgentIdentity(subject)]));
        for (const key of this.activeUsageBySubject.keys()) {
            if (!live.has(key)) this.activeUsageBySubject.delete(key);
        }
        const combined: SubjectUsageAccumulator = {
            totals: emptyUsageBucket(),
            byRole: {},
            byModel: {},
            byOrigin: {},
            byWorkspace: {},
            skillUses: 0,
            bySkill: new Map()
        };
        for (const subject of live) {
            const snapshot = this.activeUsageBySubject.get(subject);
            if (!snapshot) continue;
            mergeUsageBucketInto(combined.totals, snapshot.totals);
            mergeUsageBucketMapInto(combined.byRole, snapshot.byRole);
            mergeUsageBucketMapInto(combined.byModel, snapshot.byModel);
            mergeUsageBucketMapInto(combined.byOrigin, snapshot.byOrigin);
            mergeSubjectWorkspaceInto(combined.byWorkspace, snapshot.byWorkspace);
            combined.skillUses += snapshot.skillUses;
            for (const [skill, count] of snapshot.bySkill) {
                combined.bySkill.set(skill, (combined.bySkill.get(skill) ?? 0) + count);
            }
        }
        return {
            totals: withAverageDuration(combined.totals),
            byRole: Object.fromEntries(Object.entries(combined.byRole).map(([key, bucket]) => [key, withAverageDuration(bucket)])),
            byModel: Object.fromEntries(Object.entries(combined.byModel).map(([key, bucket]) => [key, withAverageDuration(bucket)])),
            byOrigin: Object.fromEntries(Object.entries(combined.byOrigin).map(([key, bucket]) => [key, withAverageDuration(bucket)])),
            byWorkspace: Object.fromEntries(
                Object.entries(combined.byWorkspace).map(([key, accumulator]) => [
                    key,
                    {
                        ...withAverageDuration(accumulator.bucket),
                        cwd: accumulator.cwd,
                        byRole: Object.fromEntries(
                            Object.entries(accumulator.byRole).map(([roleKey, bucket]) => [roleKey, withAverageDuration(bucket)])
                        ),
                        byModel: Object.fromEntries(
                            Object.entries(accumulator.byModel).map(([modelKey, bucket]) => [modelKey, withAverageDuration(bucket)])
                        ),
                        skillUses: accumulator.skillUses,
                        bySkill: Array.from(accumulator.bySkill, ([skill, count]) => ({
                            skill,
                            count
                        })).sort((a, b) => STRING_COLLATOR.compare(a.skill, b.skill))
                    }
                ])
            ),
            skillUses: combined.skillUses,
            bySkill: Array.from(combined.bySkill, ([skill, count]) => ({
                skill,
                count
            })).sort((a, b) => STRING_COLLATOR.compare(a.skill, b.skill))
        };
    }

    projectLiveAgents(at: number = Date.now(), tracker?: AgentActivityTracker): LiveAgentsProjection {
        const activityTracker = tracker ?? this.activityTracker;
        const directAgents: LiveAgentActivity[] = activityTracker
            ? activityTracker.listLive({}, at).map((activity) => {
                  // Per-session identity is reserved for the authenticated
                  // Control API projection. It must not leak into generic usage/live
                  // agent projections that feed counters, metrics, or status views.
                  const projection = { ...activity };
                  delete projection.sessionId;
                  return projection;
              })
            : [];

        const allLiveAgents: ProjectedAgent[] = directAgents.map((a) => ({
            ...a,
            origin: a.origin ?? usageOrigin(a.role)
        }));

        const byProvider: Record<string, number> = {};
        const byModel: Record<string, number> = {};
        const byRole: Record<string, number> = {};
        const byOrigin: Record<string, number> = {};
        const byWorkspace: Record<string, number> = {};
        const byProviderRole: Record<string, Record<string, number>> = {};
        const byModelRole: Record<string, Record<string, number>> = {};
        const countRole = (counts: Record<string, Record<string, number>>, key: string, role: string): void => {
            const roles = (counts[key] ??= {});
            roles[role] = (roles[role] ?? 0) + 1;
        };

        for (const agent of allLiveAgents) {
            const rKey = agent.role ?? UNATTRIBUTED_DIMENSION;
            byRole[rKey] = (byRole[rKey] ?? 0) + 1;

            if (agent.provider) {
                const pKey = agent.provider;
                byProvider[pKey] = (byProvider[pKey] ?? 0) + 1;
                countRole(byProviderRole, pKey, rKey);
            }

            if (agent.provider && agent.model) {
                const mKey = agent.model.startsWith(`${agent.provider}/`) ? agent.model : `${agent.provider}/${agent.model}`;
                byModel[mKey] = (byModel[mKey] ?? 0) + 1;
                countRole(byModelRole, mKey, rKey);
            }

            const oKey = agent.origin ?? UNATTRIBUTED_DIMENSION;
            byOrigin[oKey] = (byOrigin[oKey] ?? 0) + 1;

            const wKey = agent.workspace ?? UNATTRIBUTED_DIMENSION;
            byWorkspace[wKey] = (byWorkspace[wKey] ?? 0) + 1;
        }

        return {
            at,
            directAgents,
            allLiveAgents,
            canonicalTotal: allLiveAgents.length,
            missingProvider: allLiveAgents.filter((agent) => !agent.provider).length,
            missingModel: allLiveAgents.filter((agent) => !agent.model).length,
            byProvider,
            byModel,
            byRole,
            byOrigin,
            byWorkspace,
            byProviderRole,
            byModelRole
        };
    }

    canonicalLiveAgentCount(at: number = Date.now(), tracker?: AgentActivityTracker): number {
        return this.projectLiveAgents(at, tracker).canonicalTotal;
    }

    countLiveAgentActivity(
        filter: Parameters<AgentActivityTracker["countLive"]>[0] = {},
        at: number = Date.now(),
        tracker?: AgentActivityTracker,
        exceptSubject: string | null = null
    ): number {
        return this.listLiveAgentActivity(filter, at, tracker).filter(({ subject }) => subject !== exceptSubject).length;
    }

    /**
  Every live agent-kind activity record matching the filter.
  */
    listLiveAgentActivity(
        filter: Parameters<AgentActivityTracker["listLive"]>[0] = {},
        at: number = Date.now(),
        tracker?: AgentActivityTracker
    ): ReturnType<AgentActivityTracker["listLive"]> {
        const activityTracker = tracker ?? this.activityTracker;
        if (!activityTracker) return [];
        return (AGENT_ACTIVITY_KINDS as readonly string[]).flatMap((kind) => activityTracker.listLive({ ...filter, kind }, at));
    }

    usageSnapshot(
        collection: Record<string, UsageBucket> | undefined,
        dimension: string,
        projection?: LiveAgentsProjection,
        extraFilter: Record<string, unknown> = {},
        tracker?: AgentActivityTracker
    ): Record<string, UsageBucket & { active: number; averageDurationMs: number }> {
        const proj = projection ?? this.projectLiveAgents(Date.now(), tracker);
        return usageSnapshot(collection, dimension, proj, extraFilter);
    }

    usageStatus(now: number = Date.now(), projection?: LiveAgentsProjection, tracker?: AgentActivityTracker): UsageStatus {
        const activityTracker = tracker ?? this.activityTracker;
        const proj = projection ?? this.projectLiveAgents(now, activityTracker ?? undefined);
        const at = proj.at;
        const rawActivity = activityTracker
            ? activityTracker.snapshot(at)
            : {
                  total: 0,
                  live: 0,
                  byKind: {},
                  byState: Object.fromEntries((AGENT_ACTIVITY_STATES as readonly string[]).map((s) => [s, 0])),
                  list: []
              };
        const byRole = usageSnapshot(this.usageTelemetry.byRole, "role", proj);
        const byModel = usageSnapshot(this.usageTelemetry.byModel, "model", proj);
        const byOrigin = usageSnapshot(this.usageTelemetry.byOrigin, "origin", proj);

        const activity = rawActivity;

        const workspaceKeys = new Set([
            ...Object.keys(this.usageTelemetry.byWorkspace),
            ...Object.keys(proj.byWorkspace).filter((k) => (proj.byWorkspace[k] ?? 0) > 0)
        ]);

        const agentsByWorkspace = groupLiveAgentsByWorkspace(proj);
        const byWorkspace = Object.fromEntries(
            Array.from(workspaceKeys, (key) => {
                const bucket: WorkspaceUsageBucket = this.usageTelemetry.byWorkspace[key] ?? {
                    ...emptyUsageBucket(),
                    cwd: null,
                    skillUses: 0,
                    byRole: {},
                    byModel: {},
                    byProvider: {},
                    skills: new Map(),
                    skillsCapable: false
                };
                const { skills, skillsCapable: _skillsCapable, ...publicBucket } = bucket;
                const isSkillsCapable = bucket.skillsCapable === true;
                const workspaceAgents = agentsByWorkspace.get(key) ?? [];
                return [
                    key,
                    {
                        ...publicBucket,
                        active: proj.byWorkspace[key] ?? 0,
                        averageDurationMs:
                            bucket.successes + bucket.failures > 0 ? Math.round(bucket.durationMs / (bucket.successes + bucket.failures)) : 0,
                        skillUses: bucket.skillUses ?? 0,
                        byRole: usageSnapshotFromCounts(bucket.byRole, "role", liveAgentDimensionCounts(workspaceAgents, "role")),
                        byModel: usageSnapshotFromCounts(bucket.byModel, "model", liveAgentDimensionCounts(workspaceAgents, "model")),
                        byProvider: usageSnapshotFromCounts(bucket.byProvider, "provider", liveAgentDimensionCounts(workspaceAgents, "provider")),
                        bySkill: isSkillsCapable ? formatWorkspaceSkills(skills) : null
                    }
                ];
            })
        );

        return {
            activity,
            totals: {
                ...this.usageTelemetry.totals,
                active: proj.canonicalTotal,
                averageDurationMs:
                    this.usageTelemetry.totals.successes + this.usageTelemetry.totals.failures > 0
                        ? Math.round(
                              this.usageTelemetry.totals.durationMs / (this.usageTelemetry.totals.successes + this.usageTelemetry.totals.failures)
                          )
                        : 0
            },
            byRole,
            byModel,
            byOrigin,
            byWorkspace
        };
    }

    usagePersistenceSnapshot(): UsagePersistenceSnapshot {
        return {
            schemaVersion: 8,
            totals: withoutActive(this.usageTelemetry.totals),
            byRole: Object.fromEntries(Object.entries(this.usageTelemetry.byRole).map(([key, bucket]) => [key, withoutActive(bucket)])),
            byModel: Object.fromEntries(Object.entries(this.usageTelemetry.byModel).map(([key, bucket]) => [key, withoutActive(bucket)])),
            byOrigin: Object.fromEntries(Object.entries(this.usageTelemetry.byOrigin).map(([key, bucket]) => [key, withoutActive(bucket)])),
            byWorkspace: Object.fromEntries(
                Object.entries(this.usageTelemetry.byWorkspace).map(([key, bucket]) => [
                    key,
                    {
                        ...withoutWorkspaceTransientFields(bucket),
                        skillUses: bucket.skillUses ?? 0,
                        byRole: Object.fromEntries(Object.entries(bucket.byRole).map(([name, value]) => [name, withoutActive(value)])),
                        byModel: Object.fromEntries(Object.entries(bucket.byModel).map(([name, value]) => [name, withoutActive(value)])),
                        byProvider: Object.fromEntries(Object.entries(bucket.byProvider).map(([name, value]) => [name, withoutActive(value)])),
                        bySkill: Array.from(bucket.skills?.values() ?? [], (s) => ({
                            ...s,
                            byStatus: { ...s.byStatus },
                            byInvokeType: { ...s.byInvokeType },
                            byAgentKind: { ...s.byAgentKind },
                            byModel: { ...s.byModel },
                            byPlugin: { ...s.byPlugin }
                        }))
                    }
                ])
            ),
            workspaceRegistry: this.workspaceIdRegistry.entries().toArray()
        };
    }

    restoreUsagePersistenceSnapshot(savedUsage: unknown): void {
        if (!isPlainRecord(savedUsage) || !isValidUsageSnapshot(savedUsage)) return;
        restoreWorkspaceRegistry(this, savedUsage);
        restoreUsageSections(this, savedUsage);
        restoreWorkspaceSnapshots(this, savedUsage);
        restoreUsageTotals(this, savedUsage);
    }
}

function isValidUsageSnapshot(saved: Record<string, unknown>): boolean {
    return saved.schemaVersion === 7 || saved.schemaVersion === 8;
}

function restoreWorkspaceRegistry(tracker: UsageTracker, saved: Record<string, unknown>): void {
    const registry = saved.workspaceRegistry;
    if (!isUnknownArray(registry)) return;
    for (const entry of registry) {
        if (!isUnknownArray(entry)) continue;
        const [id, key] = entry;
        if (typeof id === "string" && typeof key === "string") {
            tracker.registerWorkspaceId(id, key);
        }
    }
}

function restoreUsageSections(tracker: UsageTracker, saved: Record<string, unknown>): void {
    for (const section of ["byRole", "byModel", "byOrigin"] as const) {
        const values = saved[section];
        if (!isPlainRecord(values)) continue;
        for (const [key, value] of Object.entries(values)) {
            if (!isPlainRecord(value)) continue;
            restoreUsageBucket(usageBucket(tracker.usageTelemetry[section], key), value);
        }
    }
}

function restoreWorkspaceSnapshots(tracker: UsageTracker, saved: Record<string, unknown>): void {
    const workspaces = saved.byWorkspace;
    if (!isPlainRecord(workspaces)) return;
    for (const [key, value] of Object.entries(workspaces)) {
        if (!isPlainRecord(value)) continue;
        const workspace = workspaceBucket(tracker.usageTelemetry.byWorkspace, key, typeof value.cwd === "string" ? value.cwd : null);
        restoreUsageBucket(workspace, value);
        restoreWorkspaceCounters(workspace, value);
        restoreWorkspaceUsageDimensions(workspace, value);
    }
}

function restoreWorkspaceCounters(current: WorkspaceUsageBucket, saved: Record<string, unknown>): void {
    const skillUses = saved.skillUses;
    if (typeof skillUses === "number" && Number.isSafeInteger(skillUses) && skillUses >= 0) {
        current.skillUses = skillUses;
    }
    if (saved.skillsCapable === true) current.skillsCapable = true;
}

function restoreWorkspaceUsageDimensions(current: WorkspaceUsageBucket, saved: Record<string, unknown>): void {
    for (const section of ["byRole", "byModel", "byProvider"] as const) {
        const values = saved[section];
        if (!isPlainRecord(values)) continue;
        for (const [name, value] of Object.entries(values)) {
            if (!isPlainRecord(value)) continue;
            restoreUsageBucket(usageBucket(current[section], name), value);
        }
    }
    restoreWorkspaceSkills(current, saved);
}

function restoreWorkspaceSkills(current: WorkspaceUsageBucket, saved: Record<string, unknown>): void {
    const bySkill = saved.bySkill;
    if (!isUnknownArray(bySkill)) return;
    for (const skill of bySkill) {
        if (!isPlainRecord(skill) || typeof skill.skill !== "string") continue;
        const restored = {
            skill: safeMetricLabel(skill.skill),
            total: typeof skill.total === "number" && skill.total >= 0 ? skill.total : 0,
            uses: typeof skill.uses === "number" && skill.uses >= 0 ? skill.uses : 0,
            errors: typeof skill.errors === "number" && skill.errors >= 0 ? skill.errors : 0,
            byStatus: {},
            byInvokeType: {},
            byAgentKind: {},
            byModel: {},
            byPlugin: {}
        } as WorkspaceSkill;
        restoreSkillDimensions(restored, skill);
        current.skills.set(restored.skill, restored);
    }
}

function restoreSkillDimensions(restored: WorkspaceSkill, skill: Record<string, unknown>): void {
    for (const dict of ["byStatus", "byInvokeType", "byAgentKind", "byModel", "byPlugin"] as const) {
        const values = skill[dict];
        if (!isPlainRecord(values)) continue;
        for (const [key, count] of Object.entries(values)) if (typeof count === "number" && count >= 0) restored[dict][safeMetricLabel(key)] = count;
    }
}

function restoreUsageTotals(tracker: UsageTracker, saved: Record<string, unknown>): void {
    if (isPlainRecord(saved.totals)) restoreUsageBucket(tracker.usageTelemetry.totals, saved.totals);
}

const usageTrackerHolder: { tracker: UsageTracker } = { tracker: new UsageTracker() };

export function getDefaultUsageTracker(): UsageTracker {
    return usageTrackerHolder.tracker;
}

export function setDefaultUsageTracker(tracker: UsageTracker): void {
    usageTrackerHolder.tracker = tracker;
}

/*
 * The owner and the accessor that reaches it are the whole surface of this
 * module's capability.
 *
 * The module used to publish the tracker's state as five module-level
 * constants -- `usageTelemetry`, `inFlightUsage`, `workspaceIdRegistry`,
 * `workspaceIdConflicts` and `attributionDiagnostics` -- captured from the
 * tracker at load time, plus a free function for each of twelve of the
 * owner's methods, each forwarding to the instance the accessor returns.
 *
 * The constants were the sharper half of it: they held the *first* tracker's
 * state objects, so they would have kept serving the original tracker if the
 * default were ever replaced, while every forwarding function followed the
 * replacement. Two homes for one tracker's state, and the router clearing
 * `inFlightUsage` through the captured constant while it read everything else
 * through the forwarding functions.
 *
 * Nothing outside this module may read the tracker's state directly: the
 * owner publishes the accessors, and `tests/router/usage-tracker-ownership.test.ts`
 * holds the ownership rule.
 */
