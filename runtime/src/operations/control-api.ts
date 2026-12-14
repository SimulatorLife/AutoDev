import { createAutoDevelopmentCli, type AutoDevelopmentOperationsOptions } from "./autodev.ts";
import { createHostAdminOperationsCli } from "./host/index.ts";

export interface AutoDevelopmentControlCliOptions extends AutoDevelopmentOperationsOptions {
    readonly hostAdminMcp?: boolean;
}

/**
Compose the canonical service operations and host workflows for the authenticated
Control API. The same Incur host definitions generate HTTP and, for an admitted
host administrator, MCP tools.
*/
export function createAutoDevelopmentControlCli({ hostAdminMcp = false, ...operationsOptions }: AutoDevelopmentControlCliOptions = {}) {
    return createAutoDevelopmentCli(operationsOptions).command(createHostAdminOperationsCli({ mcpVisible: hostAdminMcp }));
}
