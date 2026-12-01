/**
Gateway-owned workspace lifecycle. No workspace backend, shell execution, or
caller-supplied identity is needed to discover or select an eligible project.
*/
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const WORKSPACE_CONTROL_SERVER = "workspace";
export const WORKSPACE_CONTROL_TOOLS = [
  "list_workspaces", "get_workspace", "set_workspace", "change_workspace"
] as const;
export type WorkspaceControlTool = typeof WORKSPACE_CONTROL_TOOLS[number];

export interface WorkspaceControl {
  list(): readonly { name: string; workspace: string }[];
  get(conversationKey: string, role: string): { workspace: string; session: string } | null;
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
  readonly canChange: (conversationKey: string, session: string) => boolean;
}): McpServer {
  const server = new McpServer({ name: WORKSPACE_CONTROL_SERVER, version: "1.0.0" });
  const allowed = new Set(options.tools);
  const result = (value: unknown): CallToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value) }]
  });
  const execute = (meta: unknown, operation: (key: string) => unknown): CallToolResult => {
    try {
      const key = options.conversationKey(meta);
      if (!key) throw new Error("A platform conversation identity is required.");
      return result(operation(key));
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
  }, (_args, extra) => execute(extra._meta, () => ({ workspaces: options.control.list() })));
  if (allowed.has("get_workspace")) server.registerTool("get_workspace", {
    description: "Return this conversation's assigned workspace or unbound status.",
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, (_args, extra) => execute(extra._meta, (key) => {
    const binding = options.control.get(key, options.role);
    return binding ? { status: "assigned", workspace: binding.workspace } : { status: "unbound" };
  }));

  for (const [name, change] of [["set_workspace", false], ["change_workspace", true]] as const) {
    if (!allowed.has(name)) continue;
    server.registerTool(name, {
      description: change
        ? "Explicitly switch this conversation to another eligible project. Old task ownership never moves."
        : "Select an eligible project by exact name or absolute directory. Idempotent for the same workspace; never implicitly switches projects.",
      inputSchema: z.object({ workspace: z.string().min(1).max(4096) }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    }, ({ workspace }, extra) => execute(extra._meta, (key) => {
      const binding = options.control.select(
        key, options.role, workspace, change,
        (session) => options.canChange(key, session)
      );
      return { status: "assigned", workspace: binding.workspace };
    }));
  }
  return server;
}
