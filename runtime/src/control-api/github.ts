import path from "node:path";

import {
    CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
    CONTROL_API_GITHUB_SCHEMA_ID,
    CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
    type ControlApiGithubCapabilities,
    type ControlApiGithubManagedJobPatchRequest,
    type ControlApiGithubManagedJobPatchResponse,
    type ControlApiGithubResponse,
    type ControlApiGithubSchedulingPolicy,
    type ControlApiGithubWorkflowEnablementPatchRequest,
    type ControlApiGithubWorkflowEnablementPatchResponse,
    type GithubActionsRuntimeStatus,
    type GithubWorkflowCatalogStatus,
    type GithubWorkflowDefinition,
    type GithubWorkflowMutableState,
    type GithubWorkflowRun,
    type GithubWorkflowState,
    isGithubWorkspace
} from "@simulatorlife/autodev-core";
import {
    ConfigRepository,
    GithubActionsAdapter,
    GithubActionsApiError,
    type GithubActionsRuntimeSnapshot,
    type GithubApiWorkflow,
    GithubManagedJobConflictError,
    GithubManagedJobPolicyError,
    GithubManagedJobUnknownError,
    GithubWorkflowRepository,
    readGithubSchedulingPolicy,
    updateGithubManagedJobEnablement
} from "@simulatorlife/autodev-data";

import { errorMessage } from "../shared/error-message.ts";
import { readRuntimeSecret } from "../shared/runtime-secrets.ts";
import { resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";

const GITHUB_WORKFLOW_YAML_SOURCE = ".github/workflows";
const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);

/**
The test override of the GitHub Actions adapter. The state lives in an object
so that registering it is a property write rather than a module-level
rebinding.
*/
const githubActionsAdapterState: { override: GithubActionsAdapter | null } = { override: null };
interface CachedGithubSnapshot {
    readonly timestamp: number;
    readonly snapshot: GithubActionsRuntimeSnapshot;
}
const GITHUB_SNAPSHOT_CACHE = new Map<string, CachedGithubSnapshot>();
const GITHUB_SNAPSHOT_CACHE_TTL_MS = 15_000;

export function clearGithubSnapshotCacheForTests(): void {
    GITHUB_SNAPSHOT_CACHE.clear();
}

export function setGithubActionsAdapterForTests(adapter: GithubActionsAdapter | null): void {
    githubActionsAdapterState.override = adapter;
    clearGithubSnapshotCacheForTests();
}

/**
The audit resource prefix of the GitHub mutations. It keeps the identity the
retired Control API routes recorded, so an operator's audit history still
groups by the workflow or managed job that was changed.
*/
export const GITHUB_CONTROL_AUDIT_RESOURCE = "/control/github";

export function githubWorkflowAuditResource(workflowId: string): string {
    return `${GITHUB_CONTROL_AUDIT_RESOURCE}/workflows/${workflowId}`;
}

export function githubManagedJobAuditResource(jobId: string): string {
    return `${GITHUB_CONTROL_AUDIT_RESOURCE}/jobs/${jobId}`;
}

/**
The canonical Control API status of every GitHub failure.

One code carries one status, so the gateway can map a failure back to the
status the domain chose. The GitHub operations record their own audit
outcome, so the gateway uses this map to tell a failure the operation already
recorded from one it never saw.
*/
export const GITHUB_CONTROL_ERROR_STATUS: ReadonlyMap<string, number> = new Map([
    ["autodev_control_github_catalog_unavailable", 503],
    ["autodev_control_github_unknown_workflow", 404],
    ["autodev_control_github_runtime_invalid", 422],
    ["autodev_control_github_runtime_unavailable", 503],
    ["autodev_control_github_token_required", 403],
    ["autodev_control_github_workflow_not_observed", 404],
    ["autodev_control_github_ambiguous_workflow", 409],
    ["autodev_control_github_state_not_mutable", 409],
    ["autodev_control_github_state_conflict", 409],
    ["autodev_control_github_unconfirmed", 502],
    ["autodev_control_github_unauthorized", 401],
    ["autodev_control_github_forbidden", 403],
    ["autodev_control_github_not_found", 404],
    ["autodev_control_github_rate_limited", 429],
    ["autodev_control_github_api_error", 502],
    ["autodev_control_github_job_revision_conflict", 409],
    ["autodev_control_github_unknown_job", 404],
    ["autodev_control_github_policy_invalid", 422],
    ["autodev_control_github_policy_error", 500]
]);

