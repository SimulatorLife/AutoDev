/**
Pull request operations for the canonical AutoDev CLI and MCP projection.
*/
import { isGithubWorkspace } from "@simulatorlife/autodev-core";
import { ConfigRepository } from "@simulatorlife/autodev-data";
import type { Cli } from "incur";
import { z } from "zod";

import { PullRequestError } from "../delivery/github-request.ts";
import { readPullRequestGate } from "../delivery/pull-request-gate.ts";
import { type PullRequestCoordinates, readPullRequestState } from "../delivery/pull-request-state.ts";
import { readGithubToken } from "../shared/github-token.ts";
import { AutoDevelopmentDiagnosticsError } from "./autodev-diagnostics.ts";
import { execute, READ_ONLY_MCP_ANNOTATIONS, resolveAutoDevelopmentMcpScope } from "./autodev-helpers.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

const MAX_WAIT_SECONDS = 30 * 60;

const PULL_REQUEST_ERROR_STATUSES = {
    autodev_workspace_catalog_unavailable: 503,
    autodev_workspace_not_found: 404,
    autodev_pull_request_not_found: 404,
    autodev_pull_request_unauthorized: 403,
    autodev_pull_request_refused: 409,
    autodev_pull_request_unavailable: 503
} as const;

const pullRequestGateOptionsSchema = z
    .object({
        workspaceId: z.string().trim().min(1).max(200).describe("Workspace id from the catalog, such as owner/repository."),
        number: z.coerce.number().int().positive().describe("Pull request number."),
        waitSeconds: z.coerce
            .number()
            .int()
            .min(0)
            .max(MAX_WAIT_SECONDS)
            .default(0)
            .describe("Wait up to this long for the checks of the current head to finish. Zero reads once.")
    })
    .strict();

const failingCheckSchema = z.object({ name: z.string(), conclusion: z.string(), url: z.string().nullable() });

const pullRequestGateResponseSchema = z
    .object({
        schema: z.literal("autodev-pull-request-gate-v1"),
        workspaceId: z.string(),
        number: z.number(),
        url: z.string(),
        baseBranch: z.string(),
        headBranch: z.string(),
        decision: z.enum(["merge", "wait", "blocked"]),
        reasons: z.array(z.string()).readonly(),
        expectedHeadSha: z.string(),
        checks: z.enum(["success", "pending", "failure", "none"]),
        failingChecks: z.array(failingCheckSchema).readonly(),
        didTimeOut: z.boolean()
    })
    .readonly();

function pullRequestTarget(root: string, workspaceId: string, environment: NodeJS.ProcessEnv) {
    const config = new ConfigRepository(root);
    const catalog = config.readWorkspaceCatalog();
    const consumer = config.readConsumerConfig();
    if (catalog.status !== "valid" || consumer.status === "invalid") {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_catalog_unavailable", "The workspace configuration is unavailable.");
    }
    const workspace = catalog.workspaces.find((entry) => entry.id === workspaceId && entry.enabled && isGithubWorkspace(entry));
    const [owner, repository] = workspaceId.split("/", 2);
    if (!workspace || !owner || !repository) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_not_found", "No enabled GitHub workspace has this id.");
    }
    const token = readGithubToken(consumer.config.github.tokenSecretName, environment);
    if (!token) {
        throw new AutoDevelopmentDiagnosticsError("autodev_pull_request_unauthorized", "No GitHub token is configured for this Runtime.");
    }
    return { owner, repository, baseBranch: workspace.baseBranch, token };
}

async function readState(coordinates: PullRequestCoordinates, token: string) {
    try {
        return await readPullRequestState(coordinates, { token });
    } catch (error) {
        if (error instanceof PullRequestError) {
            throw new AutoDevelopmentDiagnosticsError(`autodev_pull_request_${error.reason}`, error.message);
        }
        throw error;
    }
}

export function registerPullRequestOperations(operations: Cli.Cli, { environment }: { readonly environment: NodeJS.ProcessEnv }): void {
    operations.command("get-pull-request-gate", {
        description: [
            "Decide whether an AutoDev pull request may be merged: its branches, AutoDev's review verdict for the current head,",
            "its review threads and its checks. waitSeconds waits for the checks in this one call instead of polling."
        ].join(" "),
        options: registerAutoDevelopmentOperationPolicy(pullRequestGateOptionsSchema, { httpErrorStatuses: PULL_REQUEST_ERROR_STATUSES }),
        output: pullRequestGateResponseSchema,
        mcp: {
            title: "Get the merge decision for a pull request",
            annotations: READ_ONLY_MCP_ANNOTATIONS
        },
        run: ({ options, error }) =>
            execute({ error }, async () => {
                const scope = resolveAutoDevelopmentMcpScope(environment);
                const { token, baseBranch, ...repository } = pullRequestTarget(scope.workspace, options.workspaceId, environment);
                const gate = await readPullRequestGate(() => readState({ ...repository, number: options.number }, token), {
                    baseBranch,
                    waitMs: options.waitSeconds * 1000
                });
                return {
                    schema: "autodev-pull-request-gate-v1" as const,
                    workspaceId: options.workspaceId,
                    number: gate.pullRequest.number,
                    url: gate.pullRequest.url,
                    baseBranch: gate.pullRequest.baseBranch,
                    headBranch: gate.pullRequest.headBranch,
                    decision: gate.decision,
                    reasons: gate.reasons,
                    expectedHeadSha: gate.expectedHeadSha,
                    checks: gate.pullRequest.checks.state,
                    failingChecks: gate.pullRequest.checks.failing,
                    didTimeOut: gate.didTimeOut
                };
            })
    });
}
