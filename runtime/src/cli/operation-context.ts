import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

export interface OperationsCliContext {
    readonly environment: NodeJS.ProcessEnv;
    readonly operatorActor: string | null;
    readonly fullDiagnosticsAccess: boolean;
}

/**
Local CLI calls receive the same repository scope as the operations command.
Gateway calls keep their admitted environment and rely on gateway authorization.
*/
export function createOperationsCliContext(environment: NodeJS.ProcessEnv = process.env, workspace = process.cwd()): OperationsCliContext {
    const hasGatewayScope = [
        environment.AUTODEV_AGENT_ROLE,
        environment.AUTODEV_MCP_WORKSPACE,
        environment.AUTODEV_INTERNAL_REPO_ROOT,
        environment.AUTODEV_XACPX_COORDINATOR_SESSION
    ].some((value) => value !== undefined);
    if (hasGatewayScope) return { environment, operatorActor: null, fullDiagnosticsAccess: false };

    const operationsRoot = environment.AUTODEV_INTERNAL_REPO_ROOT ?? resolveRuntimeSourceRoot(import.meta.dirname, environment.AUTODEV_REPO_ROOT);
    return {
        environment: {
            ...environment,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: workspace,
            AUTODEV_INTERNAL_REPO_ROOT: operationsRoot,
            AUTODEV_XACPX_COORDINATOR_SESSION: `autodev-cli-${process.pid}`
        },
        operatorActor: "cli",
        fullDiagnosticsAccess: true
    };
}
