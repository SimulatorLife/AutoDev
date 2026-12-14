import path from "node:path";

import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));

export interface RepositoryBootstrapInput {
    readonly check: boolean;
    readonly cgcMode?: "global" | "per_repo";
    readonly repoRoot?: string;
}

/**
Reconcile repository-local tool exclusions through the repository bootstrap script.
*/
export function runRepositoryBootstrap(input: RepositoryBootstrapInput): { readonly exitCode: number; readonly error?: string } {
    const script = path.join(repositoryRoot, "scripts", "bootstrap-repo-exclusions.sh");
    const arguments_: string[] = [];
    if (input.check) arguments_.push("--check");
    if (input.cgcMode !== undefined) arguments_.push("--cgc-mode", input.cgcMode);
    if (input.repoRoot !== undefined) arguments_.push(input.repoRoot);
    const result = runCommandSync(script, arguments_, { stdio: "inherit" });
    return {
        exitCode: result.status ?? 1,
        ...(result.error instanceof Error && { error: result.error.message })
    };
}
