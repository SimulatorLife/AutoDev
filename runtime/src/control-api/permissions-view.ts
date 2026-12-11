import path from "node:path";

import {
    CONTROL_API_PERMISSIONS_SCHEMA_ID,
    controlApiPermissionsResponseSchema,
    type ControlApiPermissionPolicy,
    type ControlApiPermissionsResponse
} from "@simulatorlife/autodev-core";
import { ConfigRepository, readAppliedPermissionPolicyFile, readPermissionPolicySource } from "@simulatorlife/autodev-data";

import { getDefaultExecutionContract, isExecutionContractObserved } from "../shared/execution-contract.ts";

const CODEX_USER_CONFIG_FILE = "config.toml";

function contractMcpTools(value: unknown): Record<string, readonly string[]> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return {};
    }
    const tools: Record<string, readonly string[]> = {};
    for (const [server, names] of Object.entries(value)) {
        if (Array.isArray(names) && names.every((name): name is string => typeof name === "string")) {
            tools[server] = names;
        }
    }
    return tools;
}

function permissionPolicyState(
    repositoryRoot: string,
    codexHome: string
): {
    readonly source: string;
    readonly revision: string | null;
    readonly sourceText: string | null;
    readonly policy: ControlApiPermissionPolicy | null;
    readonly policyStatus: "valid" | "invalid" | "unavailable";
    readonly policyReason: string | null;
    readonly appliedSource: string;
    readonly applied: ControlApiPermissionPolicy | null;
    readonly appliedRevision: string | null;
} {
    const repository = new ConfigRepository(repositoryRoot);
    const source = ".rulesync/permissions.jsonc";
    // Read the canonical source once so its text and parsed policy describe the same bytes.
    const canonical = readPermissionPolicySource(repository.permissionPolicyPath());
    const read = canonical.read;
    const appliedSource = path.join(codexHome, CODEX_USER_CONFIG_FILE);
    const appliedRead = readAppliedPermissionPolicyFile(appliedSource);
    return {
        source,
        revision: read.status === "unavailable" ? null : read.revision,
        sourceText: canonical.content,
        policy: read.status === "valid" ? read.policy : null,
        policyStatus: read.status,
        policyReason: read.status === "valid" ? null : read.reason,
        appliedSource,
        applied: appliedRead.status === "valid" ? appliedRead.policy : null,
        appliedRevision: appliedRead.status === "unavailable" ? null : appliedRead.revision
    };
}

/**
Read the canonical permission source, composed policy, and effective role
capability matrix for one admitted workspace and Codex home.
*/
export function readControlApiPermissionsView(repositoryRoot: string, codexHome: string): ControlApiPermissionsResponse {
    const roles = getDefaultExecutionContract().roles ?? {};
    const state = permissionPolicyState(repositoryRoot, codexHome);
    // The session's own sandbox is the policy the portable source declares, and it is the ceiling every role runs under.
    const rolePermissions: Record<string, ControlApiPermissionsResponse["rolePermissions"][string]> = {};
    for (const [role, raw] of Object.entries(roles)) {
        const entry = (raw ?? {}) as Record<string, unknown>;
        rolePermissions[role] = {
            readOnly: entry.readOnly === true,
            mcp: Array.isArray(entry.mcp) ? entry.mcp : [],
            mcpTools: contractMcpTools(entry.mcpTools),
            skills: Array.isArray(entry.skills) ? entry.skills : []
        };
    }
    return controlApiPermissionsResponseSchema.parse({
        schema: CONTROL_API_PERMISSIONS_SCHEMA_ID,
        source: state.source,
        readOnly: true,
        revision: state.revision,
        sourceText: state.sourceText,
        policy: state.policy,
        policyStatus: state.policyStatus,
        policyReason: state.policyReason,
        applied: state.applied,
        appliedSource: state.appliedSource,
        executionContractObserved: isExecutionContractObserved(),
        rolePermissions
    });
}
