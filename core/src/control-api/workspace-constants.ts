/**
Zod-free Workspace Control API constants and operation names so Console browser
bundles can validate envelopes without loading Zod.
*/
export const CONTROL_API_WORKSPACES_SCHEMA_ID = "autodev-control-workspaces-v3" as const;
export const CONTROL_API_WORKSPACES_OPERATION_NAME = "list-workspace-catalog" as const;
export const CONTROL_API_WORKSPACE_PATCH_SCHEMA_ID = "autodev-control-workspace-patch-v2" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID = "autodev-control-workspace-playtest-approval-v1" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID = "autodev-control-workspace-visual-playtest-targets-v1" as const;
export const CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME = "upsert-workspace-catalog-entry" as const;
export const CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME = "remove-workspace-catalog-entry" as const;
export const CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID = "autodev-control-workspace-catalog-upsert-v1" as const;
export const CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID = "autodev-control-workspace-catalog-remove-v1" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME = "get-workspace-playtest-approval" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME = "approve-workspace-playtest" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME = "revoke-workspace-playtest" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME = "list-workspace-visual-playtest-targets" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME = "approve-workspace-visual-playtest-target" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME = "revoke-workspace-visual-playtest-target" as const;