/**
The canonical Control API code for one GitHub Actions API failure status.

The upstream adapter reports a distinct code per failure shape, but the
Control API contract binds one code to one HTTP status, so the code space
here is finite. The adapter's own code stays in the message.
*/
const GITHUB_ACTIONS_API_ERROR_CODE_BY_STATUS: Readonly<Record<number, string>> = {
    401: "autodev_control_github_unauthorized",
    403: "autodev_control_github_forbidden",
    404: "autodev_control_github_not_found",
    429: "autodev_control_github_rate_limited"
};

function githubActionsApiErrorCode(status: number): string {
    return GITHUB_ACTIONS_API_ERROR_CODE_BY_STATUS[status] ?? "autodev_control_github_api_error";
}

export interface GithubWorkflowsViewOptions {
    readonly actionsAdapter?: GithubActionsAdapter;
    readonly token?: string;
    readonly repository?: string;
    readonly actorRole?: "viewer" | "operator";
}

export type GithubMutationResult<T> =
    | { readonly ok: true; readonly data: T }
    | {
          readonly ok: false;
          readonly status: number;
          readonly code: string;
          readonly message: string;
      };

interface GithubUnavailableResponseOptions {
    readonly catalogStatus: GithubWorkflowCatalogStatus;
    readonly totalWorkflows: number | null;
    readonly workflows: readonly GithubWorkflowDefinition[];
    readonly runtimeStatus: GithubActionsRuntimeStatus;
    readonly runtimeMessage: string;
    readonly repository: string | null;
    readonly scheduling: ControlApiGithubSchedulingPolicy;
    readonly capabilities: ControlApiGithubCapabilities;
}

function buildGithubCapabilities({
    actorRole,
    catalogValid,
    runtimeFactsAvailable,
    runtimeMessage,
    hasToken,
    scheduling
}: {
    readonly actorRole: "viewer" | "operator";
    readonly catalogValid: boolean;
    readonly runtimeFactsAvailable: boolean;
    readonly runtimeMessage: string | null;
    readonly hasToken: boolean;
    readonly scheduling: ControlApiGithubSchedulingPolicy;
}): ControlApiGithubCapabilities {
    let isWorkflowAvailable = false;
    let workflowReason: string | null = null;
    if (actorRole !== "operator") {
        workflowReason = "Operator role is required to change GitHub workflow enablement.";
    } else if (!catalogValid) {
        workflowReason = "Workflow definitions under .github/workflows are unavailable or invalid.";
    } else if (!runtimeFactsAvailable) {
        workflowReason = runtimeMessage ?? "GitHub Actions runtime state is unavailable.";
    } else if (hasToken) {
        isWorkflowAvailable = true;
    } else {
        workflowReason = "AUTODEV_GITHUB_TOKEN is not configured; workflow enablement requires a server-side token with Actions write permission.";
    }

    let isManagedJobAvailable = false;
    let managedJobReason: string | null = null;
    if (actorRole !== "operator") {
        managedJobReason = "Operator role is required to change managed job enablement.";
    } else if (scheduling.status !== "valid") {
        managedJobReason = scheduling.message ?? "Scheduler policy .github/workflows/weights.json is unavailable or invalid.";
    } else if (scheduling.managedJobs.length === 0) {
        managedJobReason = "No managed jobs are declared in .github/workflows/weights.json.";
    } else {
        isManagedJobAvailable = true;
    }

    return {
        workflowEnablement: {
            supported: true,
            available: isWorkflowAvailable,
            reason: workflowReason
        },
        managedJobEnablement: {
            supported: true,
            available: isManagedJobAvailable,
            reason: managedJobReason
        },
        dispatch: false,
        cancel: false,
        rerun: false,
        scheduleMutation: false,
        definitionEdits: false
    };
}

function unavailableGithubResponse(options: GithubUnavailableResponseOptions): ControlApiGithubResponse {
    return {
        schema: CONTROL_API_GITHUB_SCHEMA_ID,
        source: GITHUB_WORKFLOW_YAML_SOURCE,
        readOnly: false,
        capabilities: options.capabilities,
        catalogStatus: options.catalogStatus,
        totalWorkflows: options.totalWorkflows,
        workflows: options.workflows,
        runtimeFactsAvailable: false,
        runtimeStatus: options.runtimeStatus,
        runtimeMessage: options.runtimeMessage,
        repository: options.repository,
        stats: null,
        // The Actions read did not happen, so the runs were never asked for. An
        // empty list here would say the workflows have never run, which is a claim
        // about the repository rather than about this read.
        recentRuns: null,
        scheduling: options.scheduling
    };
}

