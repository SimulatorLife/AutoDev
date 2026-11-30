import { createHash } from "node:crypto";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import { physicalPath } from "@simulatorlife/autodev-data/files";

/** A workspace owns a graph namespace, independent of other indexed checkouts. */
export function codeGraphWorkspaceName(workspace: string): string {
  const digest = createHash("sha256").update(physicalPath(workspace)).digest("hex");
  return `autodev_workspace_${digest}`;
}

export function codeGraphWorkspaceEnvironment(
  workspace: string,
  environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return {
    ...environment,
    DEFAULT_DATABASE: "falkordb",
    FALKORDB_GRAPH_NAME: codeGraphWorkspaceName(workspace),
    CGC_IGNORE_PROJECT_ENV: "1"
  };
}

/**
 * CGC's database-backed tools must never select a caller-chosen graph or
 * repository. The trusted backend cwd comes from gateway admission, not args.
 * Repository filters alone are not an authorization boundary: graph traversal
 * can follow relationships that leave a repository in a shared graph.
 */
export function scopedCodeGraphArguments(
  workspace: string,
  tool: string,
  input: unknown
): Record<string, unknown> {
  const root = physicalPath(workspace);
  const graph = codeGraphWorkspaceName(root);
  if (input !== undefined && !isRecord(input))
    throw new Error("Invalid CodeGraphContext tool arguments.");
  const args = isRecord(input) ? input : {};
  if (args.graph_name !== undefined && args.graph_name !== graph)
    throw new Error("CodeGraphContext graph is outside the admitted workspace.");
  if (
    args.repo_path !== undefined &&
    (typeof args.repo_path !== "string" ||
      physicalPath(path.resolve(root, args.repo_path)) !== root)
  )
    throw new Error("CodeGraphContext repository is outside the admitted workspace.");

  switch (tool) {
    case "list_indexed_repositories":
      return { graph_name: graph };
    case "find_code":
    case "get_repository_stats":
    case "analyze_code_relationships":
      return { ...args, repo_path: root, graph_name: graph };
    default:
      throw new Error("CodeGraphContext tool has no workspace scope policy.");
  }
}

/** Refuse graph access if the backend ignored the workspace namespace. */
export function verifyCodeGraphWorkspaceListing(
  workspace: string,
  result: unknown
): boolean {
  const invalid = () => new Error("CodeGraphContext workspace listing could not be verified.");
  if (!isRecord(result) || result.isError === true) throw invalid();
  let listing: unknown = result.structuredContent;
  if (listing === undefined) {
    const content = result.content;
    if (!Array.isArray(content) || content.length !== 1) throw invalid();
    const item: unknown = content[0];
    if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string")
      throw invalid();
    try {
      listing = JSON.parse(item.text);
    } catch {
      throw invalid();
    }
  }
  if (!isRecord(listing) || listing.success !== true || !Array.isArray(listing.repositories))
    throw invalid();
  const root = physicalPath(workspace);
  for (const entry of listing.repositories) {
    if (!isRecord(entry) || typeof entry.path !== "string" ||
        !path.isAbsolute(entry.path) || physicalPath(entry.path) !== root)
      throw invalid();
  }
  return listing.repositories.length > 0;
}
