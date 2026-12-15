import { Cli } from "incur";

import { createAutoDevelopmentCli } from "../operations/autodev.ts";
import { createGatewayCli, createPlaytestCli, createQualifyCli } from "../operations/host/diagnostics.ts";
import { createInstallCli, createLeaseCli, createRouterCli, createXacpxRecoveryCli } from "../operations/host/lifecycle.ts";
import { createCheckCli, createConfigCli, createRenderCli, createRepositoryCli, createWorkspacesCli } from "../operations/host/setup.ts";
import { startRouterServer } from "../router/server-api.ts";
import { createOperationsCliContext } from "./operation-context.ts";
import { createRouterCommandBackend } from "./router.ts";

/**
Build the executable CLI from its Incur command groups.

Runtime operations keep their canonical tree, which is also mounted by the
MCP server and authenticated Control API. Local workflows use the same Incur
command model for argument parsing, validation, defaults, execution, and help;
their host-only groups are not mounted on the service transports.
*/
export function createAutoDevelopmentRootCli(environment: NodeJS.ProcessEnv = process.env, workspace = process.cwd()) {
    const context = createOperationsCliContext(environment, workspace);

    return Cli.create("autodev", {
        description: "AutoDev runtime operations and host workflows.",
        version: "1.0.0"
    })
        .command(createCheckCli())
        .command(createAutoDevelopmentCli(context))
        .command(createConfigCli())
        .command(createWorkspacesCli())
        .command(createRenderCli())
        .command(
            createRouterCli(
                createRouterCommandBackend(environment, () => {
                    startRouterServer();
                    return 0;
                })
            )
        )
        .command(createRepositoryCli())
        .command(createQualifyCli())
        .command(createPlaytestCli())
        .command(createInstallCli())
        .command(createLeaseCli())
        .command(createGatewayCli())
        .command(createXacpxRecoveryCli());
}
