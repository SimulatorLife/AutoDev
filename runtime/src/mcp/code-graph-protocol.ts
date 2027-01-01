/**
Messages between the code-graph service and its engine process.
*/
import type { AnalysisSummary } from "@lzehrung/codegraph-core";

export const CODE_GRAPH_TOOLS = ["graph_status", "find_symbols", "find_callers", "find_callees", "file_dependencies"] as const;
export type CodeGraphTool = (typeof CODE_GRAPH_TOOLS)[number];

type CodeGraphState = "not_built" | "indexing" | "ready" | "refreshing" | "failed";

/**
What a workspace's graph is doing now. `ready` means a snapshot was built
from the working tree and is loaded; `refreshing` serves that snapshot while
a newer one builds.
*/
export interface CodeGraphStatus {
    readonly root: string;
    readonly state: CodeGraphState;
    readonly files?: number;
    readonly analysis?: AnalysisSummary;
    readonly builtAt?: string;
    readonly buildMs?: number;
    readonly buildElapsedMs?: number;
    readonly progress?: { readonly current: number; readonly total: number; readonly activity: string | undefined };
    readonly pendingChangedFiles?: number;
    readonly failure?: { readonly message: string; readonly at: string };
}

export type CodeGraphRequest =
    | {
          readonly type: "call";
          readonly id: number;
          readonly root: string;
          readonly cacheDirectory: string;
          readonly maxWorkspaces: number;
          readonly tool: CodeGraphTool;
          readonly arguments: Record<string, unknown>;
      }
    | { readonly type: "status"; readonly id: number; readonly root: string };

export type CodeGraphResponse =
    | { readonly type: "result"; readonly id: number; readonly result: unknown }
    | { readonly type: "error"; readonly id: number; readonly message: string; readonly isInvalidArguments: boolean }
    | { readonly type: "status"; readonly id: number; readonly status: CodeGraphStatus | null }
    | { readonly type: "evicted"; readonly root: string };
