import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  codeGraphWorkspaceEnvironment,
  codeGraphWorkspaceName,
  scopedCodeGraphArguments,
  verifyCodeGraphWorkspaceListing
} from "../src/shared/code-graph-workspace.ts";

test("CGC namespace is canonical, workspace-specific and overrides inherited selection", () => {
  const root = realpathSync(mkdtempSync("/tmp/autodev-cgc-scope-"));
  try {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    const alias = path.join(root, "alias");
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, alias);
    const graph = codeGraphWorkspaceName(a);
    assert.equal(codeGraphWorkspaceName(alias), graph);
    assert.notEqual(codeGraphWorkspaceName(b), graph);
    assert.deepEqual(codeGraphWorkspaceEnvironment(alias, {
      DEFAULT_DATABASE: "neo4j",
      FALKORDB_GRAPH_NAME: "shared",
      CGC_IGNORE_PROJECT_ENV: "0",
      KEEP: "yes"
    }), {
      DEFAULT_DATABASE: "falkordb",
      FALKORDB_GRAPH_NAME: graph,
      CGC_IGNORE_PROJECT_ENV: "1",
      KEEP: "yes"
    });
    assert.deepEqual(scopedCodeGraphArguments(a, "list_indexed_repositories", {}), {
      graph_name: graph
    });
    for (const tool of ["find_code", "get_repository_stats", "analyze_code_relationships"]) {
      assert.deepEqual(scopedCodeGraphArguments(a, tool, { repo_path: alias }), {
        repo_path: a,
        graph_name: graph
      });
      assert.throws(() => scopedCodeGraphArguments(a, tool, { repo_path: b }), /outside/);
      assert.throws(() => scopedCodeGraphArguments(a, tool, { graph_name: "shared" }), /outside/);
    }
    assert.throws(() => scopedCodeGraphArguments(a, "list_indexed_repositories", { graph_name: "shared" }), /outside/);
    assert.throws(() => scopedCodeGraphArguments(a, "query", {}), /no workspace scope/);

    const listing = (...paths: string[]) => ({
      success: true,
      repositories: paths.map((repo) => ({ path: repo }))
    });
    const result = (...paths: string[]) => ({
      content: [{ type: "text", text: JSON.stringify(listing(...paths)) }]
    });
    assert.equal(verifyCodeGraphWorkspaceListing(a, result(a)), true);
    assert.equal(verifyCodeGraphWorkspaceListing(a, result()), false);
    assert.equal(verifyCodeGraphWorkspaceListing(a, { structuredContent: listing(a) }), true);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, result(a, b)), /could not be verified/);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, result(b)), /could not be verified/);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, { content: [{ type: "text", text: "broken" }] }), /could not be verified/);
    assert.throws(() => verifyCodeGraphWorkspaceListing(a, { ...result(a), isError: true }), /could not be verified/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