function unavailableWorkflowDefinitions(workflows: readonly GithubWorkflowDefinition[]): GithubWorkflowDefinition[] {
    return workflows.map((workflow) => ({
        ...workflow,
        actionsState: "unavailable",
        actionsWorkflowId: null,
        actionsHtmlUrl: null,
        recentRunsCount: null,
        lastRunStatus: null,
        lastRunConclusion: null,
        lastRunCreatedAt: null,
        lastRunHtmlUrl: null
    }));
}

type GithubRuntimeBindingResolution =
    | {
          readonly available: true;
          readonly owner: string;
          readonly repo: string;
          readonly repository: string;
          readonly token: string | undefined;
          readonly unavailableWorkflows: readonly GithubWorkflowDefinition[];
      }
    | {
          readonly available: false;
          readonly runtimeStatus: GithubActionsRuntimeStatus;
          readonly runtimeMessage: string;
          readonly repository: string | null;
          readonly unavailableWorkflows: readonly GithubWorkflowDefinition[];
      };

function resolveGithubRuntimeBinding(
    root: string,
    workflows: readonly GithubWorkflowDefinition[],
    options: GithubWorkflowsViewOptions
): GithubRuntimeBindingResolution {
    const unavailableWorkflows = unavailableWorkflowDefinitions(workflows);
    const configRepository = new ConfigRepository(root);
    const consumerRead = configRepository.readConsumerConfig();
    if (consumerRead.status === "invalid") {
        return {
            available: false,
            runtimeStatus: "invalid",
            runtimeMessage: consumerRead.reason,
            repository: null,
            unavailableWorkflows
        };
    }
    const consumerGithub = consumerRead.config.github;
    const tokenSecretName = consumerGithub.tokenSecretName;
    const configuredToken =
        options.token ??
        readRuntimeSecret(tokenSecretName, process.env) ??
        (tokenSecretName === "AUTODEV_GITHUB_TOKEN" ? null : readRuntimeSecret("AUTODEV_GITHUB_TOKEN", process.env));
    const token = configuredToken?.trim() ? configuredToken.trim() : undefined;
    const repository =
        options.repository ??
        (process.env.AUTODEV_GITHUB_REPOSITORY?.trim() || undefined) ??
        (process.env.GITHUB_REPOSITORY?.trim() || undefined) ??
        consumerGithub.automationRepository ??
        null;

    const unavailable = (runtimeStatus: GithubActionsRuntimeStatus, runtimeMessage: string): GithubRuntimeBindingResolution => ({
        available: false,
        runtimeStatus,
        runtimeMessage,
        repository,
        unavailableWorkflows
    });

    if (!repository) {
        return unavailable(
            "unavailable",
            "GitHub Actions runtime is unavailable: no repository is bound (configure github.automationRepository or set AUTODEV_GITHUB_REPOSITORY)."
        );
    }

    const workspaceCatalog = configRepository.readWorkspaceCatalog();
    const workspace = workspaceCatalog.status === "valid" ? workspaceCatalog.workspaces.find((entry) => entry.id === repository) : undefined;
    const isMatchesAutomationRepository = consumerGithub.automationRepository === repository;
    if (!workspace && !isMatchesAutomationRepository) {
        return unavailable("invalid", `Configured repository "${repository}" is not a recognized workspace in config/workspaces.json.`);
    }

    if (workspace && !workspace.enabled) {
        return unavailable("invalid", `Configured workspace "${repository}" is disabled in config/workspaces.json.`);
    }

    if (workspace && !isGithubWorkspace(workspace)) {
        return unavailable("invalid", `Configured workspace "${repository}" is local-only and cannot be bound as a GitHub Actions repository.`);
    }

    const [owner, repository_, extraSegment] = repository.split("/", 3);
    if (!owner || !repository_ || extraSegment !== undefined) {
        return unavailable("invalid", `Invalid repository identifier format: "${repository}". Expected "owner/repo".`);
    }

    return {
        available: true,
        owner,
        repo: repository_,
        repository,
        token,
        unavailableWorkflows
    };
}

