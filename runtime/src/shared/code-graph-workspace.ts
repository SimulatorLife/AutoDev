import { createHash } from "node:crypto";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import { physicalPath } from "@simulatorlife/autodev-data/files";

/**
A workspace owns a graph namespace, independent of other indexed checkouts.
*/
export function codeGraphWorkspaceName(workspace: string): string {
    const digest = createHash("sha256").update(physicalPath(workspace)).digest("hex");
    return `autodev_workspace_${digest}`;
}

export function codeGraphWorkspaceEnvironment(workspace: string, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
        ...environment,
        AUTODEV_CGC_MANAGED: "1",
        DEFAULT_DATABASE: "falkordb",
        CGC_RUNTIME_DB_TYPE: "falkordb",
        FALKORDB_GRAPH_NAME: codeGraphWorkspaceName(workspace),
        CGC_IGNORE_PROJECT_ENV: "1",
        ENABLE_AUTO_WATCH: "false",
        SCIP_INDEXER: "false"
    };
}

/**
CGC's database-backed tools must never select a caller-chosen graph or
repository. The trusted backend cwd comes from gateway admission, not args.
Repository filters alone are not an authorization boundary: graph traversal
can follow relationships that leave a repository in a shared graph.
*/
export function scopedCodeGraphArguments(workspace: string, tool: string, input: unknown): Record<string, unknown> {
    if (input !== undefined && !isRecord(input)) throw new Error("Invalid CodeGraphContext tool arguments.");
    const root = physicalPath(workspace);
    const graph = codeGraphWorkspaceName(root);
    const arguments_ = isRecord(input) ? input : {};
    if (arguments_.graph_name !== undefined && arguments_.graph_name !== graph)
        throw new Error("CodeGraphContext graph is outside the admitted workspace.");
    if (
        arguments_.repo_path !== undefined &&
        (typeof arguments_.repo_path !== "string" || physicalPath(path.resolve(root, arguments_.repo_path)) !== root)
    )
        throw new Error("CodeGraphContext repository is outside the admitted workspace.");

    switch (tool) {
        case "list_indexed_repositories": {
            return { graph_name: graph };
        }
        case "find_code":
        case "get_repository_stats":
        case "analyze_code_relationships": {
            return { ...arguments_, repo_path: root, graph_name: graph };
        }
        default: {
            throw new Error("CodeGraphContext tool has no workspace scope policy.");
        }
    }
}

function graphResult(result: unknown, invalid: () => Error): Record<string, unknown> {
    if (!isRecord(result) || result.isError === true) throw invalid();
    let listing: unknown = result.structuredContent;
    if (listing === undefined) {
        const content = result.content;
        if (!Array.isArray(content) || content.length !== 1) throw invalid();
        const item: unknown = content[0];
        if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string") throw invalid();
        try {
            listing = JSON.parse(item.text);
        } catch {
            throw invalid();
        }
    }
    if (!isRecord(listing) || listing.success !== true) throw invalid();
    return listing;
}

/**
The listing could not be verified as belonging to the admitted workspace.
*/
function invalidWorkspaceListing(): Error {
    return new Error("CodeGraphContext workspace listing could not be verified.");
}

/**
The statistics could not be verified as belonging to the admitted workspace.
*/
function invalidWorkspaceStatistics(): Error {
    return new Error("CodeGraphContext workspace statistics could not be verified.");
}

/**
Refuse graph access if the backend ignored the workspace namespace.
*/
export function didVerifyCodeGraphWorkspaceListing(workspace: string, result: unknown): boolean {
    const invalid = invalidWorkspaceListing;
    const listing = graphResult(result, invalid);
    if (!Array.isArray(listing.repositories)) throw invalid();
    const root = physicalPath(workspace);
    for (const entry of listing.repositories) {
        if (!isRecord(entry) || typeof entry.path !== "string" || !path.isAbsolute(entry.path) || physicalPath(entry.path) !== root) throw invalid();
    }
    return listing.repositories.length > 0;
}

/**
A registered repository with no files is not an operational index.
*/
export function verifyCodeGraphWorkspaceStats(workspace: string, result: unknown, expectedFiles?: number): void {
    const invalid = invalidWorkspaceStatistics;
    const payload = graphResult(result, invalid);
    if (
        typeof payload.repository !== "string" ||
        !path.isAbsolute(payload.repository) ||
        physicalPath(payload.repository) !== physicalPath(workspace) ||
        !isRecord(payload.stats)
    )
        throw invalid();
    const files = payload.stats.files;
    if (typeof files !== "number" || !Number.isSafeInteger(files) || files < 0) throw invalid();
    if (files === 0) throw new Error("CodeGraphContext workspace graph has no indexed files; indexing is incomplete or unhealthy.");
    if (expectedFiles !== undefined && files !== expectedFiles)
        throw new Error("CodeGraphContext workspace graph file coverage differs from the verified index; indexing must be repaired.");
}
