// Generated from Incur's OpenAPI document. Do not edit directly.

export interface paths {
    "/get-router-status": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read current operational Router status without historical telemetry or routing event bodies.
        */
        get: operations["getGetRouterStatus"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-runtime-status": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the source-backed Runtime lifecycle, concurrency, live activity, and telemetry observation status.
        */
        get: operations["getGetRuntimeStatus"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-qualification-status": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the last recorded qualification report and whether it is stale for the installed Runtime generation.
        */
        get: operations["getGetQualificationStatus"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-control-api-contract": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the current Control API contract identifier and version.
        */
        get: operations["getGetControlApiContract"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-model-catalog": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read operator-assigned and currently discovered provider models with catalog display names, enablement, and convergence status.
        */
        get: operations["getGetModelCatalog"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-mcp-catalog": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the canonical MCP declarations and workspace-scoped gateway trust state.
        */
        get: operations["getGetMcpCatalog"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/update-mcp-server": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
        Update one MCP server's launch configuration in the canonical declaration using a compare-and-swap on its revision. The Runtime applies the projection and reconciles the shared gateway before returning the resulting state. Requires an operator.
        */
        patch: operations["patchUpdateMcpServer"];
        trace?: never;
    };
    "/get-tools-catalog": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the canonical tool catalog with source authority, role exposure, and source-observation status.
        */
        get: operations["getGetToolsCatalog"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-agents": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read configured agent roles, prompt availability, provider eligibility, and Runtime enablement state.
        */
        get: operations["getGetAgents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/update-agent-enablement": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
        Update one Agent's Runtime-owned enablement state using a compare-and-swap on its revision. The Router persists the mutation before returning its reconciliation state. Requires an operator.
        */
        patch: operations["patchUpdateAgentEnablement"];
        trace?: never;
    };
    "/get-hooks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the canonical hook declaration for the Runtime-managed Codex target.
        */
        get: operations["getGetHooks"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-evaluations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read a bounded window of retained evaluation results from the telemetry store.
        */
        get: operations["getGetEvaluations"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-model-providers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read current AutoDev Router provider enablement, priorities, assigned and effective models and reasoning effort, discovered models, eligibility, capacity limits, and model-API host readiness for one role.
        */
        get: operations["getListModelProviders"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/update-provider-routing": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
        Change canonical Router settings for one provider: global enablement, orchestrator or subagent priority, assigned model and reasoning effort, or a named subagent model. To direct a child task, update the routing policy first, then create and manage it with the XACPX tools.
        */
        patch: operations["patchUpdateProviderRouting"];
        trace?: never;
    };
    "/get-session-diagnostics": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read a bounded, redacted diagnostics report for one session or thread from the Runtime diagnostics engine. Prompt bodies and credentials are not returned.
        */
        get: operations["getGetSessionDiagnostics"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-recent-sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        List the newest bounded session summaries from the Runtime diagnostics engine.
        */
        get: operations["getListRecentSessions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-recent-session-scan": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the bounded fleet diagnostics scan from the Runtime diagnostics engine.
        */
        get: operations["getGetRecentSessionScan"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-hook-denials": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the Runtime's PreToolUse denial summary for a bounded number of days.
        */
        get: operations["getListHookDenials"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-recovery-diagnostics": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read retained XACPX coordinator, command lease, and specialized turn recovery evidence.
        */
        get: operations["getGetRecoveryDiagnostics"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-delegated-task-lookup": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the retained, bounded lifecycle evidence for one delegated task.
        */
        get: operations["getGetDelegatedTaskLookup"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-change-attribution": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read scoped, privacy-filtered file and commit change attribution evidence.
        */
        get: operations["getGetChangeAttribution"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-workspace-catalog": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the canonical workspace catalog with configuration health, runtime observations and reconciliation history.
        */
        get: operations["getListWorkspaceCatalog"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/update-workspace-catalog-entry": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
        Update one workspace's canonical configuration using the revision returned by the workspace catalog. Requires an operator.
        */
        patch: operations["patchUpdateWorkspaceCatalogEntry"];
        trace?: never;
    };
    "/get-github-workflows": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the GitHub Actions workflow catalog, the observed Actions runtime state, the bounded recent run sample, the operator write capabilities, and the local scheduler policy for AutoDev-managed jobs.
        */
        get: operations["getGetGithubWorkflows"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/update-github-workflow-enablement": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
        Enable or disable one GitHub Actions workflow with a compare-and-swap on its observed state, and an independent re-read that confirms the resulting state. Requires an operator.
        */
        patch: operations["patchUpdateGithubWorkflowEnablement"];
        trace?: never;
    };
    "/update-github-managed-job-enablement": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
        Enable or disable one AutoDev-managed GitHub Actions job in .github/workflows/weights.json with a compare-and-swap on the policy revision and an independent re-read that confirms the result. Requires an operator.
        */
        patch: operations["patchUpdateGithubManagedJobEnablement"];
        trace?: never;
    };
    "/list-chatgpt-conversation-aliases": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        List verified ChatGPT conversation identities retained for diagnostics lookup.
        */
        get: operations["getListChatgptConversationAliases"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/begin-chatgpt-conversation-verification": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Create a single-use, expiring challenge that verifies read-only diagnostics identity for one ChatGPT conversation. Set submit to true only to send the challenge in the explicitly selected idle browser tab; it does not enroll the tab for /goal continuation.
        */
        post: operations["postBeginChatgptConversationVerification"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-chatgpt-conversation-lookup": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Resolve a ChatGPT conversation UUID or supported URL using retained, challenge-verified identity evidence.
        */
        get: operations["getGetChatgptConversationLookup"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-session-investigation-comparison": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Compare observed tool-call, token, file-read, search, and code-context metrics for two sessions. Missing observations remain missing; the comparison is descriptive and does not establish causation.
        */
        get: operations["getGetSessionInvestigationComparison"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-external-workspace-admissions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the current external conversation workspace bindings and pending admission requests.
        */
        get: operations["getListExternalWorkspaceAdmissions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/admit-external-workspace": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Admit a verified external conversation digest to an authorized workspace. Requires an operator and the current admission revision.
        */
        post: operations["postAdmitExternalWorkspace"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/revoke-external-workspace": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Revoke an external conversation workspace binding. Requires an operator and the current admission revision.
        */
        post: operations["postRevokeExternalWorkspace"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-chatgpt-goal-status": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the global ChatGPT goal status and list, including verified workspace bindings and settlement evidence.
        */
        get: operations["getGetChatgptGoalStatus"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-chatgpt-goal-probes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read recent ChatGPT goal diagnostic probe evidence.
        */
        get: operations["getListChatgptGoalProbes"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-chatgpt-goal-receipt": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the last operator clear receipt for one ChatGPT goal record.
        */
        get: operations["getGetChatgptGoalReceipt"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/pause-chatgpt-goal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Pause a ChatGPT goal at its expected revision. Requires an operator.
        */
        post: operations["postPauseChatgptGoal"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/resume-chatgpt-goal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Resume a ChatGPT goal at its expected revision after verifying settled workspace work. Requires an operator.
        */
        post: operations["postResumeChatgptGoal"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/cancel-chatgpt-goal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Cancel a ChatGPT goal at its expected revision. Requires an operator.
        */
        post: operations["postCancelChatgptGoal"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/archive-chatgpt-goal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Clear a settled ChatGPT goal with a settlement note at its expected revision. Requires an operator.
        */
        post: operations["postArchiveChatgptGoal"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/reconcile-chatgpt-goal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Reconcile an ambiguous ChatGPT goal continuation dispatch at its expected revision. Requires an operator.
        */
        post: operations["postReconcileChatgptGoal"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: never;
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getGetRouterStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            schema?: string;
                            router?: string;
                            pid?: number;
                            routerInstanceId?: string;
                            startedAt?: string;
                            routing?: {
                                enabledOrchestratorProviders?: string[];
                                enabledSubagentProviders?: string[];
                                incapableOrchestratorProviders?: string[];
                                disabledModels?: string[];
                                providerGroups?: {
                                    [key: string]: unknown[];
                                };
                                priorities?: {
                                    [key: string]: {
                                        [key: string]: unknown;
                                    };
                                };
                            };
                            providers?: {
                                [key: string]: {
                                    orchestratorEnabled?: boolean;
                                    orchestratorCapable?: boolean;
                                    subagentEnabled?: boolean;
                                    status?: string;
                                    orchestratorStatus?: string;
                                    subagentStatus?: string;
                                    routingPriority?: string;
                                    active?: number;
                                    inFlightRequests?: number;
                                    failureStreak?: number;
                                    probeFailureStreak?: number;
                                    lastFailure?: {
                                        class?: string;
                                        status?: number;
                                    } | null;
                                    cooldownRemainingMs?: number;
                                    cooldownResetsAt?: string | null;
                                    cooldownKind?: string | null;
                                    cooldownFailureClass?: string | null;
                                    cooldownUntil?: string | null;
                                    lastResortEligible?: boolean;
                                    modelCooldowns?: {
                                        [key: string]: unknown;
                                    };
                                    limits?: {
                                        [key: string]: unknown;
                                    };
                                    effectiveLimits?: unknown;
                                    effectiveLimit?: unknown;
                                    liveLimits?: unknown;
                                    liveLimit?: unknown;
                                    rateLimit?: unknown;
                                    configuredModels?: unknown;
                                    capabilities?: unknown;
                                };
                            };
                            limits?: {
                                [key: string]: unknown;
                            };
                            concurrency?: {
                                effectivePerSessionLimit?: unknown;
                                activeSessions?: unknown;
                                activeSubagentThreads?: unknown;
                                denials?: unknown;
                                denialsByReason?: {
                                    [key: string]: unknown;
                                };
                                lastDenial?: {
                                    [key: string]: unknown;
                                };
                                processFallbackEnforcement?: unknown;
                                processFallbackActiveThreads?: unknown;
                            };
                            inFlightRequests?: {
                                [key: string]: number;
                            };
                            liveActivity?: number;
                            agents?: {
                                schema?: unknown;
                                canonicalLiveCount?: unknown;
                                byState?: unknown;
                                liveByKind?: unknown;
                                liveByRole?: unknown;
                                liveByOrigin?: unknown;
                                liveByProvider?: unknown;
                                liveByModel?: unknown;
                                liveByWorkspace?: unknown;
                                missingProvider?: unknown;
                                missingModel?: unknown;
                                slotVsAgent?: unknown;
                                reconciledWithConcurrency?: unknown;
                            };
                            error?: {
                                message?: unknown;
                                code?: unknown;
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetRuntimeStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-runtime-v3";
                            routerInstanceId: string;
                            readonly lifecycle: {
                                /**
                                @enum {string}
                                */
                                state: "ready" | "draining";
                                draining: boolean;
                                changedAt: string;
                                activeResponseRequests: number;
                            };
                            readonly concurrency: {
                                scope?: string;
                                /**
                                @enum {string}
                                */
                                configSource?: "stored_override" | "config_file" | "default";
                                /**
                                @enum {string}
                                */
                                configFileSource?: "default_codex_home" | "env_override";
                                configFileExists?: boolean;
                                maxConcurrentThreadsPerSession?: number | null;
                                effectivePerSessionLimit?: number | null;
                                activeSubagentThreads?: number;
                                activeSessions?: number;
                                denials?: number;
                                readonly denialsByReason?: {
                                    [key: string]: number;
                                };
                                lastDenial?:
                                    | ({
                                          requestId?: string;
                                          role?: string;
                                          requestedModel?: string;
                                          reason?: string;
                                          timestamp?: string;
                                      } & {
                                          [key: string]: unknown;
                                      })
                                    | null;
                                revision?: number;
                            };
                            inFlightRequestCount: number;
                            liveAgents: {
                                count: number;
                                readonly byRole: {
                                    [key: string]: number;
                                };
                                readonly byProvider: {
                                    [key: string]: number;
                                };
                                readonly byModel: {
                                    [key: string]: number;
                                };
                                readonly byWorkspace: {
                                    [key: string]: number;
                                };
                                readonly byProviderRole: {
                                    [key: string]: {
                                        [key: string]: number;
                                    };
                                };
                                readonly byModelRole: {
                                    [key: string]: {
                                        [key: string]: number;
                                    };
                                };
                                missingProvider: number;
                                missingModel: number;
                            } | null;
                            liveSessions: {
                                readonly identitiesObserved: {
                                    sessionId: string;
                                    /**
                                    @enum {string}
                                    */
                                    state: "active" | "tool_wait" | "user_wait" | "subagent_wait" | "resumed";
                                    lastActivityAt: number;
                                    provider: string | null;
                                    model: string | null;
                                    role: string | null;
                                    clientSurface:
                                        | (
                                              | "codex_desktop"
                                              | "codex_cli"
                                              | "codex_exec"
                                              | "codex_vscode"
                                              | "claude_code"
                                              | "minimax_code"
                                              | "chatgpt"
                                              | "other"
                                          )
                                        | null;
                                }[];
                                identifiedSessionCount: number;
                                partial: boolean;
                                unattributedLiveActivityCount: number;
                            } | null;
                            readonly telemetry?: {
                                readonly signals: {
                                    /**
                                    @enum {string}
                                    */
                                    id:
                                        | "logical-request"
                                        | "provider-attempt"
                                        | "agent-launch"
                                        | "git-commit"
                                        | "skill-event"
                                        | "context-compaction"
                                        | "provider-hop"
                                        | "provider-latency"
                                        | "served-model";
                                    /**
                                    @enum {string}
                                    */
                                    availability: "published" | "not-published";
                                    reason: string | null;
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetQualificationStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-qualification-v1";
                            /**
                            @constant
                            */
                            readOnly: true;
                            generation: string | null;
                            stale: boolean;
                            run: {
                                runId: string;
                                generation: string;
                                startedAt: string;
                                completedAt: string | null;
                                /**
                                @enum {string}
                                */
                                status: "passed" | "failed" | "blocked" | "unsupported" | "untested";
                                readonly areas: (
                                    | "runtime"
                                    | "config"
                                    | "gateway"
                                    | "identity"
                                    | "routing"
                                    | "xacpx"
                                    | "commands"
                                    | "goals"
                                    | "workspaces"
                                    | "browser"
                                )[];
                                readonly counts: {
                                    passed: number;
                                    failed: number;
                                    blocked: number;
                                    unsupported: number;
                                    untested: number;
                                };
                                readonly checks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    area:
                                        | "runtime"
                                        | "config"
                                        | "gateway"
                                        | "identity"
                                        | "routing"
                                        | "xacpx"
                                        | "commands"
                                        | "goals"
                                        | "workspaces"
                                        | "browser";
                                    title: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "passed" | "failed" | "blocked" | "unsupported" | "untested";
                                    generation: string;
                                    observedAt: string;
                                    detail?: string;
                                    remediation?: string;
                                }[];
                            } | null;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetControlApiContract: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-api-contract-v1";
                            /**
                            @constant
                            */
                            version: 59;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetModelCatalog: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-models-v2";
                            source: string;
                            readonly models: {
                                id: string;
                                provider: string;
                                readonly tiers: string[];
                                displayName: string | null;
                                readonly enablement: {
                                    enabled: boolean;
                                    mutable: boolean;
                                    readonly convergence: {
                                        /**
                                        @enum {string}
                                        */
                                        convergence: "converged" | "pending" | "error" | "not-observed";
                                        desiredGeneration: string | null;
                                        observedGeneration: string | null;
                                        lastApplyAt: string | null;
                                        lastObservationAt: string | null;
                                        lastError: string | null;
                                        explanation: string;
                                    };
                                };
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetMcpCatalog: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-mcps-v3";
                            /**
                            @constant
                            */
                            source: ".rulesync/mcp.jsonc";
                            revision: string | null;
                            readOnly: boolean;
                            valid: boolean | null;
                            readonly issues: {
                                location: string;
                                message: string;
                            }[];
                            readonly servers: {
                                name: string;
                                enabled: boolean | null;
                                /**
                                @enum {string}
                                */
                                transport: "stdio" | "http" | "unknown";
                                readonly targetOverrides: {
                                    target: string;
                                    enabled: boolean;
                                    defaultToolsApprovalMode?: string;
                                    readonly enabledTools?: string[];
                                }[];
                                command?: string;
                                readonly args?: string[];
                                url?: string;
                                readonly envKeys?: string[];
                                cwd?: string;
                                defaultToolsApprovalMode?: string;
                                declared: boolean;
                                readonly roles: unknown[];
                                readonly approvedCatalogues?: {
                                    home: string;
                                    /**
                                    @enum {string}
                                    */
                                    state: "approved" | "pending" | "unavailable" | "unknown";
                                    approvedDigest: string | null;
                                    proposedDigest: string | null;
                                    approvedPath: string;
                                }[];
                            }[];
                            readonly gateway: {
                                label: string;
                                installed: boolean;
                                ready: boolean;
                                port: number | null;
                                readinessUrl: string | null;
                                generation: string | null;
                                workspace: string | null;
                                role: string;
                                readonly roles: string[];
                                readonly surfaces: {
                                    role: string;
                                    url: string;
                                }[];
                                reviewed: {
                                    [key: string]: string[];
                                };
                                grants: {
                                    [key: string]: string[];
                                };
                                error: string | null;
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    patchUpdateMcpServer: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name: string;
                    expectedRevision: string;
                    launch:
                        | {
                              command?: string | null;
                              args?: string[] | null;
                              cwd?: string | null;
                              url?: string | null;
                              bearerTokenEnvVar?: string | null;
                              httpHeaders?: {
                                  [key: string]: string;
                              } | null;
                          }
                        | string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-mcp-server-patch-v2";
                            name: string;
                            target: string;
                            revision: string;
                            changed: boolean;
                            readonly launch: {
                                name: string;
                                command: string | null;
                                readonly args: string[];
                                cwd: string | null;
                                url: string | null;
                                bearerTokenEnvVar: string | null;
                                readonly httpHeaderNames: string[];
                            };
                            readonly reconciliation: {
                                readonly status: {
                                    /**
                                    @enum {string}
                                    */
                                    convergence: "converged" | "pending" | "error" | "not-observed";
                                    desiredGeneration: string | null;
                                    observedGeneration: string | null;
                                    lastApplyAt: string | null;
                                    lastObservationAt: string | null;
                                    lastError: string | null;
                                    explanation: string;
                                };
                                readonly history: {
                                    action: string;
                                    resource: string;
                                    timestamp: string;
                                    actor: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "ok" | "denied" | "error";
                                    reason: string | null;
                                    readonly changes: {
                                        desiredGeneration: string | null;
                                        observedGeneration: string | null;
                                        restartRequired: boolean;
                                    };
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetToolsCatalog: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-tools-v2";
                            source: string;
                            /**
                            @constant
                            */
                            readOnly: true;
                            /**
                            @enum {string}
                            */
                            coverage: "complete" | "partial" | "unavailable" | "unknown";
                            /**
                            @enum {string}
                            */
                            validity: "valid" | "invalid" | "not-observed";
                            executionContractObserved: boolean;
                            totalTools: number | null;
                            readonly tools: {
                                name: string;
                                /**
                                @enum {string}
                                */
                                source: "native" | "mcp" | "plugin";
                                /**
                                @enum {string}
                                */
                                sourceAuthority: "rulesync-mcp" | "rulesync-plugin" | "execution-contract" | "codex-native";
                                server?: string;
                                description?: string;
                                readonly exposedRoles: string[];
                                /**
                                @enum {string}
                                */
                                availability: "configured" | "not-observed" | "invalid";
                                readonly canonicalEditSurface?: {
                                    /**
                                    @enum {string}
                                    */
                                    section: "mcps" | "agents" | "prompts";
                                    identifier: string;
                                    label?: string;
                                };
                                readonly usage?: {
                                    calls: number | null;
                                    errors: number | null;
                                    p95DurationMs: number | null;
                                    callsPartial: boolean;
                                    errorsPartial: boolean;
                                    observed: boolean;
                                };
                            }[];
                            usageLink: string;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetAgents: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-agents-v2";
                            source: string;
                            /**
                            @constant
                            */
                            readOnly: false;
                            executionContractObserved: boolean;
                            totalAgents: number | null;
                            readonly agents: {
                                id: string;
                                role: string;
                                /**
                                @enum {string}
                                */
                                kind: "orchestrator" | "leaf";
                                readOnly: boolean;
                                configured: boolean;
                                valid: boolean | null;
                                status: unknown;
                                /**
                                @enum {string}
                                */
                                convergence: "converged" | "pending" | "error" | "not-observed";
                                enablement:
                                    | {
                                          /**
                                    @constant
                                    */
                                          kind: "observed";
                                          enabled: boolean;
                                          /**
                                    @constant
                                    */
                                          mutable: true;
                                          revision: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          kind: "unavailable";
                                          enabled: null;
                                          /**
                                    @constant
                                    */
                                          mutable: false;
                                          reason: string;
                                      };
                                primaryModel: string;
                                readonly allowedProviders: string[];
                                readonly mcps: string[];
                                readonly skills: string[];
                                hasPrompt: boolean;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    patchUpdateAgentEnablement: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    role: string;
                    enabled: boolean;
                    expectedRevision: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-agent-enablement-v1";
                            role: string;
                            enabled: boolean;
                            previous: boolean;
                            revision: string;
                            actor: string;
                            readonly reconciliation: {
                                readonly status: {
                                    /**
                                    @enum {string}
                                    */
                                    convergence: "converged" | "pending" | "error" | "not-observed";
                                    desiredGeneration: string | null;
                                    observedGeneration: string | null;
                                    lastApplyAt: string | null;
                                    lastObservationAt: string | null;
                                    lastError: string | null;
                                    explanation: string;
                                };
                                readonly history: {
                                    action: string;
                                    resource: string;
                                    timestamp: string;
                                    actor: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "ok" | "denied" | "error";
                                    reason: string | null;
                                    readonly changes: {
                                        desiredGeneration: string | null;
                                        observedGeneration: string | null;
                                        restartRequired: boolean;
                                    };
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetHooks: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-hooks-v2";
                            source: string;
                            /**
                            @constant
                            */
                            readOnly: true;
                            valid: boolean | null;
                            readonly issues: {
                                location: string;
                                message: string;
                            }[];
                            revision: string | null;
                            sourceText: string | null;
                            target: string;
                            readonly events: {
                                /**
                                @enum {string}
                                */
                                event:
                                    | "sessionStart"
                                    | "sessionEnd"
                                    | "preToolUse"
                                    | "postToolUse"
                                    | "beforeSubmitPrompt"
                                    | "stop"
                                    | "stopCancelled"
                                    | "permissionRequest"
                                    | "subagentStart"
                                    | "subagentStop"
                                    | "preCompact"
                                    | "postCompact";
                                /**
                                @enum {string}
                                */
                                origin: "shared" | "target";
                                readonly actions: {
                                    /**
                                    @constant
                                    */
                                    type: "command";
                                    command: string;
                                    matcher?: string;
                                    statusMessage?: string;
                                }[];
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetEvaluations: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-evaluations-v1";
                            source: string;
                            readOnly: boolean;
                            totalEvaluations: number;
                            truncated: boolean;
                            readonly evaluations: {
                                id: string;
                                spanId?: string;
                                agentRole: string;
                                promptName?: string;
                                model: string;
                                readonly metrics: {
                                    name: string;
                                    value: number;
                                    threshold?: number;
                                    pass: boolean | null;
                                }[];
                                passed: boolean | null;
                                timestamp: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListModelProviders: {
        parameters: {
            query?: {
                role?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            observedAt: string;
                            role: string;
                            /**
                            @enum {string}
                            */
                            scope: "orchestrator" | "subagent";
                            roleEnabled: boolean;
                            selection: {
                                provider: string;
                                model: string | null;
                                reasoningEffort: string | null;
                            } | null;
                            providers: {
                                id: string;
                                enabled: boolean;
                                enabledForScope: boolean;
                                priorities: {
                                    orchestrator: {
                                        configured: (1 | 2 | 3 | "auto" | "disabled") | null;
                                        effectiveGroup: number | null;
                                    };
                                    subagent: {
                                        configured: (1 | 2 | 3 | "auto" | "disabled") | null;
                                        effectiveGroup: number | null;
                                    };
                                };
                                assigned: {
                                    model: string | null;
                                    modelSource: string;
                                    reasoningEffort: string | null;
                                };
                                effective: {
                                    model: string;
                                    reasoningEffort: string | null;
                                    selected: boolean;
                                } | null;
                                eligibility: {
                                    status: string;
                                    reason: string | null;
                                    detail: string | null;
                                };
                                discovery: {
                                    status: string;
                                    models: {
                                        [key: string]: unknown;
                                    }[];
                                };
                                capacity: {
                                    maxConcurrentRequests: number | null;
                                    limits: {
                                        [key: string]: unknown;
                                    } | null;
                                };
                                modelApi: unknown | null;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    patchUpdateProviderRouting: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    provider: string;
                    enabled?: boolean;
                    /**
                    @enum {string}
                    */
                    scope?: "orchestrator" | "subagent";
                    agentRole?: string;
                    priority?: 1 | 2 | 3 | "auto" | "disabled";
                    model?: string | null;
                    reasoningEffort?: string | null;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data:
                            | {
                                  observedAt: string;
                                  role: string;
                                  /**
                            @enum {string}
                            */
                                  scope: "orchestrator" | "subagent";
                                  roleEnabled: boolean;
                                  selection: {
                                      provider: string;
                                      model: string | null;
                                      reasoningEffort: string | null;
                                  } | null;
                                  providers: {
                                      id: string;
                                      enabled: boolean;
                                      enabledForScope: boolean;
                                      priorities: {
                                          orchestrator: {
                                              configured: (1 | 2 | 3 | "auto" | "disabled") | null;
                                              effectiveGroup: number | null;
                                          };
                                          subagent: {
                                              configured: (1 | 2 | 3 | "auto" | "disabled") | null;
                                              effectiveGroup: number | null;
                                          };
                                      };
                                      assigned: {
                                          model: string | null;
                                          modelSource: string;
                                          reasoningEffort: string | null;
                                      };
                                      effective: {
                                          model: string;
                                          reasoningEffort: string | null;
                                          selected: boolean;
                                      } | null;
                                      eligibility: {
                                          status: string;
                                          reason: string | null;
                                          detail: string | null;
                                      };
                                      discovery: {
                                          status: string;
                                          models: {
                                              [key: string]: unknown;
                                          }[];
                                      };
                                      capacity: {
                                          maxConcurrentRequests: number | null;
                                          limits: {
                                              [key: string]: unknown;
                                          } | null;
                                      };
                                      modelApi: unknown | null;
                                  }[];
                              }
                            | (
                                  | {
                                        /**
                            @constant
                            */
                                        schema: "autodev-control-provider-role-v3";
                                        provider: string;
                                        role: unknown;
                                        priority: 1 | 2 | 3 | "auto" | "disabled";
                                        model: string | null;
                                        reasoningEffort?: string | null;
                                        effectiveReasoningEffort?: string | null;
                                        reasoningEffortInForce?: boolean;
                                        readonly supportedReasoningLevels?: string[];
                                        previous: {
                                            priority: 1 | 2 | 3 | "auto" | "disabled";
                                            model: string | null;
                                            reasoningEffort?: string | null;
                                        } | null;
                                        actor: string;
                                        readonly reconciliation: {
                                            readonly status: {
                                                /**
                                    @enum {string}
                                    */
                                                convergence: "converged" | "pending" | "error" | "not-observed";
                                                desiredGeneration: string | null;
                                                observedGeneration: string | null;
                                                lastApplyAt: string | null;
                                                lastObservationAt: string | null;
                                                lastError: string | null;
                                                explanation: string;
                                            };
                                            readonly history: {
                                                action: string;
                                                resource: string;
                                                timestamp: string;
                                                actor: string | null;
                                                /**
                                    @enum {string}
                                    */
                                                outcome: "ok" | "denied" | "error";
                                                reason: string | null;
                                                readonly changes: {
                                                    desiredGeneration: string | null;
                                                    observedGeneration: string | null;
                                                    restartRequired: boolean;
                                                };
                                            }[];
                                        };
                                    }
                                  | {
                                        /**
                            @constant
                            */
                                        schema: "autodev-control-provider-agent-model-v1";
                                        provider: string;
                                        role: string;
                                        model: string | null;
                                        previous: string | null;
                                        actor: string;
                                        readonly reconciliation: {
                                            readonly status: {
                                                /**
                                    @enum {string}
                                    */
                                                convergence: "converged" | "pending" | "error" | "not-observed";
                                                desiredGeneration: string | null;
                                                observedGeneration: string | null;
                                                lastApplyAt: string | null;
                                                lastObservationAt: string | null;
                                                lastError: string | null;
                                                explanation: string;
                                            };
                                            readonly history: {
                                                action: string;
                                                resource: string;
                                                timestamp: string;
                                                actor: string | null;
                                                /**
                                    @enum {string}
                                    */
                                                outcome: "ok" | "denied" | "error";
                                                reason: string | null;
                                                readonly changes: {
                                                    desiredGeneration: string | null;
                                                    observedGeneration: string | null;
                                                    restartRequired: boolean;
                                                };
                                            }[];
                                        };
                                    }
                                  | {
                                        /**
                            @constant
                            */
                                        schema: "autodev-control-provider-enabled-v1";
                                        provider: string;
                                        disabled: boolean;
                                        previous: boolean;
                                        actor: string;
                                        readonly reconciliation: {
                                            readonly status: {
                                                /**
                                    @enum {string}
                                    */
                                                convergence: "converged" | "pending" | "error" | "not-observed";
                                                desiredGeneration: string | null;
                                                observedGeneration: string | null;
                                                lastApplyAt: string | null;
                                                lastObservationAt: string | null;
                                                lastError: string | null;
                                                explanation: string;
                                            };
                                            readonly history: {
                                                action: string;
                                                resource: string;
                                                timestamp: string;
                                                actor: string | null;
                                                /**
                                    @enum {string}
                                    */
                                                outcome: "ok" | "denied" | "error";
                                                reason: string | null;
                                                readonly changes: {
                                                    desiredGeneration: string | null;
                                                    observedGeneration: string | null;
                                                    restartRequired: boolean;
                                                };
                                            }[];
                                        };
                                    }
                              );
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetSessionDiagnostics: {
        parameters: {
            query: {
                sessionId: string;
                includeEfficiency?: boolean | string;
                includeFailures?: boolean | string;
                allFailures?: boolean | string;
                includeItems?: boolean | string;
                itemsLimit?: number;
                itemsOffset?: number;
                includeEvents?: boolean | string;
                eventsLimit?: number;
                eventsOffset?: number;
                changesLimit?: number;
                changesOffset?: number;
                threadId?: string;
                taskScope?: string;
                offline?: boolean | string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-session-diagnostics-v3";
                            found: boolean;
                            requestedId: string;
                            rootSessionId: string | null;
                            clientSurface:
                                | (
                                      | "codex_desktop"
                                      | "codex_cli"
                                      | "codex_exec"
                                      | "codex_vscode"
                                      | "claude_code"
                                      | "minimax_code"
                                      | "chatgpt"
                                      | "other"
                                  )
                                | null;
                            scope?:
                                | {
                                      /**
                                @constant
                                */
                                      kind: "session";
                                      id: string;
                                  }
                                | {
                                      /**
                                @constant
                                */
                                      kind: "task";
                                      id: string;
                                      parentSessionId: string;
                                      workerSession: string;
                                      startedAt: string | null;
                                      endedAt: string | null;
                                      sharedWorker: boolean;
                                  };
                            nativeSession?: {
                                firstObservedAt?: string | null;
                                startedAt: string | null;
                                lastObservedAt: string;
                                endedAt: string | null;
                                lastEvent?: string | null;
                                model: string | null;
                                workspace: string | null;
                                workspaceHistory?: string[];
                                /**
                                @enum {string}
                                */
                                observedTurnsStatus?: "observed" | "partial" | "unavailable";
                                observedTurns?: {
                                    turnKey: string;
                                    startedAt: string;
                                    endedAt: string;
                                    durationMs: number | null;
                                    interTurnMs: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "completed" | "cancelled";
                                    goalId: string | null;
                                    continuationDispatchId: string | null;
                                    observedAt: string;
                                }[];
                            };
                            acpPins?: {
                                sessionId: string;
                                parentSessionId: string | null;
                                acpSessionId: string | null;
                                role: string;
                                provider: string;
                                model: string;
                                servedModel?: string | null;
                                opencliConversationId?: string | null;
                                reasoningEffort: string | null;
                                /**
                                @enum {string}
                                */
                                transport: "acp" | "opencli";
                                cwd: string;
                                createdAt: string;
                                updatedAt: string;
                                closedAt: string | null;
                            }[];
                            delegatedTasks?: {
                                taskId: string;
                                coordinatorSession: string;
                                groupId: string | null;
                                role: string;
                                agent: string | null;
                                status: string;
                                workspace: string | null;
                                workerSession: string | null;
                                createdAt: string;
                                updatedAt: string;
                                goalId: string | null;
                                allocationUnavailable?: boolean;
                                allocationLimited?: boolean;
                            }[];
                            peerRequests?: {
                                requestId: string;
                                coordinatorSession: string;
                                originatorAlias: string;
                                targetAlias: string;
                                status: string;
                                targetTransportSession: string | null;
                                createdAt: string;
                                updatedAt: string;
                                goalId: string | null;
                            }[];
                            linkedGoals?: {
                                goalId: string;
                                status: string | null;
                                workspace: string | null;
                                progressPercent: number | null;
                                stopCode: string | null;
                                createdAt: string | null;
                                updatedAt: string | null;
                                budget: {
                                    continuationsDispatched: number | null;
                                    maxContinuations: number | null;
                                    activeElapsedMs: number | null;
                                    maxWallTimeMinutes: number | null;
                                    consecutiveNoProgress: number | null;
                                    maxNoProgressContinuations: number | null;
                                };
                                latestAttemptObserved: boolean | null;
                                latestAttempt: {
                                    status: string | null;
                                    mode: string | null;
                                    requestedAt: string | null;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    deliveryEvidence: string | null;
                                } | null;
                                verificationChecks: {
                                    total: number | null;
                                    passed: number | null;
                                    failed: number | null;
                                    pending: number | null;
                                    interrupted: number | null;
                                    unavailable: number | null;
                                    unknown: number | null;
                                    blocked: number | null;
                                    stale: number | null;
                                } | null;
                            }[];
                            /**
                            @enum {string}
                            */
                            linkedGoalsStatus?: "observed" | "partial" | "unavailable";
                            changeAttribution?: {
                                /**
                                @constant
                                */
                                schema: "autodev-change-attribution-report-v1";
                                coverage: {
                                    /**
                                    @enum {string}
                                    */
                                    status: "observed" | "partial" | "unavailable";
                                    capturedPaths: string[];
                                    gaps: string[];
                                    /**
                                    Format: date-time
                                    */
                                    observedAt: string;
                                    truncated: boolean;
                                };
                                direct: {
                                    commits: number;
                                    partialCommits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    filesAdded: number;
                                    filesModified: number;
                                    filesDeleted: number;
                                    filesRenamed: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    committedFilesChanged: number;
                                    uncommittedFilesTouched: number;
                                    byWorkspace: {
                                        workspaceKey: string;
                                        commits: number;
                                        distinctFilesTouched: number;
                                        mutationEvents: number;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    }[];
                                    byActor: {
                                        role: string | null;
                                        provider: string | null;
                                        model: string | null;
                                        commits: number;
                                        distinctFilesTouched: number;
                                        mutationEvents: number;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    }[];
                                };
                                inclusive: {
                                    commits: number;
                                    partialCommits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    filesAdded: number;
                                    filesModified: number;
                                    filesDeleted: number;
                                    filesRenamed: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    committedFilesChanged: number;
                                    uncommittedFilesTouched: number;
                                    byWorkspace: {
                                        workspaceKey: string;
                                        commits: number;
                                        distinctFilesTouched: number;
                                        mutationEvents: number;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    }[];
                                    byActor: {
                                        role: string | null;
                                        provider: string | null;
                                        model: string | null;
                                        commits: number;
                                        distinctFilesTouched: number;
                                        mutationEvents: number;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    }[];
                                };
                                delegated: {
                                    commits: number;
                                    partialCommits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    filesAdded: number;
                                    filesModified: number;
                                    filesDeleted: number;
                                    filesRenamed: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    committedFilesChanged: number;
                                    uncommittedFilesTouched: number;
                                    byWorkspace: {
                                        workspaceKey: string;
                                        commits: number;
                                        distinctFilesTouched: number;
                                        mutationEvents: number;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    }[];
                                    byActor: {
                                        role: string | null;
                                        provider: string | null;
                                        model: string | null;
                                        commits: number;
                                        distinctFilesTouched: number;
                                        mutationEvents: number;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                    }[];
                                };
                                eventsPage: {
                                    items: {
                                        eventId: string;
                                        /**
                                        @enum {string}
                                        */
                                        kind: "file_mutation" | "git_commit";
                                        /**
                                        Format: date-time
                                        */
                                        timestamp: string;
                                        /**
                                        @enum {string}
                                        */
                                        scopeRelation: "direct" | "delegated";
                                        workspaceKey: string | null;
                                        worktreeId: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "mcp_filesystem" | "mcp_commands";
                                        tool: string;
                                        operation: string;
                                        path: string | null;
                                        previousPath: string | null;
                                        commitSha: string | null;
                                        isAmend: boolean | null;
                                        filesChanged: number | null;
                                        linesAdded: number | null;
                                        linesRemoved: number | null;
                                        /**
                                        @enum {string}
                                        */
                                        lineStatus: "measured" | "binary" | "unavailable";
                                        partial: boolean;
                                        role: string | null;
                                        provider: string | null;
                                        model: string | null;
                                        commitActorRole: string | null;
                                        commitActorProvider: string | null;
                                        attribution: ("commit_identity" | "unattributed") | null;
                                        sessionId: string | null;
                                        taskId: string | null;
                                        parentSessionId: string | null;
                                        goalId: string | null;
                                    }[];
                                    total: number;
                                    offset: number;
                                    limit: number;
                                    hasMore: boolean;
                                };
                            };
                            threads: {
                                id: string;
                                sessionId: string | null;
                                parentId: string | null;
                                nickname: string | null;
                                role: string | null;
                                model: string | null;
                                modelProvider: string | null;
                                cliVersion: string | null;
                                clientSurface:
                                    | (
                                          | "codex_desktop"
                                          | "codex_cli"
                                          | "codex_exec"
                                          | "codex_vscode"
                                          | "claude_code"
                                          | "minimax_code"
                                          | "chatgpt"
                                          | "other"
                                      )
                                    | null;
                                cwd: string | null;
                                file: string;
                                start: string | null;
                                end: string | null;
                                counts: {
                                    [key: string]: number;
                                };
                                turns: {
                                    turnId: string;
                                    started: string | null;
                                    ended: string | null;
                                    outcome: string;
                                    detail: string | null;
                                }[];
                                gaps: {
                                    seconds: number;
                                    after: string;
                                    before: string;
                                    at: string;
                                }[];
                                tools: {
                                    [key: string]: number;
                                };
                                toolFailures: {
                                    at: string;
                                    tool: string;
                                    callId: string;
                                    detail: string;
                                    /**
                                    @enum {string}
                                    */
                                    category?:
                                        | "pretooluse-hook"
                                        | "json-wrap-syntax"
                                        | "syntax-error"
                                        | "apply-patch"
                                        | "spawn-limit"
                                        | "delegation-unavailable"
                                        | "missing-tool"
                                        | "transport-closed"
                                        | "aborted"
                                        | "other";
                                    input?: string;
                                }[];
                                anomalies?: {
                                    tagOnlyMessages: number;
                                    samples: string[];
                                };
                                efficiency?: {
                                    tokens: {
                                        observed: boolean;
                                        samples: number;
                                        inputTokens: number;
                                        cachedInputTokens: number;
                                        outputTokens: number;
                                        reasoningOutputTokens: number;
                                        totalTokens: number;
                                        cacheHitPct: number | null;
                                        reasoningPct: number | null;
                                        peakInputTokens: number;
                                        cacheDrops: number;
                                    };
                                    compaction: {
                                        count: number;
                                        contextCompactedEvents: number;
                                        maxReplacementItems: number;
                                        maxReplacementBytes: number;
                                        maxReplacementImages: number;
                                        responseImageItems: number;
                                    };
                                    prompt: {
                                        initialDeveloperBytes: number;
                                        initialDeveloperChars: number;
                                        initialDeveloperTokens: number | null;
                                        skillsCatalogBytes: number;
                                        skillsLoaded: number;
                                        skillsByRoot: {
                                            [key: string]: number;
                                        };
                                        skillsRead: string[];
                                        skillReadCounts: {
                                            [key: string]: number;
                                        };
                                    };
                                };
                                investigation: {
                                    observed: boolean;
                                    firstEditAt: string | null;
                                    toolCalls: number;
                                    tokens: number | null;
                                    filesRead: number;
                                    repeatedReads: number;
                                    searches: number;
                                    repeatedSearches: number;
                                    context: {
                                        ccc: number;
                                        cgc: number;
                                        lsp: number;
                                    };
                                };
                                items?: {
                                    at: string;
                                    kind: string;
                                    detail: string;
                                    threadId: string;
                                }[];
                            }[];
                            router: {
                                thread: string;
                                model: string | null;
                                /**
                                @enum {string}
                                */
                                matchedBy: "acp-pin" | "thread" | "model-window";
                                pinSessionId?: string;
                                pinRole?: string;
                                /**
                                @enum {string}
                                */
                                pinTransport?: "acp" | "opencli";
                                requests: number;
                                byProvider: {
                                    [key: string]: {
                                        requests: number;
                                        failures: number;
                                        elapsedMs: number;
                                        toolCalls: number;
                                    };
                                };
                                failures: {
                                    at: string;
                                    requestId: string;
                                    provider: string | null;
                                    status: number | null;
                                    failureClass: string | null;
                                    spawnFailureReason?: string | null;
                                    elapsedMs: number | null;
                                }[];
                                providerSequence: string[];
                                modelSequence: string[];
                                skipped?: {
                                    at: string;
                                    requestId: string;
                                    provider: string | null;
                                    reason: string;
                                    elapsedMs: number | null;
                                }[];
                                retries?: number;
                                exhaustionWaits?: {
                                    count: number;
                                    totalMs: number;
                                };
                                transportErrors?: number;
                                events?: {
                                    at: string;
                                    requestId: string;
                                    thread: string | null;
                                    phase: string;
                                    role: string | null;
                                    requestedModel: string | null;
                                    provider: string | null;
                                    model: string | null;
                                    outcome: string | null;
                                    status: number | null;
                                    failureClass: string | null;
                                    reason?: string | null;
                                    spawnFailureReason: string | null;
                                    denialReason: string | null;
                                    elapsedMs: number | null;
                                    toolCalls: number | null;
                                    selection: string | null;
                                    errorName?: string | null;
                                    errorCode?: string | null;
                                }[];
                            }[];
                            logs: {
                                file: string;
                                modified: string;
                                bytes: number;
                            }[];
                            live: {
                                router: {
                                    reachable: boolean;
                                    canonicalLiveCount: number | null;
                                    byState: {
                                        [key: string]: number;
                                    } | null;
                                    liveByRole: {
                                        [key: string]: number;
                                    } | null;
                                    startedAt: string | null;
                                };
                                openThreads: {
                                    id: string;
                                    modified: string;
                                }[];
                                processes: string[];
                                services: {
                                    pid: string;
                                    started: string;
                                    script: string;
                                }[];
                                drift: {
                                    checked: number;
                                    differing: string[];
                                    missing: string[];
                                } | null;
                            } | null;
                            efficiency: {
                                disabledProviders: string[];
                                nullRoleModels: string[];
                                providerLastFailures?: {
                                    provider: string;
                                    status: string | null;
                                    cooldownKind: string | null;
                                    lastFailureClass: string | null;
                                    lastFailureStatus: number | null;
                                }[];
                            } | null;
                            aggregates: {
                                threadCount: number;
                                totalTokens: number;
                                inputTokens: number;
                                cachedInputTokens: number;
                                outputTokens: number;
                                reasoningOutputTokens: number;
                                cacheHitPct: number | null;
                                reasoningPct: number | null;
                                peakInputTokens: number;
                                cacheDrops: number;
                                compactions: number;
                                contextCompactedEvents: number;
                                maxReplacementItems: number;
                                maxReplacementBytes: number;
                                maxReplacementImages: number;
                                responseImageItems: number;
                                maxInitialDeveloperBytes: number;
                                maxInitialDeveloperChars: number;
                                maxInitialDeveloperTokens: number | null;
                                maxSkillsCatalogBytes: number;
                                maxSkillsLoaded: number;
                                skillsByRoot: {
                                    [key: string]: number;
                                };
                                uniqueSkillsRead: number;
                                skillReadCounts: {
                                    [key: string]: number;
                                };
                                turnsTotal: number;
                                turnsByOutcome: {
                                    [key: string]: number;
                                };
                                gapsCount: number;
                                toolCallsTotal: number;
                                toolCallsByName: {
                                    [key: string]: number;
                                };
                                toolFailuresTotal: number;
                                toolFailuresByCategory: {
                                    [key: string]: number;
                                };
                                preToolUseBlocks: number;
                                routerRequests: number;
                                routerFailures: number;
                                routerSkippedTotal: number;
                                routerSkippedByReason: {
                                    [key: string]: number;
                                };
                                routerRetries: number;
                                exhaustionWaits: number;
                                transportErrors: number;
                                providerHops: number;
                                byProvider: {
                                    [key: string]: {
                                        requests: number;
                                        failures: number;
                                        elapsedMs: number;
                                        toolCalls: number;
                                    };
                                };
                            };
                            eventsPage: {
                                items: {
                                    at: string;
                                    requestId: string;
                                    thread: string | null;
                                    phase: string;
                                    role: string | null;
                                    requestedModel: string | null;
                                    provider: string | null;
                                    model: string | null;
                                    outcome: string | null;
                                    status: number | null;
                                    failureClass: string | null;
                                    reason?: string | null;
                                    spawnFailureReason: string | null;
                                    denialReason: string | null;
                                    elapsedMs: number | null;
                                    toolCalls: number | null;
                                    selection: string | null;
                                    errorName?: string | null;
                                    errorCode?: string | null;
                                }[];
                                total: number;
                                limit: number;
                                offset: number;
                                hasMore: boolean;
                            };
                            itemsPage: {
                                items: {
                                    at: string;
                                    kind: string;
                                    detail: string;
                                    threadId: string;
                                }[];
                                total: number;
                                limit: number;
                                offset: number;
                                hasMore: boolean;
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListRecentSessions: {
        parameters: {
            query?: {
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-session-recent-v1";
                            limit: number;
                            sessions: {
                                id: string;
                                started: string;
                                lastWrite: string;
                                threads: number;
                                cwd: string | null;
                                clientSurface:
                                    | (
                                          | "codex_desktop"
                                          | "codex_cli"
                                          | "codex_exec"
                                          | "codex_vscode"
                                          | "claude_code"
                                          | "minimax_code"
                                          | "chatgpt"
                                          | "other"
                                      )
                                    | null;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetRecentSessionScan: {
        parameters: {
            query?: {
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-session-fleet-scan-v1";
                            limit: number;
                            sessions: {
                                id: string;
                                started: string;
                                lastWrite: string;
                                cwd: string | null;
                                clientSurface:
                                    | (
                                          | "codex_desktop"
                                          | "codex_cli"
                                          | "codex_exec"
                                          | "codex_vscode"
                                          | "claude_code"
                                          | "minimax_code"
                                          | "chatgpt"
                                          | "other"
                                      )
                                    | null;
                                threads: number;
                                totalTokens: number;
                                inputTokens: number;
                                cachedInputTokens: number;
                                cacheHitPct: number | null;
                                cacheDrops: number;
                                compactions: number;
                                maxSkillsLoaded: number;
                                toolFailures: number;
                                preToolUseBlocks: number;
                                topFailureCategory:
                                    | (
                                          | "pretooluse-hook"
                                          | "json-wrap-syntax"
                                          | "syntax-error"
                                          | "apply-patch"
                                          | "spawn-limit"
                                          | "delegation-unavailable"
                                          | "missing-tool"
                                          | "transport-closed"
                                          | "aborted"
                                          | "other"
                                      )
                                    | null;
                                routerRequests: number;
                                routerFailures: number;
                                routerSkipped: {
                                    [key: string]: number;
                                };
                                providers: {
                                    [key: string]: number;
                                };
                            }[];
                            recentSessions?: {
                                id: string;
                                started: string;
                                lastWrite: string;
                                threads: number;
                                cwd: string | null;
                                clientSurface:
                                    | (
                                          | "codex_desktop"
                                          | "codex_cli"
                                          | "codex_exec"
                                          | "codex_vscode"
                                          | "claude_code"
                                          | "minimax_code"
                                          | "chatgpt"
                                          | "other"
                                      )
                                    | null;
                            }[];
                            totals: {
                                sessions: number;
                                threads: number;
                                totalTokens: number;
                                inputTokens: number;
                                cachedInputTokens: number;
                                cacheHitPct: number | null;
                                cacheDrops: number;
                                compactions: number;
                                toolFailuresByCategory: {
                                    [key: string]: number;
                                };
                                preToolUseReasons: {
                                    reason: string;
                                    count: number;
                                }[];
                                routerSkippedByReason: {
                                    key: string;
                                    count: number;
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListHookDenials: {
        parameters: {
            query?: {
                sinceDays?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-session-hook-denials-v1";
                            summary: {
                                logFile: string;
                                sinceDays: number;
                                cutoff: string;
                                totalLines: number;
                                preToolUseDenials: number;
                                byPolicy: {
                                    [key: string]: number;
                                };
                                byRole: {
                                    [key: string]: number;
                                };
                                byReason: {
                                    reason: string;
                                    count: number;
                                }[];
                                topCommands: {
                                    commandHead: string;
                                    policy: string;
                                    count: number;
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetRecoveryDiagnostics: {
        parameters: {
            query?: {
                dirtyOnly?: boolean | string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            readonly summary: {
                                totalCoordinators: number;
                                blockedCoordinators: number;
                                totalCommandLeases: number;
                                blockedCommandLeases: number;
                            };
                            readonly xacpxCoordinators: {
                                directoryHash: string;
                                coordinatorSession: string;
                                workspace: string;
                                liveOwner: boolean;
                                mayHaveExecuted: boolean;
                                terminal: boolean;
                                legacyDirty: boolean;
                                /**
                                @enum {string}
                                */
                                recoveryState:
                                    | "none"
                                    | "active_cleanup"
                                    | "recoverable_interruption"
                                    | "provider_failure"
                                    | "missing_evidence"
                                    | "failed_process_observation"
                                    | "legacy_recovery_state"
                                    | "genuinely_unresolved";
                                readonly blockingScopes: {
                                    /**
                                    @enum {string}
                                    */
                                    scope: "coordinator" | "worker_and_path";
                                    ticketId?: string;
                                    executionId?: string;
                                    workerSession?: string;
                                    taskId?: string | null;
                                    role?: string;
                                    provider?: string;
                                    model?: string;
                                    /**
                                    @enum {string}
                                    */
                                    transport?: "acp" | "opencli";
                                    cwd?: string;
                                    readOnly?: boolean;
                                    settlementState: string;
                                    failureReason?: string;
                                }[];
                                recommendedAction: string;
                                recoveryTickets: number | null;
                                settledTickets: number | null;
                                checkpointDigest: string;
                            }[];
                            readonly commandLeases: {
                                workspaceKey: string;
                                recoveryGuardPresent: boolean;
                                /**
                                @enum {string}
                                */
                                state: "held" | "abandoned" | "unverifiable";
                                supervised: boolean;
                                holder: number | null;
                                command: number | null;
                                isHolderAlive: boolean;
                                isCommandAlive: boolean;
                                /**
                                @enum {string}
                                */
                                settlement: "not_started" | "settled" | "uncertain" | "unrecorded" | "unreadable";
                            }[];
                            readonly specializedTurns: {
                                /**
                                @enum {string}
                                */
                                status: "observed" | "not_initialized" | "unreadable";
                                readonly reservations: {
                                    /**
                                    Format: uuid
                                    */
                                    id: string;
                                    provider: string;
                                    model: string;
                                    supervisorPid: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "awaiting_registration" | "supervisor_active" | "worker_active" | "settled_pending_reclaim" | "unverified";
                                    recommendedAction: string;
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetDelegatedTaskLookup: {
        parameters: {
            query: {
                taskId: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data:
                            | {
                                  /**
                            @constant
                            */
                                  status: "resolved";
                                  task: {
                                      taskId: string;
                                      agent: string;
                                      role: string;
                                      /**
                                @enum {string}
                                */
                                      status:
                                          | "needs_confirmation"
                                          | "queued"
                                          | "running"
                                          | "blocked"
                                          | "waiting_for_human"
                                          | "completed"
                                          | "failed"
                                          | "cancelled";
                                      coordinatorSession: string;
                                      workerSession: string;
                                      workspace: string | null;
                                      groupId: string | null;
                                      goalId: string | null;
                                      admittedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      /**
                                Format: date-time
                                */
                                      updatedAt: string;
                                      endedAt: string | null;
                                      durationMs: number | null;
                                      sharedWorker: boolean;
                                      events: {
                                          seq: number;
                                          /**
                                    Format: date-time
                                    */
                                          at: string;
                                          /**
                                    @enum {string}
                                    */
                                          type: "created" | "progress" | "status_changed" | "attention_required" | "cancel_requested";
                                          status:
                                              | (
                                                    | "needs_confirmation"
                                                    | "queued"
                                                    | "running"
                                                    | "blocked"
                                                    | "waiting_for_human"
                                                    | "completed"
                                                    | "failed"
                                                    | "cancelled"
                                                )
                                              | null;
                                      }[];
                                  };
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "unresolved";
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "conflict";
                              };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetChangeAttribution: {
        parameters: {
            query?: {
                sessionId?: string;
                taskId?: string;
                goalId?: string;
                workspace?: string | string[];
                role?: string | string[];
                provider?: string | string[];
                model?: string | string[];
                since?: string;
                until?: string;
                limit?: number;
                offset?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-change-attribution-report-v1";
                            coverage: {
                                /**
                                @enum {string}
                                */
                                status: "observed" | "partial" | "unavailable";
                                capturedPaths: string[];
                                gaps: string[];
                                /**
                                Format: date-time
                                */
                                observedAt: string;
                                truncated: boolean;
                            };
                            direct: {
                                commits: number;
                                partialCommits: number;
                                distinctFilesTouched: number;
                                mutationEvents: number;
                                filesAdded: number;
                                filesModified: number;
                                filesDeleted: number;
                                filesRenamed: number;
                                linesAdded: number | null;
                                linesRemoved: number | null;
                                /**
                                @enum {string}
                                */
                                lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                committedFilesChanged: number;
                                uncommittedFilesTouched: number;
                                byWorkspace: {
                                    workspaceKey: string;
                                    commits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                }[];
                                byActor: {
                                    role: string | null;
                                    provider: string | null;
                                    model: string | null;
                                    commits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                }[];
                            };
                            inclusive: {
                                commits: number;
                                partialCommits: number;
                                distinctFilesTouched: number;
                                mutationEvents: number;
                                filesAdded: number;
                                filesModified: number;
                                filesDeleted: number;
                                filesRenamed: number;
                                linesAdded: number | null;
                                linesRemoved: number | null;
                                /**
                                @enum {string}
                                */
                                lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                committedFilesChanged: number;
                                uncommittedFilesTouched: number;
                                byWorkspace: {
                                    workspaceKey: string;
                                    commits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                }[];
                                byActor: {
                                    role: string | null;
                                    provider: string | null;
                                    model: string | null;
                                    commits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                }[];
                            };
                            delegated: {
                                commits: number;
                                partialCommits: number;
                                distinctFilesTouched: number;
                                mutationEvents: number;
                                filesAdded: number;
                                filesModified: number;
                                filesDeleted: number;
                                filesRenamed: number;
                                linesAdded: number | null;
                                linesRemoved: number | null;
                                /**
                                @enum {string}
                                */
                                lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                committedFilesChanged: number;
                                uncommittedFilesTouched: number;
                                byWorkspace: {
                                    workspaceKey: string;
                                    commits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                }[];
                                byActor: {
                                    role: string | null;
                                    provider: string | null;
                                    model: string | null;
                                    commits: number;
                                    distinctFilesTouched: number;
                                    mutationEvents: number;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineMeasurementStatus: "complete" | "partial" | "unavailable" | "none";
                                }[];
                            };
                            eventsPage: {
                                items: {
                                    eventId: string;
                                    /**
                                    @enum {string}
                                    */
                                    kind: "file_mutation" | "git_commit";
                                    /**
                                    Format: date-time
                                    */
                                    timestamp: string;
                                    /**
                                    @enum {string}
                                    */
                                    scopeRelation: "direct" | "delegated";
                                    workspaceKey: string | null;
                                    worktreeId: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "mcp_filesystem" | "mcp_commands";
                                    tool: string;
                                    operation: string;
                                    path: string | null;
                                    previousPath: string | null;
                                    commitSha: string | null;
                                    isAmend: boolean | null;
                                    filesChanged: number | null;
                                    linesAdded: number | null;
                                    linesRemoved: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    lineStatus: "measured" | "binary" | "unavailable";
                                    partial: boolean;
                                    role: string | null;
                                    provider: string | null;
                                    model: string | null;
                                    commitActorRole: string | null;
                                    commitActorProvider: string | null;
                                    attribution: ("commit_identity" | "unattributed") | null;
                                    sessionId: string | null;
                                    taskId: string | null;
                                    parentSessionId: string | null;
                                    goalId: string | null;
                                }[];
                                total: number;
                                offset: number;
                                limit: number;
                                hasMore: boolean;
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListWorkspaceCatalog: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-workspaces-v3";
                            source: string;
                            readOnly: boolean;
                            /**
                            @enum {string}
                            */
                            catalogStatus: "valid" | "invalid" | "unavailable";
                            revision: string | null;
                            totalWorkspaces: number | null;
                            readonly workspaces: {
                                id: string;
                                baseBranch: string;
                                enabled: boolean;
                                agentRoles: string[] | null;
                                /**
                                @enum {string}
                                */
                                kind?: "github" | "local";
                                localPath?: string;
                                commandProfile?: string;
                                validationProfile?: string;
                                /**
                                @enum {string}
                                */
                                visibility?: "public" | "private" | "local";
                                configuration:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "configured";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "invalid-role-scope";
                                          readonly unknownRoles: string[];
                                      };
                                runtime:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "not-observed";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "observed";
                                          liveAgents: number;
                                      };
                            }[];
                            readonly reconciliation: {
                                readonly status: {
                                    /**
                                    @enum {string}
                                    */
                                    convergence: "converged" | "pending" | "error" | "not-observed";
                                    desiredGeneration: string | null;
                                    observedGeneration: string | null;
                                    lastApplyAt: string | null;
                                    lastObservationAt: string | null;
                                    lastError: string | null;
                                    explanation: string;
                                };
                                readonly history: {
                                    action: string;
                                    resource: string;
                                    timestamp: string;
                                    actor: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "ok" | "denied" | "error";
                                    reason: string | null;
                                    readonly changes: {
                                        desiredGeneration: string | null;
                                        observedGeneration: string | null;
                                        restartRequired: boolean;
                                    };
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    patchUpdateWorkspaceCatalogEntry: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId: string;
                    expectedRevision: string;
                    enabled?: boolean;
                    baseBranch?: string;
                    agentRoles?: string[] | null;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-workspace-patch-v2";
                            id: string;
                            revision: string;
                            changed: boolean;
                            readonly workspace: {
                                id: string;
                                baseBranch: string;
                                enabled: boolean;
                                agentRoles: string[] | null;
                                /**
                                @enum {string}
                                */
                                kind?: "github" | "local";
                                localPath?: string;
                                commandProfile?: string;
                                validationProfile?: string;
                                /**
                                @enum {string}
                                */
                                visibility?: "public" | "private" | "local";
                                configuration:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "configured";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "invalid-role-scope";
                                          readonly unknownRoles: string[];
                                      };
                                runtime:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "not-observed";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "observed";
                                          liveAgents: number;
                                      };
                            };
                            readonly reconciliation: {
                                readonly status: {
                                    /**
                                    @enum {string}
                                    */
                                    convergence: "converged" | "pending" | "error" | "not-observed";
                                    desiredGeneration: string | null;
                                    observedGeneration: string | null;
                                    lastApplyAt: string | null;
                                    lastObservationAt: string | null;
                                    lastError: string | null;
                                    explanation: string;
                                };
                                readonly history: {
                                    action: string;
                                    resource: string;
                                    timestamp: string;
                                    actor: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "ok" | "denied" | "error";
                                    reason: string | null;
                                    readonly changes: {
                                        desiredGeneration: string | null;
                                        observedGeneration: string | null;
                                        restartRequired: boolean;
                                    };
                                }[];
                            };
                            readonly diff: {
                                summary: string;
                                identifier: string;
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetGithubWorkflows: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-github-v2";
                            source: string;
                            /**
                            @constant
                            */
                            readOnly: false;
                            readonly capabilities: {
                                readonly workflowEnablement: {
                                    supported: boolean;
                                    available: boolean;
                                    reason: string | null;
                                };
                                readonly managedJobEnablement: {
                                    supported: boolean;
                                    available: boolean;
                                    reason: string | null;
                                };
                                /**
                                @constant
                                */
                                dispatch: false;
                                /**
                                @constant
                                */
                                cancel: false;
                                /**
                                @constant
                                */
                                rerun: false;
                                /**
                                @constant
                                */
                                scheduleMutation: false;
                                /**
                                @constant
                                */
                                definitionEdits: false;
                            };
                            /**
                            @enum {string}
                            */
                            catalogStatus: "valid" | "invalid" | "unavailable";
                            totalWorkflows: number | null;
                            readonly workflows: {
                                id: string;
                                name: string | null;
                                path: string;
                                readonly events: string[];
                                readonly schedules: string[];
                                /**
                                @enum {string}
                                */
                                actionsState?: "active" | "disabled_manually" | "disabled_inactivity" | "deleted" | "unknown" | "unavailable";
                                actionsWorkflowId?: number | null;
                                actionsHtmlUrl?: string | null;
                                recentRunsCount?: number | null;
                                lastRunStatus?: string | null;
                                lastRunConclusion?: string | null;
                                lastRunCreatedAt?: string | null;
                                lastRunHtmlUrl?: string | null;
                            }[];
                            runtimeFactsAvailable: boolean;
                            /**
                            @enum {string}
                            */
                            runtimeStatus: "available" | "unavailable" | "invalid";
                            runtimeMessage: string | null;
                            repository: string | null;
                            stats: {
                                totalRuns: number;
                                successfulRuns: number;
                                failedRuns: number;
                                inProgressRuns: number;
                                cancelledRuns: number;
                                successRate: number | null;
                            } | null;
                            recentRuns:
                                | {
                                      id: number;
                                      name: string | null;
                                      workflowId: number;
                                      workflowPath: string;
                                      headBranch: string | null;
                                      headSha: string;
                                      event: string;
                                      status: string;
                                      conclusion: string | null;
                                      htmlUrl: string;
                                      createdAt: string;
                                      updatedAt: string;
                                      runAttempt: number;
                                  }[]
                                | null;
                            readonly scheduling: {
                                /**
                                @enum {string}
                                */
                                status: "valid" | "invalid" | "unavailable";
                                /**
                                @constant
                                */
                                source: ".github/workflows/weights.json";
                                revision: string | null;
                                message: string | null;
                                sharedScheduler: {
                                    workflowId: string;
                                    workflowPath: string;
                                    readonly schedules: string[];
                                    tickIntervalMinutes: number | null;
                                    ticksPerDay: number | null;
                                    /**
                                    @constant
                                    */
                                    selectionMode: "weighted_shared_tick";
                                } | null;
                                readonly agents: {
                                    name: string;
                                    weight: number;
                                    cadenceTicks: number;
                                    eligible: boolean;
                                    readonly categories: string[];
                                }[];
                                readonly repositories: {
                                    workspaceId: string;
                                    workspaceEnabled: boolean;
                                    /**
                                    @enum {string}
                                    */
                                    weightStatus: "configured" | "zero_weight" | "missing_policy";
                                    weight: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    eligibility:
                                        | "eligible"
                                        | "disabled_workspace"
                                        | "disabled_zero_weight"
                                        | "missing_policy"
                                        | "no_eligible_candidates"
                                        | "local_only";
                                    eligibilityReason: string;
                                    relativeWeightShare: number | null;
                                    derivedExpectedRunsPerDay: number | null;
                                    readonly applicableSchedules: {
                                        workflowId: string;
                                        workflowName: string | null;
                                        cron: string;
                                        /**
                                        @enum {string}
                                        */
                                        mode:
                                            | "shared_weighted_tick"
                                            | "all_positive_weight_workspaces"
                                            | "all_enabled_workspaces"
                                            | "all_registered_workspaces";
                                    }[];
                                }[];
                                readonly managedJobs: {
                                    id: string;
                                    workflowId: string;
                                    jobId: string;
                                    name: string;
                                    description: string | null;
                                    enabled: boolean;
                                    /**
                                    @constant
                                    */
                                    source: ".github/workflows/weights.json";
                                    /**
                                    @constant
                                    */
                                    policyScope: "local_checkout";
                                }[];
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    patchUpdateGithubWorkflowEnablement: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workflowId: string;
                    enabled: boolean;
                    /**
                    @enum {string}
                    */
                    expectedState: "active" | "disabled_manually" | "disabled_inactivity";
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-github-workflow-enablement-v1";
                            repository: string;
                            workflowId: string;
                            actionsWorkflowId: number;
                            enabled: boolean;
                            /**
                            @enum {string}
                            */
                            previousState: "active" | "disabled_manually" | "disabled_inactivity";
                            /**
                            @enum {string}
                            */
                            observedState: "active" | "disabled_manually" | "disabled_inactivity" | "deleted" | "unknown";
                            confirmed: boolean;
                            actor: string;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    patchUpdateGithubManagedJobEnablement: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    jobId: string;
                    enabled: boolean;
                    expectedRevision: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-github-managed-job-patch-v1";
                            jobId: string;
                            workflowId: string;
                            enabled: boolean;
                            previous: boolean;
                            revision: string;
                            observedEnabled: boolean;
                            confirmed: boolean;
                            /**
                            @constant
                            */
                            policyScope: "local_checkout";
                            /**
                            @constant
                            */
                            remoteApplied: false;
                            actor: string;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListChatgptConversationAliases: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            /**
                            Format: uuid
                            */
                            browserConversationId: string;
                            conversationKey: string;
                            /**
                            @enum {string}
                            */
                            provenance: "browser_enrollment" | "diagnostics_verification";
                            role: string | null;
                            /**
                            Format: date-time
                            */
                            verifiedAt: string;
                            sessionId: string | null;
                        }[];
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postBeginChatgptConversationVerification: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    conversationId: string;
                    /**
                    @description A boolean option; HTTP query values use true or false.
                    */
                    submit?: boolean | string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data:
                            | {
                                  /**
                            @constant
                            */
                                  mode: "manual";
                                  /**
                            Format: uuid
                            */
                                  verificationId: string;
                                  /**
                            Format: uuid
                            */
                                  browserConversationId: string;
                                  challenge: string;
                                  /**
                            Format: date-time
                            */
                                  expiresAt: string;
                                  prompt: string;
                              }
                            | {
                                  /**
                            @constant
                            */
                                  mode: "explicit_tab";
                                  /**
                            Format: uuid
                            */
                                  verificationId: string;
                                  /**
                            Format: uuid
                            */
                                  browserConversationId: string;
                                  /**
                            Format: date-time
                            */
                                  expiresAt: string;
                                  submitted: boolean;
                              };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetChatgptConversationLookup: {
        parameters: {
            query: {
                conversationId: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data:
                            | {
                                  /**
                            @constant
                            */
                                  status: "resolved";
                                  sessionId: string;
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "unresolved";
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "conflict";
                              };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetSessionInvestigationComparison: {
        parameters: {
            query: {
                beforeSessionId: string;
                afterSessionId: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            note: string;
                            before: {
                                threads: number;
                                observedThreads: number;
                                unavailableThreads: number;
                                metrics: {
                                    [key: string]: {
                                        observed: number;
                                        missing: number;
                                        unavailableThreads: number;
                                        total: number | null;
                                        mean: number | null;
                                    };
                                };
                            };
                            after: {
                                threads: number;
                                observedThreads: number;
                                unavailableThreads: number;
                                metrics: {
                                    [key: string]: {
                                        observed: number;
                                        missing: number;
                                        unavailableThreads: number;
                                        total: number | null;
                                        mean: number | null;
                                    };
                                };
                            };
                            deltas: {
                                [key: string]: {
                                    total: number | null;
                                    mean: number | null;
                                };
                            };
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListExternalWorkspaceAdmissions: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-external-workspace-admissions-v1";
                            revision: string;
                            readonly bindings: {
                                bindingId: string;
                                conversationKey: string;
                                role: string;
                                workspace: string;
                                workspaceLabel: string;
                                session: string;
                                admittedAt: string;
                                expiresAt: string;
                                admittedBy: string;
                            }[];
                            readonly pending: {
                                conversationKey: string;
                                role: string;
                                firstSeenAt: string;
                                lastSeenAt: string;
                                expiresAt: string;
                                nominatedProject?: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postAdmitExternalWorkspace: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    expectedRevision: string;
                    conversationKey: string;
                    role: string;
                    workspace: string;
                    rebind?: boolean;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-external-workspace-admissions-v1";
                            revision: string;
                            readonly bindings: {
                                bindingId: string;
                                conversationKey: string;
                                role: string;
                                workspace: string;
                                workspaceLabel: string;
                                session: string;
                                admittedAt: string;
                                expiresAt: string;
                                admittedBy: string;
                            }[];
                            readonly pending: {
                                conversationKey: string;
                                role: string;
                                firstSeenAt: string;
                                lastSeenAt: string;
                                expiresAt: string;
                                nominatedProject?: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postRevokeExternalWorkspace: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    expectedRevision: string;
                    conversationKey: string;
                    role: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-external-workspace-admissions-v1";
                            revision: string;
                            readonly bindings: {
                                bindingId: string;
                                conversationKey: string;
                                role: string;
                                workspace: string;
                                workspaceLabel: string;
                                session: string;
                                admittedAt: string;
                                expiresAt: string;
                                admittedBy: string;
                            }[];
                            readonly pending: {
                                conversationKey: string;
                                role: string;
                                firstSeenAt: string;
                                lastSeenAt: string;
                                expiresAt: string;
                                nominatedProject?: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetChatgptGoalStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-chatgpt-goals-v1";
                            observedAt: string;
                            /**
                            @enum {string}
                            */
                            automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
                            /**
                            @enum {string}
                            */
                            userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
                            readonly userConfirmedContinuationRoles: string[];
                            diagnosticProbes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                            browserTabs:
                                | {
                                      /**
                                Format: uuid
                                */
                                      enrollmentId: string;
                                      /**
                                @enum {string}
                                */
                                      status: "pending_identity" | "challenging" | "verified" | "revoked";
                                      browserConversationId: string | null;
                                      conversationKey: string | null;
                                      role: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      verifiedAt: string | null;
                                      revokedAt: string | null;
                                      revokedReason: string | null;
                                      inFlightDispatchId: string | null;
                                      lastDecision: {
                                          /**
                                    @enum {string}
                                    */
                                          decision:
                                              | "no_goal"
                                              | "goal_not_eligible"
                                              | "binding_unavailable"
                                              | "lifecycle_wait"
                                              | "human_activity"
                                              | "turn_already_continued"
                                              | "work_active"
                                              | "dispatch_refused"
                                              | "dispatched"
                                              | "delivery_observed"
                                              | "delivery_ambiguous"
                                              | "not_sent"
                                              | "turn_cancelled"
                                              | "observation_failed"
                                              | "tab_closed"
                                              | "enrollment_pending"
                                              | "challenge_submitted"
                                              | "enrollment_failed"
                                              | "goal_activated"
                                              | "transport_recovering"
                                              | "enrollment_recovered"
                                              | "transport_suspended";
                                          lifecycle: ("generating" | "completed" | "cancelled" | "inactive" | "unknown") | null;
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          observedAt: string;
                                      } | null;
                                      /**
                                @enum {string}
                                */
                                      origin: "operator" | "goal_request";
                                      activation: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "awaiting_identity" | "awaiting_turn_end" | "challenge_submitted" | "activated" | "failed";
                                          /**
                                    Format: date-time
                                    */
                                          requestedAt: string;
                                          /**
                                    Format: date-time
                                    */
                                          expiresAt: string;
                                          settledAt: string | null;
                                          outcome: string | null;
                                      } | null;
                                      recovery?: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "transient_loss" | "reconnecting" | "re_verifying" | "suspended";
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          since: string;
                                          attempts: number;
                                          nextAttemptAt: string | null;
                                          lastError: string | null;
                                          /**
                                    Format: date-time
                                    */
                                          confirmedClosedAt?: string;
                                      } | null;
                                  }[]
                                | null;
                            readonly goals: {
                                recordKey: string;
                                recordVersion: 1 | 2;
                                orphaned: boolean;
                                conversationKey: string | null;
                                role: string | null;
                                workspace: string | null;
                                workspaceLabel: string | null;
                                revision: number;
                                id: string;
                                title: string;
                                objective: string | null;
                                description: string;
                                /**
                                @enum {string}
                                */
                                status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                readonly acceptanceCriteria: string[];
                                readonly userRequirements: string[];
                                readonly remainingWork: string[];
                                progressPercent: number;
                                progressSummary: string;
                                readonly reportedEvidence: string[];
                                readonly observedChecks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "gateway_command" | "gateway_xacpx_validator";
                                    name: string;
                                    scope?: string;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                    observedAt: string;
                                    /**
                                    Format: date-time
                                    */
                                    startedAt?: string;
                                    executionId?: string;
                                    stale: boolean;
                                    invalidatedAt: string | null;
                                    detail?: string;
                                }[];
                                readonly evidence: {
                                    readonly passed: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly pending: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly outstanding: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                };
                                completion: {
                                    recordedAt: string;
                                    summary: string;
                                    readonly criteria: {
                                        criterion: string;
                                        /**
                                        @enum {string}
                                        */
                                        origin: "user" | "agent";
                                        /**
                                        @enum {string}
                                        */
                                        status: "met" | "not_applicable";
                                        evidence: string;
                                        /**
                                        @enum {string}
                                        */
                                        basis: "observed" | "asserted";
                                        readonly observations: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    }[];
                                    readonly failures: {
                                        readonly observation: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        };
                                        explanation: string;
                                    }[];
                                    readonly limitations: string[];
                                    readonly observations: {
                                        readonly passed: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly pending: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly outstanding: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    };
                                } | null;
                                readonly checkpoints: {
                                    revision: number;
                                    recordedAt: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                    progressPercent: number;
                                    progressSummary: string;
                                    remainingWorkCount: number;
                                    passedCheckCount: number;
                                    fingerprint: string;
                                }[];
                                commandsRecovery: ("idle" | "busy" | "unavailable") | null;
                                clearBlockedReason: string | null;
                                delegatedWork: {
                                    totalTasks: number;
                                    unobservedTasks: number;
                                    readonly tasks: {
                                        taskId: string;
                                        agent: string;
                                        role: string;
                                        status: string;
                                        /**
                                        Format: date-time
                                        */
                                        updatedAt: string;
                                    }[];
                                    readonly peers: {
                                        total: number;
                                        unobserved: number;
                                        readonly requests: {
                                            requestId: string;
                                            target: string;
                                            status: string;
                                            /**
                                            Format: date-time
                                            */
                                            updatedAt: string;
                                        }[];
                                    };
                                } | null;
                                readonly budget: {
                                    maxContinuations: number;
                                    maxWallTimeMinutes: number;
                                    maxNoProgressContinuations: number;
                                };
                                readonly observedUsage: {
                                    continuationsDispatched: number;
                                    consecutiveNoProgress: number;
                                    activeElapsedMs: number;
                                    lastResumedAt: string | null;
                                    lastDispatchAt: string | null;
                                };
                                readonly remainingBudget: {
                                    continuationsRemaining: number;
                                    activeElapsedMs: number;
                                    wallTimeMinutesRemaining: number;
                                    noProgressContinuationsRemaining: number;
                                };
                                stopReason: {
                                    code: string;
                                    message: string;
                                    recordedAt: string;
                                } | null;
                                liveness?: {
                                    pendingTurnKey: string | null;
                                    pendingEnrollmentId: string | null;
                                    pendingSince: string | null;
                                    readonly prerequisiteIds: string[];
                                    waitReason: string | null;
                                    waitDetail: string | null;
                                    lastObservedAt: string | null;
                                    lastSettlementAt: string | null;
                                    lastSettlementSummary: string | null;
                                    nextRecoveryAction: string | null;
                                    overdue: boolean;
                                } | null;
                                providerWait?: {
                                    role: string;
                                    /**
                                    Format: date-time
                                    */
                                    requestedAt: string;
                                    lastCheckedAt: string | null;
                                    nextCheckAt: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "pending" | "waiting" | "available" | "unobservable";
                                } | null;
                                progressEvidence?: {
                                    workspaceMutations: number;
                                    delegatedDeliverables: number;
                                    validationChecks: number;
                                    lastEvaluation: {
                                        /**
                                        Format: date-time
                                        */
                                        recordedAt: string;
                                        revision: number;
                                        dispatchId: string | null;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "initial" | "advanced" | "no_progress";
                                        observedProgress: number;
                                        previousProgress: number;
                                        consecutiveNoProgress: number;
                                        reason: string;
                                        readonly evidenceKinds: ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
                                    } | null;
                                } | null;
                                inFlightDispatch: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                } | null;
                                readonly recentDispatches: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                }[];
                                createdAt: string;
                                updatedAt: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getListChatgptGoalProbes: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            probes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    getGetChatgptGoalReceipt: {
        parameters: {
            query: {
                recordKey: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        data: {
                            receipt: {
                                /**
                                @constant
                                */
                                source: "operator_attestation";
                                revision: number;
                                /**
                                Format: date-time
                                */
                                clearedAt: string;
                                reason: string;
                                goal: unknown;
                            } | null;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postPauseChatgptGoal: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    recordKey: string;
                    expectedRevision: number;
                    reason?: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-chatgpt-goals-v1";
                            observedAt: string;
                            /**
                            @enum {string}
                            */
                            automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
                            /**
                            @enum {string}
                            */
                            userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
                            readonly userConfirmedContinuationRoles: string[];
                            diagnosticProbes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                            browserTabs:
                                | {
                                      /**
                                Format: uuid
                                */
                                      enrollmentId: string;
                                      /**
                                @enum {string}
                                */
                                      status: "pending_identity" | "challenging" | "verified" | "revoked";
                                      browserConversationId: string | null;
                                      conversationKey: string | null;
                                      role: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      verifiedAt: string | null;
                                      revokedAt: string | null;
                                      revokedReason: string | null;
                                      inFlightDispatchId: string | null;
                                      lastDecision: {
                                          /**
                                    @enum {string}
                                    */
                                          decision:
                                              | "no_goal"
                                              | "goal_not_eligible"
                                              | "binding_unavailable"
                                              | "lifecycle_wait"
                                              | "human_activity"
                                              | "turn_already_continued"
                                              | "work_active"
                                              | "dispatch_refused"
                                              | "dispatched"
                                              | "delivery_observed"
                                              | "delivery_ambiguous"
                                              | "not_sent"
                                              | "turn_cancelled"
                                              | "observation_failed"
                                              | "tab_closed"
                                              | "enrollment_pending"
                                              | "challenge_submitted"
                                              | "enrollment_failed"
                                              | "goal_activated"
                                              | "transport_recovering"
                                              | "enrollment_recovered"
                                              | "transport_suspended";
                                          lifecycle: ("generating" | "completed" | "cancelled" | "inactive" | "unknown") | null;
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          observedAt: string;
                                      } | null;
                                      /**
                                @enum {string}
                                */
                                      origin: "operator" | "goal_request";
                                      activation: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "awaiting_identity" | "awaiting_turn_end" | "challenge_submitted" | "activated" | "failed";
                                          /**
                                    Format: date-time
                                    */
                                          requestedAt: string;
                                          /**
                                    Format: date-time
                                    */
                                          expiresAt: string;
                                          settledAt: string | null;
                                          outcome: string | null;
                                      } | null;
                                      recovery?: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "transient_loss" | "reconnecting" | "re_verifying" | "suspended";
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          since: string;
                                          attempts: number;
                                          nextAttemptAt: string | null;
                                          lastError: string | null;
                                          /**
                                    Format: date-time
                                    */
                                          confirmedClosedAt?: string;
                                      } | null;
                                  }[]
                                | null;
                            readonly goals: {
                                recordKey: string;
                                recordVersion: 1 | 2;
                                orphaned: boolean;
                                conversationKey: string | null;
                                role: string | null;
                                workspace: string | null;
                                workspaceLabel: string | null;
                                revision: number;
                                id: string;
                                title: string;
                                objective: string | null;
                                description: string;
                                /**
                                @enum {string}
                                */
                                status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                readonly acceptanceCriteria: string[];
                                readonly userRequirements: string[];
                                readonly remainingWork: string[];
                                progressPercent: number;
                                progressSummary: string;
                                readonly reportedEvidence: string[];
                                readonly observedChecks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "gateway_command" | "gateway_xacpx_validator";
                                    name: string;
                                    scope?: string;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                    observedAt: string;
                                    /**
                                    Format: date-time
                                    */
                                    startedAt?: string;
                                    executionId?: string;
                                    stale: boolean;
                                    invalidatedAt: string | null;
                                    detail?: string;
                                }[];
                                readonly evidence: {
                                    readonly passed: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly pending: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly outstanding: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                };
                                completion: {
                                    recordedAt: string;
                                    summary: string;
                                    readonly criteria: {
                                        criterion: string;
                                        /**
                                        @enum {string}
                                        */
                                        origin: "user" | "agent";
                                        /**
                                        @enum {string}
                                        */
                                        status: "met" | "not_applicable";
                                        evidence: string;
                                        /**
                                        @enum {string}
                                        */
                                        basis: "observed" | "asserted";
                                        readonly observations: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    }[];
                                    readonly failures: {
                                        readonly observation: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        };
                                        explanation: string;
                                    }[];
                                    readonly limitations: string[];
                                    readonly observations: {
                                        readonly passed: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly pending: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly outstanding: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    };
                                } | null;
                                readonly checkpoints: {
                                    revision: number;
                                    recordedAt: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                    progressPercent: number;
                                    progressSummary: string;
                                    remainingWorkCount: number;
                                    passedCheckCount: number;
                                    fingerprint: string;
                                }[];
                                commandsRecovery: ("idle" | "busy" | "unavailable") | null;
                                clearBlockedReason: string | null;
                                delegatedWork: {
                                    totalTasks: number;
                                    unobservedTasks: number;
                                    readonly tasks: {
                                        taskId: string;
                                        agent: string;
                                        role: string;
                                        status: string;
                                        /**
                                        Format: date-time
                                        */
                                        updatedAt: string;
                                    }[];
                                    readonly peers: {
                                        total: number;
                                        unobserved: number;
                                        readonly requests: {
                                            requestId: string;
                                            target: string;
                                            status: string;
                                            /**
                                            Format: date-time
                                            */
                                            updatedAt: string;
                                        }[];
                                    };
                                } | null;
                                readonly budget: {
                                    maxContinuations: number;
                                    maxWallTimeMinutes: number;
                                    maxNoProgressContinuations: number;
                                };
                                readonly observedUsage: {
                                    continuationsDispatched: number;
                                    consecutiveNoProgress: number;
                                    activeElapsedMs: number;
                                    lastResumedAt: string | null;
                                    lastDispatchAt: string | null;
                                };
                                readonly remainingBudget: {
                                    continuationsRemaining: number;
                                    activeElapsedMs: number;
                                    wallTimeMinutesRemaining: number;
                                    noProgressContinuationsRemaining: number;
                                };
                                stopReason: {
                                    code: string;
                                    message: string;
                                    recordedAt: string;
                                } | null;
                                liveness?: {
                                    pendingTurnKey: string | null;
                                    pendingEnrollmentId: string | null;
                                    pendingSince: string | null;
                                    readonly prerequisiteIds: string[];
                                    waitReason: string | null;
                                    waitDetail: string | null;
                                    lastObservedAt: string | null;
                                    lastSettlementAt: string | null;
                                    lastSettlementSummary: string | null;
                                    nextRecoveryAction: string | null;
                                    overdue: boolean;
                                } | null;
                                providerWait?: {
                                    role: string;
                                    /**
                                    Format: date-time
                                    */
                                    requestedAt: string;
                                    lastCheckedAt: string | null;
                                    nextCheckAt: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "pending" | "waiting" | "available" | "unobservable";
                                } | null;
                                progressEvidence?: {
                                    workspaceMutations: number;
                                    delegatedDeliverables: number;
                                    validationChecks: number;
                                    lastEvaluation: {
                                        /**
                                        Format: date-time
                                        */
                                        recordedAt: string;
                                        revision: number;
                                        dispatchId: string | null;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "initial" | "advanced" | "no_progress";
                                        observedProgress: number;
                                        previousProgress: number;
                                        consecutiveNoProgress: number;
                                        reason: string;
                                        readonly evidenceKinds: ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
                                    } | null;
                                } | null;
                                inFlightDispatch: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                } | null;
                                readonly recentDispatches: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                }[];
                                createdAt: string;
                                updatedAt: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postResumeChatgptGoal: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    recordKey: string;
                    expectedRevision: number;
                    reason?: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-chatgpt-goals-v1";
                            observedAt: string;
                            /**
                            @enum {string}
                            */
                            automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
                            /**
                            @enum {string}
                            */
                            userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
                            readonly userConfirmedContinuationRoles: string[];
                            diagnosticProbes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                            browserTabs:
                                | {
                                      /**
                                Format: uuid
                                */
                                      enrollmentId: string;
                                      /**
                                @enum {string}
                                */
                                      status: "pending_identity" | "challenging" | "verified" | "revoked";
                                      browserConversationId: string | null;
                                      conversationKey: string | null;
                                      role: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      verifiedAt: string | null;
                                      revokedAt: string | null;
                                      revokedReason: string | null;
                                      inFlightDispatchId: string | null;
                                      lastDecision: {
                                          /**
                                    @enum {string}
                                    */
                                          decision:
                                              | "no_goal"
                                              | "goal_not_eligible"
                                              | "binding_unavailable"
                                              | "lifecycle_wait"
                                              | "human_activity"
                                              | "turn_already_continued"
                                              | "work_active"
                                              | "dispatch_refused"
                                              | "dispatched"
                                              | "delivery_observed"
                                              | "delivery_ambiguous"
                                              | "not_sent"
                                              | "turn_cancelled"
                                              | "observation_failed"
                                              | "tab_closed"
                                              | "enrollment_pending"
                                              | "challenge_submitted"
                                              | "enrollment_failed"
                                              | "goal_activated"
                                              | "transport_recovering"
                                              | "enrollment_recovered"
                                              | "transport_suspended";
                                          lifecycle: ("generating" | "completed" | "cancelled" | "inactive" | "unknown") | null;
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          observedAt: string;
                                      } | null;
                                      /**
                                @enum {string}
                                */
                                      origin: "operator" | "goal_request";
                                      activation: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "awaiting_identity" | "awaiting_turn_end" | "challenge_submitted" | "activated" | "failed";
                                          /**
                                    Format: date-time
                                    */
                                          requestedAt: string;
                                          /**
                                    Format: date-time
                                    */
                                          expiresAt: string;
                                          settledAt: string | null;
                                          outcome: string | null;
                                      } | null;
                                      recovery?: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "transient_loss" | "reconnecting" | "re_verifying" | "suspended";
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          since: string;
                                          attempts: number;
                                          nextAttemptAt: string | null;
                                          lastError: string | null;
                                          /**
                                    Format: date-time
                                    */
                                          confirmedClosedAt?: string;
                                      } | null;
                                  }[]
                                | null;
                            readonly goals: {
                                recordKey: string;
                                recordVersion: 1 | 2;
                                orphaned: boolean;
                                conversationKey: string | null;
                                role: string | null;
                                workspace: string | null;
                                workspaceLabel: string | null;
                                revision: number;
                                id: string;
                                title: string;
                                objective: string | null;
                                description: string;
                                /**
                                @enum {string}
                                */
                                status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                readonly acceptanceCriteria: string[];
                                readonly userRequirements: string[];
                                readonly remainingWork: string[];
                                progressPercent: number;
                                progressSummary: string;
                                readonly reportedEvidence: string[];
                                readonly observedChecks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "gateway_command" | "gateway_xacpx_validator";
                                    name: string;
                                    scope?: string;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                    observedAt: string;
                                    /**
                                    Format: date-time
                                    */
                                    startedAt?: string;
                                    executionId?: string;
                                    stale: boolean;
                                    invalidatedAt: string | null;
                                    detail?: string;
                                }[];
                                readonly evidence: {
                                    readonly passed: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly pending: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly outstanding: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                };
                                completion: {
                                    recordedAt: string;
                                    summary: string;
                                    readonly criteria: {
                                        criterion: string;
                                        /**
                                        @enum {string}
                                        */
                                        origin: "user" | "agent";
                                        /**
                                        @enum {string}
                                        */
                                        status: "met" | "not_applicable";
                                        evidence: string;
                                        /**
                                        @enum {string}
                                        */
                                        basis: "observed" | "asserted";
                                        readonly observations: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    }[];
                                    readonly failures: {
                                        readonly observation: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        };
                                        explanation: string;
                                    }[];
                                    readonly limitations: string[];
                                    readonly observations: {
                                        readonly passed: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly pending: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly outstanding: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    };
                                } | null;
                                readonly checkpoints: {
                                    revision: number;
                                    recordedAt: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                    progressPercent: number;
                                    progressSummary: string;
                                    remainingWorkCount: number;
                                    passedCheckCount: number;
                                    fingerprint: string;
                                }[];
                                commandsRecovery: ("idle" | "busy" | "unavailable") | null;
                                clearBlockedReason: string | null;
                                delegatedWork: {
                                    totalTasks: number;
                                    unobservedTasks: number;
                                    readonly tasks: {
                                        taskId: string;
                                        agent: string;
                                        role: string;
                                        status: string;
                                        /**
                                        Format: date-time
                                        */
                                        updatedAt: string;
                                    }[];
                                    readonly peers: {
                                        total: number;
                                        unobserved: number;
                                        readonly requests: {
                                            requestId: string;
                                            target: string;
                                            status: string;
                                            /**
                                            Format: date-time
                                            */
                                            updatedAt: string;
                                        }[];
                                    };
                                } | null;
                                readonly budget: {
                                    maxContinuations: number;
                                    maxWallTimeMinutes: number;
                                    maxNoProgressContinuations: number;
                                };
                                readonly observedUsage: {
                                    continuationsDispatched: number;
                                    consecutiveNoProgress: number;
                                    activeElapsedMs: number;
                                    lastResumedAt: string | null;
                                    lastDispatchAt: string | null;
                                };
                                readonly remainingBudget: {
                                    continuationsRemaining: number;
                                    activeElapsedMs: number;
                                    wallTimeMinutesRemaining: number;
                                    noProgressContinuationsRemaining: number;
                                };
                                stopReason: {
                                    code: string;
                                    message: string;
                                    recordedAt: string;
                                } | null;
                                liveness?: {
                                    pendingTurnKey: string | null;
                                    pendingEnrollmentId: string | null;
                                    pendingSince: string | null;
                                    readonly prerequisiteIds: string[];
                                    waitReason: string | null;
                                    waitDetail: string | null;
                                    lastObservedAt: string | null;
                                    lastSettlementAt: string | null;
                                    lastSettlementSummary: string | null;
                                    nextRecoveryAction: string | null;
                                    overdue: boolean;
                                } | null;
                                providerWait?: {
                                    role: string;
                                    /**
                                    Format: date-time
                                    */
                                    requestedAt: string;
                                    lastCheckedAt: string | null;
                                    nextCheckAt: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "pending" | "waiting" | "available" | "unobservable";
                                } | null;
                                progressEvidence?: {
                                    workspaceMutations: number;
                                    delegatedDeliverables: number;
                                    validationChecks: number;
                                    lastEvaluation: {
                                        /**
                                        Format: date-time
                                        */
                                        recordedAt: string;
                                        revision: number;
                                        dispatchId: string | null;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "initial" | "advanced" | "no_progress";
                                        observedProgress: number;
                                        previousProgress: number;
                                        consecutiveNoProgress: number;
                                        reason: string;
                                        readonly evidenceKinds: ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
                                    } | null;
                                } | null;
                                inFlightDispatch: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                } | null;
                                readonly recentDispatches: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                }[];
                                createdAt: string;
                                updatedAt: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postCancelChatgptGoal: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    recordKey: string;
                    expectedRevision: number;
                    reason?: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-chatgpt-goals-v1";
                            observedAt: string;
                            /**
                            @enum {string}
                            */
                            automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
                            /**
                            @enum {string}
                            */
                            userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
                            readonly userConfirmedContinuationRoles: string[];
                            diagnosticProbes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                            browserTabs:
                                | {
                                      /**
                                Format: uuid
                                */
                                      enrollmentId: string;
                                      /**
                                @enum {string}
                                */
                                      status: "pending_identity" | "challenging" | "verified" | "revoked";
                                      browserConversationId: string | null;
                                      conversationKey: string | null;
                                      role: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      verifiedAt: string | null;
                                      revokedAt: string | null;
                                      revokedReason: string | null;
                                      inFlightDispatchId: string | null;
                                      lastDecision: {
                                          /**
                                    @enum {string}
                                    */
                                          decision:
                                              | "no_goal"
                                              | "goal_not_eligible"
                                              | "binding_unavailable"
                                              | "lifecycle_wait"
                                              | "human_activity"
                                              | "turn_already_continued"
                                              | "work_active"
                                              | "dispatch_refused"
                                              | "dispatched"
                                              | "delivery_observed"
                                              | "delivery_ambiguous"
                                              | "not_sent"
                                              | "turn_cancelled"
                                              | "observation_failed"
                                              | "tab_closed"
                                              | "enrollment_pending"
                                              | "challenge_submitted"
                                              | "enrollment_failed"
                                              | "goal_activated"
                                              | "transport_recovering"
                                              | "enrollment_recovered"
                                              | "transport_suspended";
                                          lifecycle: ("generating" | "completed" | "cancelled" | "inactive" | "unknown") | null;
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          observedAt: string;
                                      } | null;
                                      /**
                                @enum {string}
                                */
                                      origin: "operator" | "goal_request";
                                      activation: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "awaiting_identity" | "awaiting_turn_end" | "challenge_submitted" | "activated" | "failed";
                                          /**
                                    Format: date-time
                                    */
                                          requestedAt: string;
                                          /**
                                    Format: date-time
                                    */
                                          expiresAt: string;
                                          settledAt: string | null;
                                          outcome: string | null;
                                      } | null;
                                      recovery?: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "transient_loss" | "reconnecting" | "re_verifying" | "suspended";
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          since: string;
                                          attempts: number;
                                          nextAttemptAt: string | null;
                                          lastError: string | null;
                                          /**
                                    Format: date-time
                                    */
                                          confirmedClosedAt?: string;
                                      } | null;
                                  }[]
                                | null;
                            readonly goals: {
                                recordKey: string;
                                recordVersion: 1 | 2;
                                orphaned: boolean;
                                conversationKey: string | null;
                                role: string | null;
                                workspace: string | null;
                                workspaceLabel: string | null;
                                revision: number;
                                id: string;
                                title: string;
                                objective: string | null;
                                description: string;
                                /**
                                @enum {string}
                                */
                                status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                readonly acceptanceCriteria: string[];
                                readonly userRequirements: string[];
                                readonly remainingWork: string[];
                                progressPercent: number;
                                progressSummary: string;
                                readonly reportedEvidence: string[];
                                readonly observedChecks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "gateway_command" | "gateway_xacpx_validator";
                                    name: string;
                                    scope?: string;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                    observedAt: string;
                                    /**
                                    Format: date-time
                                    */
                                    startedAt?: string;
                                    executionId?: string;
                                    stale: boolean;
                                    invalidatedAt: string | null;
                                    detail?: string;
                                }[];
                                readonly evidence: {
                                    readonly passed: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly pending: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly outstanding: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                };
                                completion: {
                                    recordedAt: string;
                                    summary: string;
                                    readonly criteria: {
                                        criterion: string;
                                        /**
                                        @enum {string}
                                        */
                                        origin: "user" | "agent";
                                        /**
                                        @enum {string}
                                        */
                                        status: "met" | "not_applicable";
                                        evidence: string;
                                        /**
                                        @enum {string}
                                        */
                                        basis: "observed" | "asserted";
                                        readonly observations: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    }[];
                                    readonly failures: {
                                        readonly observation: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        };
                                        explanation: string;
                                    }[];
                                    readonly limitations: string[];
                                    readonly observations: {
                                        readonly passed: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly pending: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly outstanding: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    };
                                } | null;
                                readonly checkpoints: {
                                    revision: number;
                                    recordedAt: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                    progressPercent: number;
                                    progressSummary: string;
                                    remainingWorkCount: number;
                                    passedCheckCount: number;
                                    fingerprint: string;
                                }[];
                                commandsRecovery: ("idle" | "busy" | "unavailable") | null;
                                clearBlockedReason: string | null;
                                delegatedWork: {
                                    totalTasks: number;
                                    unobservedTasks: number;
                                    readonly tasks: {
                                        taskId: string;
                                        agent: string;
                                        role: string;
                                        status: string;
                                        /**
                                        Format: date-time
                                        */
                                        updatedAt: string;
                                    }[];
                                    readonly peers: {
                                        total: number;
                                        unobserved: number;
                                        readonly requests: {
                                            requestId: string;
                                            target: string;
                                            status: string;
                                            /**
                                            Format: date-time
                                            */
                                            updatedAt: string;
                                        }[];
                                    };
                                } | null;
                                readonly budget: {
                                    maxContinuations: number;
                                    maxWallTimeMinutes: number;
                                    maxNoProgressContinuations: number;
                                };
                                readonly observedUsage: {
                                    continuationsDispatched: number;
                                    consecutiveNoProgress: number;
                                    activeElapsedMs: number;
                                    lastResumedAt: string | null;
                                    lastDispatchAt: string | null;
                                };
                                readonly remainingBudget: {
                                    continuationsRemaining: number;
                                    activeElapsedMs: number;
                                    wallTimeMinutesRemaining: number;
                                    noProgressContinuationsRemaining: number;
                                };
                                stopReason: {
                                    code: string;
                                    message: string;
                                    recordedAt: string;
                                } | null;
                                liveness?: {
                                    pendingTurnKey: string | null;
                                    pendingEnrollmentId: string | null;
                                    pendingSince: string | null;
                                    readonly prerequisiteIds: string[];
                                    waitReason: string | null;
                                    waitDetail: string | null;
                                    lastObservedAt: string | null;
                                    lastSettlementAt: string | null;
                                    lastSettlementSummary: string | null;
                                    nextRecoveryAction: string | null;
                                    overdue: boolean;
                                } | null;
                                providerWait?: {
                                    role: string;
                                    /**
                                    Format: date-time
                                    */
                                    requestedAt: string;
                                    lastCheckedAt: string | null;
                                    nextCheckAt: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "pending" | "waiting" | "available" | "unobservable";
                                } | null;
                                progressEvidence?: {
                                    workspaceMutations: number;
                                    delegatedDeliverables: number;
                                    validationChecks: number;
                                    lastEvaluation: {
                                        /**
                                        Format: date-time
                                        */
                                        recordedAt: string;
                                        revision: number;
                                        dispatchId: string | null;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "initial" | "advanced" | "no_progress";
                                        observedProgress: number;
                                        previousProgress: number;
                                        consecutiveNoProgress: number;
                                        reason: string;
                                        readonly evidenceKinds: ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
                                    } | null;
                                } | null;
                                inFlightDispatch: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                } | null;
                                readonly recentDispatches: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                }[];
                                createdAt: string;
                                updatedAt: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postArchiveChatgptGoal: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    recordKey: string;
                    expectedRevision: number;
                    reason?: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-chatgpt-goals-v1";
                            observedAt: string;
                            /**
                            @enum {string}
                            */
                            automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
                            /**
                            @enum {string}
                            */
                            userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
                            readonly userConfirmedContinuationRoles: string[];
                            diagnosticProbes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                            browserTabs:
                                | {
                                      /**
                                Format: uuid
                                */
                                      enrollmentId: string;
                                      /**
                                @enum {string}
                                */
                                      status: "pending_identity" | "challenging" | "verified" | "revoked";
                                      browserConversationId: string | null;
                                      conversationKey: string | null;
                                      role: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      verifiedAt: string | null;
                                      revokedAt: string | null;
                                      revokedReason: string | null;
                                      inFlightDispatchId: string | null;
                                      lastDecision: {
                                          /**
                                    @enum {string}
                                    */
                                          decision:
                                              | "no_goal"
                                              | "goal_not_eligible"
                                              | "binding_unavailable"
                                              | "lifecycle_wait"
                                              | "human_activity"
                                              | "turn_already_continued"
                                              | "work_active"
                                              | "dispatch_refused"
                                              | "dispatched"
                                              | "delivery_observed"
                                              | "delivery_ambiguous"
                                              | "not_sent"
                                              | "turn_cancelled"
                                              | "observation_failed"
                                              | "tab_closed"
                                              | "enrollment_pending"
                                              | "challenge_submitted"
                                              | "enrollment_failed"
                                              | "goal_activated"
                                              | "transport_recovering"
                                              | "enrollment_recovered"
                                              | "transport_suspended";
                                          lifecycle: ("generating" | "completed" | "cancelled" | "inactive" | "unknown") | null;
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          observedAt: string;
                                      } | null;
                                      /**
                                @enum {string}
                                */
                                      origin: "operator" | "goal_request";
                                      activation: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "awaiting_identity" | "awaiting_turn_end" | "challenge_submitted" | "activated" | "failed";
                                          /**
                                    Format: date-time
                                    */
                                          requestedAt: string;
                                          /**
                                    Format: date-time
                                    */
                                          expiresAt: string;
                                          settledAt: string | null;
                                          outcome: string | null;
                                      } | null;
                                      recovery?: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "transient_loss" | "reconnecting" | "re_verifying" | "suspended";
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          since: string;
                                          attempts: number;
                                          nextAttemptAt: string | null;
                                          lastError: string | null;
                                          /**
                                    Format: date-time
                                    */
                                          confirmedClosedAt?: string;
                                      } | null;
                                  }[]
                                | null;
                            readonly goals: {
                                recordKey: string;
                                recordVersion: 1 | 2;
                                orphaned: boolean;
                                conversationKey: string | null;
                                role: string | null;
                                workspace: string | null;
                                workspaceLabel: string | null;
                                revision: number;
                                id: string;
                                title: string;
                                objective: string | null;
                                description: string;
                                /**
                                @enum {string}
                                */
                                status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                readonly acceptanceCriteria: string[];
                                readonly userRequirements: string[];
                                readonly remainingWork: string[];
                                progressPercent: number;
                                progressSummary: string;
                                readonly reportedEvidence: string[];
                                readonly observedChecks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "gateway_command" | "gateway_xacpx_validator";
                                    name: string;
                                    scope?: string;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                    observedAt: string;
                                    /**
                                    Format: date-time
                                    */
                                    startedAt?: string;
                                    executionId?: string;
                                    stale: boolean;
                                    invalidatedAt: string | null;
                                    detail?: string;
                                }[];
                                readonly evidence: {
                                    readonly passed: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly pending: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly outstanding: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                };
                                completion: {
                                    recordedAt: string;
                                    summary: string;
                                    readonly criteria: {
                                        criterion: string;
                                        /**
                                        @enum {string}
                                        */
                                        origin: "user" | "agent";
                                        /**
                                        @enum {string}
                                        */
                                        status: "met" | "not_applicable";
                                        evidence: string;
                                        /**
                                        @enum {string}
                                        */
                                        basis: "observed" | "asserted";
                                        readonly observations: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    }[];
                                    readonly failures: {
                                        readonly observation: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        };
                                        explanation: string;
                                    }[];
                                    readonly limitations: string[];
                                    readonly observations: {
                                        readonly passed: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly pending: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly outstanding: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    };
                                } | null;
                                readonly checkpoints: {
                                    revision: number;
                                    recordedAt: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                    progressPercent: number;
                                    progressSummary: string;
                                    remainingWorkCount: number;
                                    passedCheckCount: number;
                                    fingerprint: string;
                                }[];
                                commandsRecovery: ("idle" | "busy" | "unavailable") | null;
                                clearBlockedReason: string | null;
                                delegatedWork: {
                                    totalTasks: number;
                                    unobservedTasks: number;
                                    readonly tasks: {
                                        taskId: string;
                                        agent: string;
                                        role: string;
                                        status: string;
                                        /**
                                        Format: date-time
                                        */
                                        updatedAt: string;
                                    }[];
                                    readonly peers: {
                                        total: number;
                                        unobserved: number;
                                        readonly requests: {
                                            requestId: string;
                                            target: string;
                                            status: string;
                                            /**
                                            Format: date-time
                                            */
                                            updatedAt: string;
                                        }[];
                                    };
                                } | null;
                                readonly budget: {
                                    maxContinuations: number;
                                    maxWallTimeMinutes: number;
                                    maxNoProgressContinuations: number;
                                };
                                readonly observedUsage: {
                                    continuationsDispatched: number;
                                    consecutiveNoProgress: number;
                                    activeElapsedMs: number;
                                    lastResumedAt: string | null;
                                    lastDispatchAt: string | null;
                                };
                                readonly remainingBudget: {
                                    continuationsRemaining: number;
                                    activeElapsedMs: number;
                                    wallTimeMinutesRemaining: number;
                                    noProgressContinuationsRemaining: number;
                                };
                                stopReason: {
                                    code: string;
                                    message: string;
                                    recordedAt: string;
                                } | null;
                                liveness?: {
                                    pendingTurnKey: string | null;
                                    pendingEnrollmentId: string | null;
                                    pendingSince: string | null;
                                    readonly prerequisiteIds: string[];
                                    waitReason: string | null;
                                    waitDetail: string | null;
                                    lastObservedAt: string | null;
                                    lastSettlementAt: string | null;
                                    lastSettlementSummary: string | null;
                                    nextRecoveryAction: string | null;
                                    overdue: boolean;
                                } | null;
                                providerWait?: {
                                    role: string;
                                    /**
                                    Format: date-time
                                    */
                                    requestedAt: string;
                                    lastCheckedAt: string | null;
                                    nextCheckAt: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "pending" | "waiting" | "available" | "unobservable";
                                } | null;
                                progressEvidence?: {
                                    workspaceMutations: number;
                                    delegatedDeliverables: number;
                                    validationChecks: number;
                                    lastEvaluation: {
                                        /**
                                        Format: date-time
                                        */
                                        recordedAt: string;
                                        revision: number;
                                        dispatchId: string | null;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "initial" | "advanced" | "no_progress";
                                        observedProgress: number;
                                        previousProgress: number;
                                        consecutiveNoProgress: number;
                                        reason: string;
                                        readonly evidenceKinds: ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
                                    } | null;
                                } | null;
                                inFlightDispatch: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                } | null;
                                readonly recentDispatches: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                }[];
                                createdAt: string;
                                updatedAt: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
    postReconcileChatgptGoal: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    recordKey: string;
                    expectedRevision: number;
                    /**
                    Format: uuid
                    */
                    dispatchId: string;
                    /**
                    @enum {string}
                    */
                    outcome: "acknowledged" | "cancelled";
                    reason?: string;
                };
            };
        };
        responses: {
            /**
            @description Command completed successfully.
            */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: true;
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-chatgpt-goals-v1";
                            observedAt: string;
                            /**
                            @enum {string}
                            */
                            automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
                            /**
                            @enum {string}
                            */
                            userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
                            readonly userConfirmedContinuationRoles: string[];
                            diagnosticProbes:
                                | {
                                      /**
                                Format: uuid
                                */
                                      probeId: string;
                                      role: string;
                                      /**
                                Format: date-time
                                */
                                      issuedAt: string;
                                      /**
                                Format: date-time
                                */
                                      expiresAt: string;
                                      claimedAt: string | null;
                                      /**
                                Format: date-time
                                */
                                      reportExpiresAt?: string;
                                      widgetResourceUri?: string;
                                      /**
                                @enum {string}
                                */
                                      widgetBridgeOutcome: "not_observed" | "acknowledged" | "denied" | "ambiguous" | "not_sent";
                                      widgetBridgeAmbiguity?:
                                          | {
                                                /**
                                    @enum {string}
                                    */
                                                reason:
                                                    | "acknowledgment_timeout"
                                                    | "host_reported_failure"
                                                    | "malformed_reply"
                                                    | "resource_teardown"
                                                    | "tool_cancelled";
                                            }
                                          | {
                                                /**
                                    @constant
                                    */
                                                reason: "rpc_error";
                                                rpcErrorCode: number;
                                            };
                                      /**
                                Format: date-time
                                */
                                      widgetReportedAt?: string;
                                      /**
                                @constant
                                */
                                      hostDelivery: "not_observed";
                                  }[]
                                | null;
                            browserTabs:
                                | {
                                      /**
                                Format: uuid
                                */
                                      enrollmentId: string;
                                      /**
                                @enum {string}
                                */
                                      status: "pending_identity" | "challenging" | "verified" | "revoked";
                                      browserConversationId: string | null;
                                      conversationKey: string | null;
                                      role: string | null;
                                      /**
                                Format: date-time
                                */
                                      createdAt: string;
                                      verifiedAt: string | null;
                                      revokedAt: string | null;
                                      revokedReason: string | null;
                                      inFlightDispatchId: string | null;
                                      lastDecision: {
                                          /**
                                    @enum {string}
                                    */
                                          decision:
                                              | "no_goal"
                                              | "goal_not_eligible"
                                              | "binding_unavailable"
                                              | "lifecycle_wait"
                                              | "human_activity"
                                              | "turn_already_continued"
                                              | "work_active"
                                              | "dispatch_refused"
                                              | "dispatched"
                                              | "delivery_observed"
                                              | "delivery_ambiguous"
                                              | "not_sent"
                                              | "turn_cancelled"
                                              | "observation_failed"
                                              | "tab_closed"
                                              | "enrollment_pending"
                                              | "challenge_submitted"
                                              | "enrollment_failed"
                                              | "goal_activated"
                                              | "transport_recovering"
                                              | "enrollment_recovered"
                                              | "transport_suspended";
                                          lifecycle: ("generating" | "completed" | "cancelled" | "inactive" | "unknown") | null;
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          observedAt: string;
                                      } | null;
                                      /**
                                @enum {string}
                                */
                                      origin: "operator" | "goal_request";
                                      activation: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "awaiting_identity" | "awaiting_turn_end" | "challenge_submitted" | "activated" | "failed";
                                          /**
                                    Format: date-time
                                    */
                                          requestedAt: string;
                                          /**
                                    Format: date-time
                                    */
                                          expiresAt: string;
                                          settledAt: string | null;
                                          outcome: string | null;
                                      } | null;
                                      recovery?: {
                                          /**
                                    @enum {string}
                                    */
                                          state: "transient_loss" | "reconnecting" | "re_verifying" | "suspended";
                                          reason: string;
                                          /**
                                    Format: date-time
                                    */
                                          since: string;
                                          attempts: number;
                                          nextAttemptAt: string | null;
                                          lastError: string | null;
                                          /**
                                    Format: date-time
                                    */
                                          confirmedClosedAt?: string;
                                      } | null;
                                  }[]
                                | null;
                            readonly goals: {
                                recordKey: string;
                                recordVersion: 1 | 2;
                                orphaned: boolean;
                                conversationKey: string | null;
                                role: string | null;
                                workspace: string | null;
                                workspaceLabel: string | null;
                                revision: number;
                                id: string;
                                title: string;
                                objective: string | null;
                                description: string;
                                /**
                                @enum {string}
                                */
                                status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                readonly acceptanceCriteria: string[];
                                readonly userRequirements: string[];
                                readonly remainingWork: string[];
                                progressPercent: number;
                                progressSummary: string;
                                readonly reportedEvidence: string[];
                                readonly observedChecks: {
                                    id: string;
                                    /**
                                    @enum {string}
                                    */
                                    source: "gateway_command" | "gateway_xacpx_validator";
                                    name: string;
                                    scope?: string;
                                    /**
                                    @enum {string}
                                    */
                                    outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                    observedAt: string;
                                    /**
                                    Format: date-time
                                    */
                                    startedAt?: string;
                                    executionId?: string;
                                    stale: boolean;
                                    invalidatedAt: string | null;
                                    detail?: string;
                                }[];
                                readonly evidence: {
                                    readonly passed: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly pending: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                    readonly outstanding: {
                                        id: string;
                                        /**
                                        @enum {string}
                                        */
                                        source: "gateway_command" | "gateway_xacpx_validator";
                                        name: string;
                                        scope?: string;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                        /**
                                        @enum {string}
                                        */
                                        freshness: "fresh" | "stale" | "unverified";
                                        executionId?: string;
                                    }[];
                                };
                                completion: {
                                    recordedAt: string;
                                    summary: string;
                                    readonly criteria: {
                                        criterion: string;
                                        /**
                                        @enum {string}
                                        */
                                        origin: "user" | "agent";
                                        /**
                                        @enum {string}
                                        */
                                        status: "met" | "not_applicable";
                                        evidence: string;
                                        /**
                                        @enum {string}
                                        */
                                        basis: "observed" | "asserted";
                                        readonly observations: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    }[];
                                    readonly failures: {
                                        readonly observation: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        };
                                        explanation: string;
                                    }[];
                                    readonly limitations: string[];
                                    readonly observations: {
                                        readonly passed: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly pending: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                        readonly outstanding: {
                                            id: string;
                                            /**
                                            @enum {string}
                                            */
                                            source: "gateway_command" | "gateway_xacpx_validator";
                                            name: string;
                                            scope?: string;
                                            /**
                                            @enum {string}
                                            */
                                            outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
                                            /**
                                            @enum {string}
                                            */
                                            freshness: "fresh" | "stale" | "unverified";
                                            executionId?: string;
                                        }[];
                                    };
                                } | null;
                                readonly checkpoints: {
                                    revision: number;
                                    recordedAt: string;
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "paused" | "blocked" | "completed" | "cancelled";
                                    progressPercent: number;
                                    progressSummary: string;
                                    remainingWorkCount: number;
                                    passedCheckCount: number;
                                    fingerprint: string;
                                }[];
                                commandsRecovery: ("idle" | "busy" | "unavailable") | null;
                                clearBlockedReason: string | null;
                                delegatedWork: {
                                    totalTasks: number;
                                    unobservedTasks: number;
                                    readonly tasks: {
                                        taskId: string;
                                        agent: string;
                                        role: string;
                                        status: string;
                                        /**
                                        Format: date-time
                                        */
                                        updatedAt: string;
                                    }[];
                                    readonly peers: {
                                        total: number;
                                        unobserved: number;
                                        readonly requests: {
                                            requestId: string;
                                            target: string;
                                            status: string;
                                            /**
                                            Format: date-time
                                            */
                                            updatedAt: string;
                                        }[];
                                    };
                                } | null;
                                readonly budget: {
                                    maxContinuations: number;
                                    maxWallTimeMinutes: number;
                                    maxNoProgressContinuations: number;
                                };
                                readonly observedUsage: {
                                    continuationsDispatched: number;
                                    consecutiveNoProgress: number;
                                    activeElapsedMs: number;
                                    lastResumedAt: string | null;
                                    lastDispatchAt: string | null;
                                };
                                readonly remainingBudget: {
                                    continuationsRemaining: number;
                                    activeElapsedMs: number;
                                    wallTimeMinutesRemaining: number;
                                    noProgressContinuationsRemaining: number;
                                };
                                stopReason: {
                                    code: string;
                                    message: string;
                                    recordedAt: string;
                                } | null;
                                liveness?: {
                                    pendingTurnKey: string | null;
                                    pendingEnrollmentId: string | null;
                                    pendingSince: string | null;
                                    readonly prerequisiteIds: string[];
                                    waitReason: string | null;
                                    waitDetail: string | null;
                                    lastObservedAt: string | null;
                                    lastSettlementAt: string | null;
                                    lastSettlementSummary: string | null;
                                    nextRecoveryAction: string | null;
                                    overdue: boolean;
                                } | null;
                                providerWait?: {
                                    role: string;
                                    /**
                                    Format: date-time
                                    */
                                    requestedAt: string;
                                    lastCheckedAt: string | null;
                                    nextCheckAt: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    state: "pending" | "waiting" | "available" | "unobservable";
                                } | null;
                                progressEvidence?: {
                                    workspaceMutations: number;
                                    delegatedDeliverables: number;
                                    validationChecks: number;
                                    lastEvaluation: {
                                        /**
                                        Format: date-time
                                        */
                                        recordedAt: string;
                                        revision: number;
                                        dispatchId: string | null;
                                        /**
                                        @enum {string}
                                        */
                                        outcome: "initial" | "advanced" | "no_progress";
                                        observedProgress: number;
                                        previousProgress: number;
                                        consecutiveNoProgress: number;
                                        reason: string;
                                        readonly evidenceKinds: ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
                                    } | null;
                                } | null;
                                inFlightDispatch: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                } | null;
                                readonly recentDispatches: {
                                    dispatchId: string;
                                    revision: number;
                                    /**
                                    @enum {string}
                                    */
                                    mode: "user_confirmed" | "automatic";
                                    /**
                                    @enum {string}
                                    */
                                    status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
                                    progressFingerprint?: string;
                                    requestedAt: string;
                                    claimedAt: string | null;
                                    settledAt: string | null;
                                    reason: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    deliveryEvidence?: "acknowledgment" | "observed_turn" | "authenticated_lookup" | "operator";
                                }[];
                                createdAt: string;
                                updatedAt: string;
                            }[];
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Validation error.
            */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
            /**
            @description Command failed.
            */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /**
                        @constant
                        */
                        ok: false;
                        error: {
                            code: string;
                            message: string;
                            hint?: string;
                            retryable?: boolean;
                        };
                        meta: {
                            command: string;
                            duration: string;
                        };
                    };
                };
            };
        };
    };
}