function addToIndex<Key, Value>(index: Map<Key, Value[]>, key: Key, value: Value): void {
    const values = index.get(key);
    if (values) {
        values.push(value);
    } else {
        index.set(key, [value]);
    }
}

const KNOWN_GITHUB_WORKFLOW_STATES: ReadonlySet<string> = new Set(["active", "disabled_manually", "disabled_inactivity", "deleted"]);
const MUTABLE_GITHUB_WORKFLOW_STATES: ReadonlySet<string> = new Set(["active", "disabled_manually", "disabled_inactivity"]);

function isKnownGithubWorkflowState(state: string | undefined): state is GithubWorkflowState {
    return state !== undefined && KNOWN_GITHUB_WORKFLOW_STATES.has(state);
}

function isMutableGithubWorkflowState(state: string | undefined): state is GithubWorkflowMutableState {
    return state !== undefined && MUTABLE_GITHUB_WORKFLOW_STATES.has(state);
}

function githubWorkflowState(state: string | undefined): GithubWorkflowState {
    if (isKnownGithubWorkflowState(state)) {
        return state;
    }
    return "unknown";
}

interface ProjectedGithubWorkflows {
    readonly workflows: readonly GithubWorkflowDefinition[];
}

function projectGithubWorkflows(definitions: readonly GithubWorkflowDefinition[], snapshot: GithubActionsRuntimeSnapshot): ProjectedGithubWorkflows {
    const apiWorkflowByPathOrFile = new Map<string, GithubApiWorkflow>();
    for (const workflow of snapshot.workflows) {
        apiWorkflowByPathOrFile.set(workflow.path, workflow);
        apiWorkflowByPathOrFile.set(path.basename(workflow.path), workflow);
    }

    const runsByWorkflowId = new Map<number, GithubWorkflowRun[]>();
    const runsByWorkflowPath = new Map<string, GithubWorkflowRun[]>();
    for (const run of snapshot.runs) {
        addToIndex(runsByWorkflowId, run.workflowId, run);
        if (!run.workflowPath) {
            continue;
        }

        addToIndex(runsByWorkflowPath, run.workflowPath, run);
        addToIndex(runsByWorkflowPath, path.basename(run.workflowPath), run);
    }

    const workflows = definitions.map((definition) => {
        const apiWorkflow = apiWorkflowByPathOrFile.get(definition.path) ?? apiWorkflowByPathOrFile.get(definition.id);
        const matchedRuns = apiWorkflow
            ? (runsByWorkflowId.get(apiWorkflow.id) ?? [])
            : (runsByWorkflowPath.get(definition.path) ?? runsByWorkflowPath.get(definition.id) ?? []);
        const latestRun = matchedRuns[0];

        return {
            ...definition,
            actionsState: githubWorkflowState(apiWorkflow?.state),
            actionsWorkflowId: apiWorkflow?.id ?? null,
            actionsHtmlUrl: apiWorkflow?.htmlUrl ?? null,
            recentRunsCount: matchedRuns.length,
            lastRunStatus: latestRun?.status ?? null,
            lastRunConclusion: latestRun?.conclusion ?? null,
            lastRunCreatedAt: latestRun?.createdAt ?? null,
            lastRunHtmlUrl: latestRun?.htmlUrl ?? null
        };
    });
    return { workflows };
}

