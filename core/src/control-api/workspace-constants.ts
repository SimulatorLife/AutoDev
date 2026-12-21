/**
Zod-free Workspace Control API constants and operation names so Console browser
bundles can validate envelopes without loading Zod.
*/
export const CONTROL_API_WORKSPACES_SCHEMA_ID = "autodev-control-workspaces-v3" as const;
export const CONTROL_API_WORKSPACES_OPERATION_NAME = "list-workspace-catalog" as const;
export const CONTROL_API_WORKSPACE_PATCH_SCHEMA_ID = "autodev-control-workspace-patch-v2" as const;
export const CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID = "autodev-control-workspace-playtesting-grant-v1" as const;
export const CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME = "upsert-workspace-catalog-entry" as const;
export const CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME = "remove-workspace-catalog-entry" as const;
export const CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID = "autodev-control-workspace-catalog-upsert-v1" as const;
export const CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID = "autodev-control-workspace-catalog-remove-v1" as const;
export const CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME = "list-workspace-playtesting-grant" as const;
export const CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME = "approve-workspace-playtesting-grant" as const;
export const CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME = "revoke-workspace-playtesting-grant" as const;
export const CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID = "autodev-control-workspace-code-graph-status-v1" as const;
export const CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_OPERATION_NAME = "get-workspace-code-graph-status" as const;
