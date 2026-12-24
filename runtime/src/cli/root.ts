import { Cli } from "incur";

type RootCli = ReturnType<typeof Cli.create>;
type RootCommandLoader = (root: RootCli, environment: NodeJS.ProcessEnv, workspace: string) => Promise<() => void>;

/**
The command group factories are imported only when the command is selected.
The object order remains the full root help order, and each loader returns a
mount action so parallel module loads cannot reorder the published command tree.
*/
const ROOT_COMMAND_LOADERS: Record<string, RootCommandLoader> = {
    check: async (root) => {
        const { createCheckCli } = await import("../operations/host/setup.ts");
        const group = createCheckCli();
        return () => {
            root.command(group);
        };
    },
    operations: async (root, environment, workspace) => {
        const [operations, context] = await Promise.all([import("../operations/autodev.ts"), import("./operation-context.ts")]);
        const group = operations.createAutoDevelopmentCli(context.createOperationsCliContext(environment, workspace));
        return () => {
            root.command(group);
        };
    },
    config: async (root) => {
        const { createConfigCli } = await import("../operations/host/setup.ts");
        const group = createConfigCli();
        return () => {
            root.command(group);
        };
    },
    workspaces: async (root) => {
        const { createWorkspacesCli } = await import("../operations/host/setup.ts");
        const group = createWorkspacesCli();
        return () => {
            root.command(group);
        };
    },
    render: async (root) => {
        const { createRenderCli } = await import("../operations/host/setup.ts");
        const group = createRenderCli();
        return () => {
            root.command(group);
        };
    },
    router: async (root, environment) => {
        const [lifecycle, server, router, health] = await Promise.all([
            import("../operations/host/lifecycle.ts"),
            import("../router/server-api.ts"),
            import("./router.ts"),
            import("../router/managed-transport-readiness.ts")
        ]);
        const group = lifecycle.createRouterCli(
            router.createRouterCommandBackend(environment, () => {
                server.startRouterServer({ managedTransportReadiness: new health.ManagedTransportReadiness() });
                return 0;
            })
        );
        return () => {
            root.command(group);
        };
    },
    repo: async (root) => {
        const { createRepositoryCli } = await import("../operations/host/setup.ts");
        const group = createRepositoryCli();
        return () => {
            root.command(group);
        };
    },
    qualify: async (root) => {
        const { createQualifyCli } = await import("../operations/host/diagnostics.ts");
        const group = createQualifyCli();
        return () => {
            root.command(group);
        };
    },
    install: async (root) => {
        const { createInstallCli } = await import("../operations/host/lifecycle.ts");
        const group = createInstallCli();
        return () => {
            root.command(group);
        };
    },
    lease: async (root) => {
        const { createLeaseCli } = await import("../operations/host/lifecycle.ts");
        const group = createLeaseCli();
        return () => {
            root.command(group);
        };
    },
    gateway: async (root) => {
        const { createGatewayCli } = await import("../operations/host/diagnostics.ts");
        const group = createGatewayCli();
        return () => {
            root.command(group);
        };
    },
    xacpx: async (root) => {
        const { createXacpxRecoveryCli } = await import("../operations/host/lifecycle.ts");
        const group = createXacpxRecoveryCli();
        return () => {
            root.command(group);
        };
    }
};

/**
Build the executable CLI from its Incur command groups.

An explicit root command imports only its own factory and dependencies. Root
help and unrecognized commands still build the full tree, which keeps Incur's
help, version and command inventory complete. Runtime operations keep their
canonical tree, which is also mounted by the MCP server and authenticated
Control API. Local workflows use the same Incur command model for argument
parsing, validation, defaults, execution, and help; their host-only groups are
not mounted on the service transports.
*/
export async function createAutoDevelopmentRootCli(
    environment: NodeJS.ProcessEnv = process.env,
    workspace = process.cwd(),
    selectedCommand?: string
) {
    const root = Cli.create("autodev", {
        description: "AutoDev runtime operations and host workflows.",
        version: "1.0.0"
    });

    let loader: RootCommandLoader | undefined;
    if (selectedCommand !== undefined && Object.hasOwn(ROOT_COMMAND_LOADERS, selectedCommand)) {
        loader = ROOT_COMMAND_LOADERS[selectedCommand];
    }
    if (loader !== undefined) {
        (await loader(root, environment, workspace))();
        return root;
    }

    const mounts = await Promise.all(Object.values(ROOT_COMMAND_LOADERS).map((load) => load(root, environment, workspace)));
    for (const mount of mounts) mount();
    return root;
}
