/**
The OTel resource attributes AutoDev attaches to its own telemetry.

Two attributes are carried: the workspace a turn belongs to and the role that
made it. Both come from a caller rather than from AutoDev, so both are
validated before they become metadata -- a workspace key that names a path or
a URL, and a role that names no actor at all, are dropped rather than
written out.

The role is bounded by the shared role vocabulary, so this module reads that
rule from the shared layer instead of keeping a copy of it: two copies of a
role rule are two answers to the same question.
*/

import path from "node:path";

import { safeAutoDevelopmentAgentRole } from "@simulatorlife/autodev-runtime/shared/execution-contract";

import { resolveWorkspaceIdentity, type WorkspaceIdentityOptions } from "../shared/resolve-workspace.ts";
import { OTEL_RESOURCE_ATTRIBUTES_ENV, safeAutoDevelopmentWorkspaceKey } from "./resource-context/index.ts";

const AUTODEV_WORKSPACE_ATTRIBUTE = "autodev.workspace";
const AUTODEV_AGENT_ROLE_ATTRIBUTE = "autodev.agent.role";

/**
Clone a child process environment and attach only validated per-request
AutoDev resource identity. Existing non-AutoDev resource attributes are
preserved; stale workspace/role values are replaced or removed so a reused
parent environment cannot misattribute a later turn.
*/
export function withAutoDevelopmentOtelResourceContext(environment: NodeJS.ProcessEnv, workspace: unknown, role: unknown): NodeJS.ProcessEnv {
    const additions = new Map<string, string>();
    const safeWorkspace = safeAutoDevelopmentWorkspaceKey(workspace);
    const safeRole = safeAutoDevelopmentAgentRole(role);
    if (safeWorkspace) additions.set(AUTODEV_WORKSPACE_ATTRIBUTE, safeWorkspace);
    if (safeRole) additions.set(AUTODEV_AGENT_ROLE_ATTRIBUTE, safeRole);

    const current = environment[OTEL_RESOURCE_ATTRIBUTES_ENV] ?? "";
    const reserved = new Set([AUTODEV_WORKSPACE_ATTRIBUTE, AUTODEV_AGENT_ROLE_ATTRIBUTE]);
    const preserved = current.split(",").filter((attribute) => {
        if (!attribute.trim()) return false;
        const separator = attribute.indexOf("=");
        if (separator === -1) return true;
        return !reserved.has(attribute.slice(0, separator).trim());
    });
    const next = [...preserved, ...Array.from(additions, ([key, value]) => `${key}=${encodeURIComponent(value)}`)].join(",");

    if (next === current) return environment;
    const result = { ...environment };
    if (next) result[OTEL_RESOURCE_ATTRIBUTES_ENV] = next;
    else delete result[OTEL_RESOURCE_ATTRIBUTES_ENV];
    return result;
}

/**
Return only validated AutoDev identity attributes for a child MCP process.
Other resource attributes can contain unrelated local configuration and are
intentionally not copied into the MCP server command configuration.
*/
export function validatedAutoDevelopmentOtelResourceAttributes(environment: NodeJS.ProcessEnv): string | null {
    const source = environment[OTEL_RESOURCE_ATTRIBUTES_ENV];
    if (!source) return null;

    const validators: Record<string, (value: string) => string | null> = {
        [AUTODEV_WORKSPACE_ATTRIBUTE]: safeAutoDevelopmentWorkspaceKey,
        [AUTODEV_AGENT_ROLE_ATTRIBUTE]: safeAutoDevelopmentAgentRole
    };
    const values = new Map<string, string | null>();
    for (const attribute of source.split(",")) {
        const separator = attribute.indexOf("=");
        if (separator <= 0) continue;
        const key = attribute.slice(0, separator).trim();
        const validate = validators[key];
        if (!validate) continue;
        let value: string | null;
        try {
            value = decodeURIComponent(attribute.slice(separator + 1).trim());
        } catch {
            value = null;
        }
        values.set(key, value === null ? null : validate(value));
    }

    return (
        [AUTODEV_WORKSPACE_ATTRIBUTE, AUTODEV_AGENT_ROLE_ATTRIBUTE]
            .flatMap((key) => {
                const value = values.get(key);
                return value ? `${key}=${encodeURIComponent(value)}` : [];
            })
            .join(",") || null
    );
}

/**
Return a validated canonical workspace ID, or a bounded repository label.
*/
export function workspaceTelemetryKey(workspacePath: string, options: WorkspaceIdentityOptions = {}): string | null {
    const identity = resolveWorkspaceIdentity(workspacePath, options);
    const canonicalKey = identity.workspaceId === null ? null : safeAutoDevelopmentWorkspaceKey(identity.workspaceId);
    if (canonicalKey) return canonicalKey;
    return safeAutoDevelopmentWorkspaceKey(path.basename(identity.repositoryRoot));
}
