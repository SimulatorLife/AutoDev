/**
Gateway-owned workspace lifecycle. No workspace backend, shell execution, or
caller-supplied identity is needed to discover or select an eligible project.
*/
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { z } from "zod";

import {
  MCP_SERVER_CODEGRAPHCONTEXT,
  MCP_SERVER_FILESYSTEM,
  MCP_SERVER_LSP,
  MCP_SERVER_XACPX
} from "../shared/tool-names.ts";
import {
  chatgptGoalMutationInputSchema,
  chatgptGoalSetInputSchema,
  type ChatgptGoalScope,
  type ChatgptGoalStore,
  chatgptGoalUpdateInputSchema
} from "./chatgpt-goals.ts";

import {
  GOAL_UI_HTML,
  GOAL_UI_MIME,
  GOAL_UI_NAME,
  GOAL_UI_TOOL,
  GOAL_UI_URI
} from "./chatgpt-goal-ui.ts";

export const WORKSPACE_CONTROL_SERVER = "workspace";
export const WORKSPACE_CONTROL_TOOLS = [
  "list_workspaces", "get_workspace", "set_workspace", "change_workspace",
  "get_goal", "set_goal", "update_goal", "clear_goal", GOAL_UI_TOOL
] as const;
export type WorkspaceControlTool = typeof WORKSPACE_CONTROL_TOOLS[number];

export interface WorkspaceControl {
  list(): readonly { name: string; workspace: string }[];
  resolve(nomination: string): string;
  get(conversationKey: string, role: string): { workspace: string; session: string } | null;
  readonly goals: ChatgptGoalStore;
  select(
    conversationKey: string,
    role: string,
    nomination: string,
    change: boolean,
    canChange?: (session: string) => boolean
  ): { workspace: string; session: string };
}