/**
Observed GitHub Actions workflow *definitions* parsed from
`.github/workflows/*.yml`, authoritative GitHub Actions runtime state and
bounded recent run statistics, operator enablement capabilities, and read-only
per-repository scheduling policy from `.github/workflows/weights.json`.
*/
export async function githubWorkflowsView(
    repositoryRoot: string | undefined,
    options: GithubWorkflowsViewOptions = {}
): Promise<ControlApiGithubResponse> {
    const root = repositoryRoot ?? DEFAULT_REPO_ROOT;
    const actorRole = options.actorRole ?? "operator";
    const catalog = new GithubWorkflowRepository(root).readWorkflowCatalog();
    const scheduling = readGithubSchedulingPolicy(root, catalog.workflows);

    if (catalog.status !== "valid") {
        const runtimeMessage =
            catalog.status === "invalid"
                ? "Workflow YAML definitions under .github/workflows could not be parsed."
                : ".github/workflows directory is missing or unreadable.";
        return unavailableGithubResponse({
            catalogStatus: catalog.status,
            totalWorkflows: null,
            workflows: [],
            runtimeStatus: catalog.status === "invalid" ? "invalid" : "unavailable",
            runtimeMessage,
            repository: null,
            scheduling,
            capabilities: buildGithubCapabilities({
                actorRole,
                catalogValid: false,
                runtimeFactsAvailable: false,
                runtimeMessage,
                hasToken: false,
                scheduling
            })
        });
    }

    const binding = resolveGithubRuntimeBinding(root, catalog.workflows, options);
    if (!binding.available) {
        return unavailableGithubResponse({
            catalogStatus: "valid",
            totalWorkflows: catalog.workflows.length,
            workflows: binding.unavailableWorkflows,
            runtimeStatus: binding.runtimeStatus,
            runtimeMessage: binding.runtimeMessage,
            repository: binding.repository,
            scheduling,
            capabilities: buildGithubCapabilities({
                actorRole,
                catalogValid: true,
                runtimeFactsAvailable: false,
                runtimeMessage: binding.runtimeMessage,
                hasToken: false,
                scheduling
            })
        });
    }

    const adapter = options.actionsAdapter ?? githubActionsAdapterState.override ?? new GithubActionsAdapter();

    const isTestOverride = Boolean(githubActionsAdapterState.override || options.actionsAdapter);
    const cacheKey = `${binding.owner}/${binding.repo}:${binding.token ? "auth" : "anon"}`;
    const now = Date.now();
    const cached = isTestOverride ? undefined : GITHUB_SNAPSHOT_CACHE.get(cacheKey);

    try {
        let snapshot: GithubActionsRuntimeSnapshot;
        if (cached && now - cached.timestamp < GITHUB_SNAPSHOT_CACHE_TTL_MS) {
            snapshot = cached.snapshot;
        } else {
            snapshot = await adapter.fetchRuntimeSnapshot(binding.owner, binding.repo, { token: binding.token, limit: 30 });
            if (!isTestOverride) {
                GITHUB_SNAPSHOT_CACHE.set(cacheKey, {
                    timestamp: Date.now(),
                    snapshot
                });
            }
        }
        const projected = projectGithubWorkflows(catalog.workflows, snapshot);

        return {
            schema: CONTROL_API_GITHUB_SCHEMA_ID,
            source: GITHUB_WORKFLOW_YAML_SOURCE,
            readOnly: false,
            capabilities: buildGithubCapabilities({
                actorRole,
                catalogValid: true,
                runtimeFactsAvailable: true,
                runtimeMessage: null,
                hasToken: Boolean(binding.token),
                scheduling
            }),
            catalogStatus: "valid",
            totalWorkflows: catalog.workflows.length,
            workflows: projected.workflows,
            runtimeFactsAvailable: true,
            runtimeStatus: "available",
            runtimeMessage: null,
            repository: binding.repository,
            stats: snapshot.stats,
            recentRuns: snapshot.runs,
            scheduling
        } satisfies ControlApiGithubResponse;
    } catch (error: unknown) {
        const rawMessage = errorMessage(error);
        const isAuthFailure = error instanceof GithubActionsApiError && error.status === 401;
        const runtimeMessage = `GitHub Actions API error: ${rawMessage}`;

        return unavailableGithubResponse({
            catalogStatus: "valid",
            totalWorkflows: binding.unavailableWorkflows.length,
            workflows: binding.unavailableWorkflows,
            runtimeStatus: isAuthFailure ? "invalid" : "unavailable",
            runtimeMessage,
            repository: binding.repository,
            scheduling,
            capabilities: buildGithubCapabilities({
                actorRole,
                catalogValid: true,
                runtimeFactsAvailable: false,
                runtimeMessage,
                hasToken: Boolean(binding.token),
                scheduling
            })
        });
    }
}

function invalidateSnapshotCacheForRepository(owner: string, repository: string): void {
    GITHUB_SNAPSHOT_CACHE.delete(`${owner}/${repository}:auth`);
    GITHUB_SNAPSHOT_CACHE.delete(`${owner}/${repository}:anon`);
}

