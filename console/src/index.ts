/**
Public Console component/utility surface.

The URL-addressable shell components are server-renderable and use native
anchor links. The legacy client-side section-switching wrapper was removed.
*/

export * from "./components/index.ts";
export * from "./features/index.ts";
export * from "./lib/control-failure.ts";
export {
    agentDetailHref,
    AGENTS_PATH,
    canonicalNavPath,
    canonicalSectionFromPath,
    hookEventPath,
    HOOKS_PATH,
    isAgentsReturnPath,
    isProvidersReturnPath,
    isWorkspaceId,
    isWorkspacesReturnPath,
    mcpDetailHref,
    mcpToolPath,
    modelPath,
    PERMISSIONS_PATH,
    providerPath,
    PROVIDERS_PATH,
    PROVIDERS_TABS,
    providersPath,
    type ProvidersTab,
    qualifiedMcpToolName,
    skillDetailHref,
    usageScopeHref,
    usageSessionEntryHref,
    usageSessionHref,
    workspaceConfigPath,
    workspacePath,
    workspacePlaytestingGrantPath,
    workspacePlaytestingGrantRevocationPath,
    WORKSPACES_PATH
} from "./lib/routes.ts";