export function createWorkspaceControlServer(options: {
  readonly role: string;
  readonly control: WorkspaceControl;
  readonly tools: readonly string[];
  readonly conversationKey: (metadata: unknown) => string | null;
  readonly changeWorkspace: (
    key: string, role: string, nomination: string, metadata: unknown
  ) => Promise<{ workspace: string; session: string }>;
}): McpServer {
  const server = new McpServer({ name: WORKSPACE_CONTROL_SERVER, version: "1.0.0" });
  const allowed = new Set(options.tools);
  const result = (value: unknown): CallToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value) }]
  });
  const execute = async (meta: unknown, operation: (key: string) => unknown | Promise<unknown>): Promise<CallToolResult> => {
    try {
      const key = options.conversationKey(meta);
      if (!key) throw new Error("A platform conversation identity is required.");
      return result(await operation(key));
    } catch (error) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: error instanceof Error ? error.message : "Workspace selection failed."
        }]
      };
    }
  };
  if (allowed.has("list_workspaces")) server.registerTool("list_workspaces", {
    description: "Discover eligible project names and paths under the standing external workspace policy. Use set_workspace to select one.",
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, (_arguments, extra) => execute(extra._meta, () => ({ workspaces: options.control.list() })));
  if (allowed.has("get_workspace")) server.registerTool("get_workspace", {
    description: "Return this conversation's assigned workspace or unbound status.",
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, (_arguments, extra) => execute(extra._meta, (key) => {
    const binding = options.control.get(key, options.role);
    return binding ? { status: "assigned", workspace: binding.workspace } : { status: "unbound" };
  }));

  const executeForAssignedWorkspace = (
    meta: unknown,
    operation: (scope: ChatgptGoalScope) => unknown | Promise<unknown>
  ) =>
    execute(meta, (key) => {
      const binding = options.control.get(key, options.role);
      if (!binding)
        throw new Error("An assigned workspace is required to access goals.");
      return operation({
        conversationKey: key,
        role: options.role,
        workspace: binding.workspace,
        session: binding.session
      });
    });

  if (allowed.has(GOAL_UI_TOOL)) {
    server.registerResource(
      GOAL_UI_NAME,
      GOAL_UI_URI,
      { mimeType: GOAL_UI_MIME },
      () => ({
        contents: [{
          uri: GOAL_UI_URI,
          mimeType: GOAL_UI_MIME,
          text: GOAL_UI_HTML,
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } }
        }]
      })
    );
    server.registerTool(
      GOAL_UI_TOOL,
      {
        description: "Render a user-confirmed, harmless MCP Apps follow-up transport test. Only use when the user requests the AutoDev goal transport probe. Does not start a goal or automatically send a message.",
        inputSchema: z.object({}).strict(),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false
        },
        _meta: { ui: { resourceUri: GOAL_UI_URI } }
      },
      (_arguments, extra) => {
        const key = options.conversationKey(extra._meta);
        if (!key || !options.control.get(key, options.role)) {
          return {
            isError: true,
            content: [{ type: "text", text: "An authenticated, assigned workspace is required." }]
          };
        }
        return {
          content: [{ type: "text", text: "Goal transport probe ready. User confirmation is required to send the test message." }],
          structuredContent: { probeReady: true }
        };
      }
    );
  }

  if (allowed.has("get_goal"))
    server.registerTool(
      "get_goal",
      {
        description:
          "Get the durable goal for this authenticated binding; use for a standalone /goal command and before resuming goal work. Progress and evidence are caller-reported; continuation transport is unqualified.",
        inputSchema: z.object({}).strict(),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false
        }
      },
      (_arguments, extra) =>
        executeForAssignedWorkspace(extra._meta, (scope) => ({
          ...options.control.goals.get(scope),
          continuationTransport: "unqualified"
        }))
    );

  if (allowed.has("set_goal"))
    server.registerTool(
      "set_goal",
      {
        description:
          "When the user explicitly submits /goal followed by an objective, resolve their authorized workspace, call get_goal, then register the objective here before beginning work. Do not activate from quoted examples or generated prompts. This records one goal for the current authenticated binding; automatic continuation is not yet qualified. Read the revision first; idempotency keys are retained for 24 hours.",
        inputSchema: chatgptGoalSetInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      (input, extra) =>
        executeForAssignedWorkspace(extra._meta, (scope) =>
          options.control.goals.set(scope, input)
        )
    );

  if (allowed.has("update_goal"))
    server.registerTool(
      "update_goal",
      {
        description:
          "Update fields on this conversation-and-workspace goal using its current revision and an idempotency key. Use paused for /goal pause, open for /goal resume, and completion_requested with evidence for a proposed completion; this does not verify completion. A continuationRequest of requested records a request only and never submits a turn.",
        inputSchema: chatgptGoalUpdateInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      (input, extra) =>
        executeForAssignedWorkspace(extra._meta, (scope) =>
          options.control.goals.update(scope, input)
        )
    );

  if (allowed.has("clear_goal"))
    server.registerTool(
      "clear_goal",
      {
        description:
          "Clear this conversation-and-workspace goal at the current revision. The cleared revision remains as a tombstone so stale retries cannot recreate it; idempotency keys are retained for 24 hours.",
        inputSchema: chatgptGoalMutationInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      (input, extra) =>
        executeForAssignedWorkspace(extra._meta, (scope) =>
          options.control.goals.clear(scope, input)
        )
    );

  for (const [name, change] of [["set_workspace", false], ["change_workspace", true]] as const) {
    if (!allowed.has(name)) continue;
    server.registerTool(name, {
      description: change
        ? "Explicitly switch this conversation to another eligible project. Old task ownership never moves."
        : "Select an eligible project by exact name or absolute directory. Idempotent for the same workspace; never implicitly switches projects.",
      inputSchema: z.object({ workspace: z.string().min(1).max(4096) }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    }, ({ workspace }, extra) => execute(extra._meta, async (key) => {
      const binding = change
        ? await options.changeWorkspace(key, options.role, workspace, extra._meta)
        : options.control.select(key, options.role, workspace, false);
      return { status: "assigned", workspace: binding.workspace };
    }));
  }
  return server;
}

/** Only declared workspace-bearing inputs may nominate a first scope.
Never scan arbitrary tool arguments or message text for host paths. */
const FILESYSTEM_PATH_TOOLS = new Set([
  "read_file", "read_text_file", "read_media_file", "write_file", "append_file",
  "edit_file", "create_directory", "list_directory", "list_directory_with_sizes",
  "directory_tree", "search_files", "get_file_info"
]);
const LSP_FILE_TOOLS = new Set([
  "lsp_document_symbols", "lsp_goto_definition", "lsp_hover", "lsp_diagnostics",
  "lsp_file_exports", "lsp_file_imports", "lsp_find_references"
]);

export function nominatedWorkspacePaths(server: string, tool: string, arguments_: unknown): string[] {
  if (!isRecord(arguments_)) return [];
  let values: unknown[];
  if (server === MCP_SERVER_FILESYSTEM && FILESYSTEM_PATH_TOOLS.has(tool)) {
    values = [arguments_.path];
  } else if (server === MCP_SERVER_FILESYSTEM && tool === "read_multiple_files") {
    values = Array.isArray(arguments_.paths) ? arguments_.paths : [];
  } else if (server === MCP_SERVER_LSP && LSP_FILE_TOOLS.has(tool)) {
    values = [arguments_.file_path];
  } else if (server === MCP_SERVER_CODEGRAPHCONTEXT &&
      ["get_repository_stats", "find_code", "analyze_code_relationships"].includes(tool)) {
    values = [arguments_.repo_path];
  } else if (server === MCP_SERVER_XACPX && tool === "delegate_request") {
    values = [arguments_.workingDirectory];
  } else {
    return [];
  }
  if (values.length === 0 || values.length > 64 ||
      !values.every((value): value is string =>
        typeof value === "string" && value.length <= 4096 && path.isAbsolute(value))) return [];
  return values;
}