/**
The GitHub Actions workflow that matches the catalog definition and may be
written, or the reason the write must not proceed.

The resolved workflow's state is narrowed to the mutable vocabulary the
resolver proved it belongs to, so a caller that publishes the previous
state cannot widen it back to whatever GitHub happened to say.
*/
function resolveMutableGithubWorkflow(
    apiWorkflows: readonly GithubApiWorkflow[],
    definition: { readonly id: string; readonly path: string },
    expectedState: string,
    repository: string
):
    | { readonly ok: true; readonly workflow: GithubApiWorkflow & { readonly state: GithubWorkflowMutableState } }
    | {
          readonly ok: false;
          readonly failure: { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };
      } {
    const matchingWorkflows = apiWorkflows.filter((entry) => entry.path === definition.path);
    if (matchingWorkflows.length === 0) {
        return {
            ok: false,
            failure: {
                ok: false,
                status: 404,
                code: "autodev_control_github_workflow_not_observed",
                message: `Workflow "${definition.path}" was not observed in GitHub Actions for ${repository}.`
            }
        };
    }
    if (matchingWorkflows.length > 1) {
        return {
            ok: false,
            failure: {
                ok: false,
                status: 409,
                code: "autodev_control_github_ambiguous_workflow",
                message: `Multiple GitHub Actions workflows matched canonical path "${definition.path}" for ${repository}.`
            }
        };
    }
    const workflow = matchingWorkflows[0]!;
    if (!isMutableGithubWorkflowState(workflow.state)) {
        return {
            ok: false,
            failure: {
                ok: false,
                status: 409,
                code: "autodev_control_github_state_not_mutable",
                message: `Workflow "${definition.id}" is in non-mutable GitHub Actions state "${workflow.state}".`
            }
        };
    }
    if (workflow.state !== expectedState) {
        return {
            ok: false,
            failure: {
                ok: false,
                status: 409,
                code: "autodev_control_github_state_conflict",
                message: `Workflow "${definition.id}" is currently "${workflow.state}" (expected "${expectedState}"); reload and retry.`
            }
        };
    }
    return { ok: true, workflow: { ...workflow, state: workflow.state } };
}

/**
Operator-only workflow enable/disable write against the GitHub Actions API
with server-resolved workflow identity, pre-write compare-and-swap on
`expectedState`, and independent post-write re-read confirmation.
*/
export async function updateGithubWorkflowEnablement(
    repositoryRoot: string | undefined,
    workflowId: string,
    request: ControlApiGithubWorkflowEnablementPatchRequest,
    actorId: string,
    options: GithubWorkflowsViewOptions = {}
): Promise<GithubMutationResult<ControlApiGithubWorkflowEnablementPatchResponse>> {
    const root = repositoryRoot ?? DEFAULT_REPO_ROOT;
    const catalog = new GithubWorkflowRepository(root).readWorkflowCatalog();
    if (catalog.status !== "valid") {
        return {
            ok: false,
            status: 503,
            code: "autodev_control_github_catalog_unavailable",
            message: "Workflow catalog under .github/workflows is unavailable or invalid."
        };
    }

    const definition = catalog.workflows.find((entry) => entry.id === workflowId);
    if (!definition) {
        return {
            ok: false,
            status: 404,
            code: "autodev_control_github_unknown_workflow",
            message: `Workflow "${workflowId}" is not declared under .github/workflows.`
        };
    }

    const binding = resolveGithubRuntimeBinding(root, catalog.workflows, options);
    if (!binding.available) {
        // An invalid binding is a configuration the operator must fix; an
        // unavailable binding is a missing runtime. The two carry different
        // HTTP statuses, so they carry different codes: one code has one
        // status.
        const isInvalid = binding.runtimeStatus === "invalid";
        return {
            ok: false,
            status: isInvalid ? 422 : 503,
            code: isInvalid ? "autodev_control_github_runtime_invalid" : "autodev_control_github_runtime_unavailable",
            message: binding.runtimeMessage
        };
    }

    if (!binding.token) {
        return {
            ok: false,
            status: 403,
            code: "autodev_control_github_token_required",
            message: "AUTODEV_GITHUB_TOKEN is required for GitHub workflow enablement writes; anonymous access is read-only."
        };
    }

    const adapter = options.actionsAdapter ?? githubActionsAdapterState.override ?? new GithubActionsAdapter();

    try {
        // Fresh uncached read from GitHub Actions; match strictly by exact
        // canonical workflow path (never basename fallback).
        const apiWorkflows = await adapter.listWorkflows(binding.owner, binding.repo, binding.token);
        const resolved = resolveMutableGithubWorkflow(apiWorkflows, definition, request.expectedState, binding.repository);
        if (!resolved.ok) {
            return resolved.failure;
        }
        const apiWorkflow = resolved.workflow;

        await adapter.setWorkflowEnabled(binding.owner, binding.repo, apiWorkflow.id, request.enabled, binding.token);

        // Independently re-read the workflow via uncached GitHub Actions API
        // call and verify canonical identity as well as resulting state.
        const reobserved = await adapter.getWorkflow(binding.owner, binding.repo, apiWorkflow.id, binding.token);
        if (reobserved.id !== apiWorkflow.id || reobserved.path !== definition.path) {
            return {
                ok: false,
                status: 502,
                code: "autodev_control_github_unconfirmed",
                message: `Post-write GitHub Actions re-read returned mismatched workflow identity "${reobserved.path}" (expected "${definition.path}").`
            };
        }
        const observedState = githubWorkflowState(reobserved.state);
        const isConfirmed = request.enabled
            ? observedState === "active"
            : observedState === "disabled_manually" || observedState === "disabled_inactivity";

        if (!isConfirmed) {
            return {
                ok: false,
                status: 502,
                code: "autodev_control_github_unconfirmed",
                message: `GitHub Actions reported state "${observedState}" after requesting ${request.enabled ? "enable" : "disable"} for "${definition.id}".`
            };
        }

        return {
            ok: true,
            data: {
                schema: CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
                repository: binding.repository,
                workflowId: definition.id,
                actionsWorkflowId: apiWorkflow.id,
                enabled: request.enabled,
                previousState: apiWorkflow.state,
                observedState,
                confirmed: true,
                actor: actorId
            }
        };
    } catch (error: unknown) {
        if (error instanceof GithubActionsApiError) {
            const status = [401, 403, 404, 429].includes(error.status) ? error.status : 502;
            return {
                ok: false,
                status,
                code: githubActionsApiErrorCode(error.status),
                message: `${error.message} (GitHub Actions API error code: ${error.code})`
            };
        }
        return {
            ok: false,
            status: 502,
            code: "autodev_control_github_api_error",
            message: `GitHub Actions API error: ${errorMessage(error)}`
        };
    } finally {
        // Always invalidate cached snapshots on any mutation attempt — including
        // ambiguous, conflicted, unconfirmed, or failed writes — so the next
        // GitHub workflow read performs a fresh uncached read.
        invalidateSnapshotCacheForRepository(binding.owner, binding.repo);
    }
}

