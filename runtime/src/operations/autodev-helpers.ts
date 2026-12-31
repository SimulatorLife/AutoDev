/**
Shared Incur operation scope, actor authorization, error execution, and policy helpers
for AutoDev operations modules.
*/

import { realpathSync } from "node:fs";

import { asRecord } from "@simulatorlife/autodev-core";

import { errorMessage } from "../shared/error-message.ts";
import { ProviderRoutingMutationError } from "../shared/provider-routing-contract.ts";
import { AutoDevelopmentDiagnosticsError } from "./autodev-diagnostics.ts";

const ROLE_ENV = "AUTODEV_AGENT_ROLE";
const WORKSPACE_ENV = "AUTODEV_MCP_WORKSPACE";
const INTERNAL_REPOSITORY_ENV = "AUTODEV_INTERNAL_REPO_ROOT";
const COORDINATOR_ENV = "AUTODEV_XACPX_COORDINATOR_SESSION";

export const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
};

export const ROUTING_UPDATE_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
};

export const OPERATOR_MUTATION_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
};

export interface AutoDevelopmentMcpScope {
    readonly workspace: string;
    readonly coordinatorSession: string;
}

/**
The gateway supplies the role, active workspace and AutoDev checkout root.
This operation set has no authority when it is run outside that exact
repository scope.
*/
export function resolveAutoDevelopmentMcpScope(environment: NodeJS.ProcessEnv = process.env): AutoDevelopmentMcpScope {
    const role = environment[ROLE_ENV]?.trim().toLowerCase();
    if (role !== "orchestrator") throw new Error("The AutoDev MCP is available only to the orchestrator role.");
    const workspace = environment[WORKSPACE_ENV]?.trim();
    const repositoryRoot = environment[INTERNAL_REPOSITORY_ENV]?.trim();
    const coordinatorSession = environment[COORDINATOR_ENV]?.trim();
    if (!workspace || !repositoryRoot || !coordinatorSession) {
        throw new Error("The AutoDev MCP requires a gateway-admitted AutoDev repository coordinator scope.");
    }
    try {
        if (realpathSync(workspace) !== realpathSync(repositoryRoot)) {
            throw new Error("The AutoDev MCP is available only while the AutoDev repository is the active workspace.");
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("The AutoDev MCP")) throw error;
        throw new Error("The AutoDev MCP could not verify the active repository scope.", { cause: error });
    }
    return { workspace, coordinatorSession };
}

export function requireOperatorActor(operatorActor: string | null | undefined, message: string): string {
    const actor = operatorActor?.trim();
    if (!actor) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", message);
    }
    return actor;
}

/**
Records of every session, task and goal on this host belong to the operator.
A gateway scope admits a coordinator to its own work, so being the AutoDev
orchestrator is never enough to read them.
*/
export function requireHostRecordAccess(hasFullAccess: boolean): void {
    if (!hasFullAccess) refuseHostRecordAccess();
}

export function refuseHostRecordAccess(): never {
    throw new AutoDevelopmentDiagnosticsError(
        "autodev_control_api_forbidden",
        "Host-wide session diagnostics and records require explicitly authorized local CLI or authenticated Control API access."
    );
}

export function operationInputString(input: unknown, key: string): string | undefined {
    const value = asRecord(input)?.[key];
    return typeof value === "string" ? value : undefined;
}

export function operationInputEntryId(input: unknown): string | undefined {
    return operationInputString(asRecord(input)?.entry, "id");
}

export function doesOperationOwnMappedOutcome(
    status: number,
    errorCode: string | undefined,
    errorStatuses: Readonly<Record<string, number>>
): boolean {
    return status < 400 || (errorCode !== undefined && Object.hasOwn(errorStatuses, errorCode));
}

export interface OperationErrorContext {
    readonly error: (options: { readonly code: string; readonly message: string }) => never;
}

export async function execute<T>(context: OperationErrorContext, operation: () => Promise<T> | T): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        return context.error({
            code:
                error instanceof ProviderRoutingMutationError || error instanceof AutoDevelopmentDiagnosticsError
                    ? error.code
                    : "autodev_operation_failed",
            message: errorMessage(error)
        });
    }
}
