import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
    buildReconciliationView,
    CONTROL_API_AGENT_DETAIL_SCHEMA_ID,
    CONTROL_API_AGENTS_SCHEMA_ID,
    type ControlApiAgentDetailResponse,
    controlApiAgentDetailResponseSchema,
    type ControlApiAgentRecord,
    type ControlApiAgentsResponse,
    controlApiAgentsResponseSchema,
    providerHealthReadiness
} from "@simulatorlife/autodev-core";
import { boundReconciliationError } from "@simulatorlife/autodev-data";
import { parseRuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";

import { getDefaultExecutionContract, isExecutionContractObserved } from "../shared/execution-contract.ts";
import { findLatestAuditFor, historyForResource } from "./operation-audit.ts";
import { defaultCodexHomeForReconciliation, promptReconciliationView, rolePromptProjection } from "./prompt-catalog.ts";
import { controlApiProviderHealth } from "./provider-health.ts";

export const EXECUTION_CONTRACT_SOURCE = "execution-contract" as const;

/**
Historical audit resource identity for agent enablement evidence.
This is not an HTTP route.
*/
export const AGENT_ENABLEMENT_AUDIT_ACTION = "patch_agent_enablement";
export const AGENT_ENABLEMENT_AUDIT_RESOURCE = "/control/agents";
const AGENTS_COLLATOR = new Intl.Collator();

export function agentAuditResource(role: string): string {
    return `${AGENT_ENABLEMENT_AUDIT_RESOURCE}/${role}`;
}

export function agentEnablementRevision(role: string, alias: string, isEnabled: boolean, generation: number): string {
    return createHash("sha256")
        .update(
            JSON.stringify({
                kind: "agent-enable-v1",
                role,
                alias,
                isEnabled,
                generation
            })
        )
        .digest("hex");
}

export function agentEnablementView(role: string): ControlApiAgentRecord["enablement"] {
    const alias = ROUTING_POLICY.agentModelAlias(role);
    if (alias === null) {
        return {
            kind: "unavailable",
            enabled: null,
            mutable: false,
            reason: "This configured Agent has no matching AutoDev model-router alias, so Runtime cannot enforce its enablement."
        };
    }
    const enabled = ROUTING_POLICY.isAgentEnabled(role);
    const generation = ROUTING_POLICY.agentEnablementGeneration(role);
    if (enabled === null || generation === null) {
        return {
            kind: "unavailable",
            enabled: null,
            mutable: false,
            reason: "Runtime could not observe enablement for this AutoDev model-router alias."
        };
    }
    return {
        kind: "observed",
        enabled,
        mutable: true,
        revision: agentEnablementRevision(role, alias, enabled, generation)
    };
}

export function agentStatus(role: string, hasPrompt: boolean, allowedProviders: readonly string[]): ControlApiAgentRecord["status"] {
    if (!hasPrompt || allowedProviders.length === 0) {
        return "unavailable";
    }
    const enablement = agentEnablementView(role);
    if (enablement.kind === "unavailable" || !enablement.enabled) {
        return "unavailable";
    }
    const health = controlApiProviderHealth(Date.now());
    const eligibleProviders = allowedProviders.filter((provider) => {
        if (!ROUTING_POLICY.isProviderEnabled(provider)) return false;
        const route = ROUTES.find((entry) => entry.provider === provider);
        return route !== undefined && ROUTING_POLICY.routeCredentialAvailable(route);
    });
    if (eligibleProviders.length === 0) return "unavailable";

    const readiness = eligibleProviders.map((provider) => providerHealthReadiness(health?.[provider] ?? null));
    if (readiness.includes("ready")) return "ready";
    if (readiness.every((state) => state === "unavailable")) {
        return "unavailable";
    }
    return "configured";
}

export function agentConvergence(role: string, hasPrompt: boolean): ControlApiAgentRecord["convergence"] {
    const resource = agentAuditResource(role);
    const latest = findLatestAuditFor(resource);
    const alias = ROUTING_POLICY.agentModelAlias(role);
    if (!hasPrompt || alias === null) {
        return "error";
    }
    const enabled = ROUTING_POLICY.isAgentEnabled(role);
    if (enabled === null) {
        return "not-observed";
    }
    if (latest === null) {
        // No enablement change was ever applied, so the desired state is the
        // declared default -- every configured Agent is admitted unless it is
        // disabled -- and the router's live admission is read now to compare.
        // A router that disabled the role without a recorded change reads as
        // pending drift, never as converged.
        return buildReconciliationView({
            evidence: {
                desiredGeneration: "enabled=true",
                observedGeneration: `enabled=${enabled ? "true" : "false"}`,
                lastApplyAt: null,
                lastObservationAt: new Date().toISOString(),
                lastError: null
            },
            history: [],
            hasObservation: true
        }).status.convergence;
    }
    const observedGeneration = latest.observedGeneration === null ? null : `enabled=${enabled ? "true" : "false"}`;
    return buildReconciliationView({
        evidence: {
            desiredGeneration: latest.desiredGeneration,
            observedGeneration,
            lastApplyAt: latest.timestamp,
            lastObservationAt: observedGeneration === null ? null : latest.timestamp,
            lastError: boundReconciliationError(latest.reason)
        },
        history: historyForResource(resource),
        hasObservation: observedGeneration !== null
    }).status.convergence;
}

export function readAgentsCatalog(repositoryRoot: string): ControlApiAgentsResponse {
    const roles = getDefaultExecutionContract().roles ?? {};
    const names = Object.keys(roles).sort(AGENTS_COLLATOR.compare);
    const agents = names.map((role) => {
        const raw = roles[role] as Record<string, unknown> | undefined;
        const hasPrompt = existsSync(path.join(repositoryRoot, SUBAGENTS_SOURCE, role + ".md"));
        return { ...agentRecordView(role, raw, hasPrompt), hasPrompt };
    });
    const contractObserved = isExecutionContractObserved();
    return controlApiAgentsResponseSchema.parse({
        schema: CONTROL_API_AGENTS_SCHEMA_ID,
        source: EXECUTION_CONTRACT_SOURCE,
        readOnly: false,
        executionContractObserved: contractObserved,
        totalAgents: contractObserved ? agents.length : null,
        agents
    });
}

function agentRecordView(role: string, raw: Record<string, unknown> | undefined, hasPrompt: boolean): ControlApiAgentRecord {
    const isOrchestrator = role === "orchestrator";
    // Normalize a hand-edited kind to the contract's two supported values.
    const declaredKind = raw?.kind;
    const kind: ControlApiAgentRecord["kind"] =
        declaredKind === "orchestrator" || declaredKind === "leaf" ? declaredKind : isOrchestrator ? "orchestrator" : "leaf";
    const roleType = isOrchestrator ? "orchestrator" : "subagent";
    const allowedProviders = ROUTING_POLICY.providerIds().filter((provider) => ROUTING_POLICY.canProviderServeRole(provider, roleType));
    return {
        id: role,
        role,
        kind,
        readOnly: raw?.readOnly === true,
        configured: true,
        valid: hasPrompt && allowedProviders.length > 0,
        status: agentStatus(role, hasPrompt, allowedProviders),
        convergence: agentConvergence(role, hasPrompt),
        enablement: agentEnablementView(role),
        primaryModel: isOrchestrator ? "autodev/orchestrator" : "autodev/subagent",
        allowedProviders,
        mcps: Array.isArray(raw?.mcp) ? raw.mcp : [],
        skills: Array.isArray(raw?.skills) ? raw.skills : []
    };
}

interface RolePromptRead {
    readonly present: boolean;
    readonly content: string | null;
    readonly revision: string | null;
}

function readRolePrompt(role: string, promptPath: string): RolePromptRead {
    if (!existsSync(promptPath)) return { present: false, content: "", revision: null };
    let isRegularFile = false;
    try {
        isRegularFile = statSync(promptPath).isFile();
    } catch {
        // A path that could not be inspected is not a readable prompt.
    }
    if (!isRegularFile) return { present: true, content: null, revision: null };
    try {
        const content = parseRuleSyncSubagent(role, readFileSync(promptPath, "utf8")).prompt;
        return { present: true, content, revision: createHash("sha256").update(content, "utf8").digest("hex") };
    } catch {
        return { present: true, content: null, revision: null };
    }
}

export type AgentDetailReadResult =
    | { readonly status: "found"; readonly detail: ControlApiAgentDetailResponse }
    | { readonly status: "unknown" }
    | { readonly status: "unreadable"; readonly code: string; readonly message: string };

export function readAgentDetail(role: string, repositoryRoot: string, environment: NodeJS.ProcessEnv = process.env): AgentDetailReadResult {
    const roles = getDefaultExecutionContract().roles ?? {};
    const raw = roles[role] as Record<string, unknown> | undefined;
    if (!raw) {
        if (!isExecutionContractObserved()) {
            return {
                status: "unreadable",
                code: "autodev_control_api_execution_contract_not_observed",
                message: "The execution contract was not read, so the agent roles are not known."
            };
        }
        return { status: "unknown" };
    }

    const promptPath = path.join(repositoryRoot, SUBAGENTS_SOURCE, role + ".md");
    const rolePrompt = readRolePrompt(role, promptPath);
    const record = agentRecordView(role, raw, rolePrompt.present);
    const projectedRolePromptPath = rolePromptProjection(role, defaultCodexHomeForReconciliation(environment));
    return {
        status: "found",
        detail: controlApiAgentDetailResponseSchema.parse({
            ...record,
            schema: CONTROL_API_AGENT_DETAIL_SCHEMA_ID,
            promptPath: rolePrompt.present ? SUBAGENTS_SOURCE + "/" + role + ".md" : null,
            systemPrompt: rolePrompt.content,
            reconciliation: promptReconciliationView({
                name: role,
                projectedPath: projectedRolePromptPath,
                expectedRevision: rolePrompt.revision,
                canonicalBody: rolePrompt.content
            })
        })
    };
}