/**
Operator-only managed job enablement write against `.github/workflows/weights.json`
with compare-and-swap on `expectedRevision` and independent post-write re-read.
*/
export function updateGithubManagedJobPolicy(
    repositoryRoot: string | undefined,
    jobId: string,
    request: ControlApiGithubManagedJobPatchRequest,
    actorId: string
): GithubMutationResult<ControlApiGithubManagedJobPatchResponse> {
    const root = repositoryRoot ?? DEFAULT_REPO_ROOT;
    try {
        const result = updateGithubManagedJobEnablement(root, jobId, {
            enabled: request.enabled,
            expectedRevision: request.expectedRevision
        });
        if (!result.confirmed) {
            return {
                ok: false,
                status: 502,
                code: "autodev_control_github_unconfirmed",
                message: `Managed job "${jobId}" did not confirm requested state after writing .github/workflows/weights.json.`
            };
        }
        return {
            ok: true,
            data: {
                schema: CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
                jobId: result.jobId,
                workflowId: result.workflowId,
                enabled: result.enabled,
                previous: result.previous,
                revision: result.revision,
                observedEnabled: result.observedEnabled,
                confirmed: result.confirmed,
                policyScope: "local_checkout",
                remoteApplied: false,
                actor: actorId
            }
        };
    } catch (error: unknown) {
        if (error instanceof GithubManagedJobConflictError) {
            return {
                ok: false,
                status: 409,
                code: "autodev_control_github_job_revision_conflict",
                message: error.message
            };
        }
        if (error instanceof GithubManagedJobUnknownError) {
            return {
                ok: false,
                status: 404,
                code: "autodev_control_github_unknown_job",
                message: error.message
            };
        }
        if (error instanceof GithubManagedJobPolicyError) {
            return {
                ok: false,
                status: 422,
                code: "autodev_control_github_policy_invalid",
                message: error.message
            };
        }
        return {
            ok: false,
            status: 500,
            code: "autodev_control_github_policy_error",
            message: errorMessage(error)
        };
    }
}
