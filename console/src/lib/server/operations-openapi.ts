// Generated from Incur's OpenAPI document. Do not edit directly.

export type JsonValue = import("@simulatorlife/autodev-core").PlaytestJsonValue;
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
    "/get-providers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the Runtime provider catalog with routing, health, quota, and reconciliation observations.
        */
        get: operations["getGetProviders"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-provider-models": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the Runtime's current provider model discovery snapshots without starting discovery.
        */
        get: operations["getGetProviderModels"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-provider-versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the Runtime's latest provider CLI version observations without starting CLI reads.
        */
        get: operations["getGetProviderVersions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-permissions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the canonical permission policy and effective role capability matrix.
        */
        get: operations["getGetPermissions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-routing": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the current router policy, active routes, cooldowns, and allocation verdicts.
        */
        get: operations["getGetRouting"];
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
    "/get-mcp-runtime": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read gateway observations of MCP calls, health, in-flight work and native task scopes.
        */
        get: operations["getGetMcpRuntime"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-mcp-applied": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the MCP launch configuration the Runtime applied, with its reconciliation against the canonical declaration.
        */
        get: operations["getGetMcpApplied"];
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
    "/get-hooks-applied": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the Codex hook projection the Runtime applied alongside its canonical declaration.
        */
        get: operations["getGetHooksApplied"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-prompts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read the canonical RuleSync prompt collection.
        */
        get: operations["getGetPrompts"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-prompt-detail": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read one canonical command or role prompt with its current Runtime projection state.
        */
        get: operations["getGetPromptDetail"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/list-prompt-versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        List a bounded page of committed versions for one canonical RuleSync command.
        */
        get: operations["getListPromptVersions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-prompt-version": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read one immutable committed RuleSync prompt version and its diff.
        */
        get: operations["getGetPromptVersion"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-skills": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read canonical RuleSync skills, Runtime install scopes and observed usage.
        */
        get: operations["getGetSkills"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/get-skill-content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read one canonical RuleSync skill source with its current installed-source state.
        */
        get: operations["getGetSkillContent"];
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
    "/playtesting/capabilities": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Inspect playtesting capabilities, budget limits, allowed scenarios and policies for an approved workspace.
        */
        post: operations["postPlaytestingCapabilities"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/run": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Start one versioned PlaytestLaunchRequest with a capabilityRevision from playtest.capabilities and a unique client requestId that remains stable across uncertain retries. mode=adapter-accelerated with operation.kind=batch runs an ordered approved assignment set; mode=autonomous-visual requires a Workspaces-approved target and policyId=smart-direct; mode=scripted-regression requires an approved replay recipe. Runtime refuses unavailable modes and never substitutes another mode.
        */
        post: operations["postPlaytestingRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/activeRuns": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        List active run identifiers in the caller's authorized workspace.
        */
        post: operations["postPlaytestingActiveRuns"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/lookupRequest": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Recover a launch with its original requestId after an uncertain POST; lookup is scoped to the trusted actor and workspace and never starts a new run.
        */
        post: operations["postPlaytestingLookupRequest"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/wait": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Read run status immediately or wait a bounded duration for its result.
        */
        post: operations["postPlaytestingWait"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Cancel one active batch by its server-generated immutable batch id; every in-flight assignment stops.
        */
        post: operations["postPlaytestingCancel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/listEpisodes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        List indexed playtest episodes with validated filtering and keyset pagination.
        */
        get: operations["getPlaytestingListEpisodes"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/readEpisode": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read an indexed playtest episode record and its latest review.
        */
        get: operations["getPlaytestingReadEpisode"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/readWindow": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
        Read a bounded step window from an episode artifact, filtered to the requested step range.
        */
        get: operations["getPlaytestingReadWindow"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/metrics": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Calculate or retrieve deterministic playtest metrics for an episode or batch.
        */
        post: operations["postPlaytestingMetrics"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/compare": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Return the latest code-owned PlaytestComparison stored for a benchmark/experiment pair. Never computes or fabricates a comparison inline.
        */
        post: operations["postPlaytestingCompare"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/decideComparison": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Append a root/operator-authored promote-or-hold decision to the exact current stored comparison revision. Promotion records eligibility only; this tool never deploys, merges, or changes a workspace approval.
        */
        post: operations["postPlaytestingDecideComparison"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/prepareReview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Return the frozen, prebuilt and bounded evidence packet for one preselected completed session. The packet's omitted-window reasons and artifact hashes are authoritative; do not substitute ad hoc trace reads.
        */
        post: operations["postPlaytestingPrepareReview"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/prepareCrossSessionReview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Prepare bounded evidence packets for an explicit selection of persisted sessions. Runtime owns eligibility, the per-batch critique cap, and a named receipt for every selected session that contributed no packet. This tool does not invoke a model. Each packet belongs to exactly one session, so later cross-session synthesis must cite each contributing session's own packet and be reported as cross-session.
        */
        post: operations["postPlaytestingPrepareCrossSessionReview"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/submitDiscoveryReview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Persist one unscored, evidence-cited hypothesis review for an autonomous visual discovery packet. This tool cannot score a session, assert a verified bug, or produce a finding.
        */
        post: operations["postPlaytestingSubmitDiscoveryReview"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/submitReview": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Submit an immutable playtest review for an episode with evidence locator validation against the real stored evidence index.
        */
        post: operations["postPlaytestingSubmitReview"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/submitCrossSessionSynthesis": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Persist one hypothesis-only batch synthesis. Every cited locator must belong to the exact Runtime-selected packet for that episode; this artifact is distinct from all per-session reviews.
        */
        post: operations["postPlaytestingSubmitCrossSessionSynthesis"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/findings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        List verified or hypothesized playtest findings with filter and pagination.
        */
        post: operations["postPlaytestingFindings"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/issueDrafts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Propose review-gated issue drafts for a workspace's findings. AutoDev never publishes: drafts are returned for an operator to read, and every draft carries requiresOperatorAction.
        */
        post: operations["postPlaytestingIssueDrafts"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/policyValidity": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Derive PlayerPolicyValidity for the policies a batch actually ran, per measurement contract §6. Reports a validity record plus the sentence a caller must carry when a policy may not stand in for a human player. This tool takes no human-evidence input: the held-out decision states and acceptance bounds are the project's preregistration, so with none registered every record is unvalidated-synthetic.
        */
        post: operations["postPlaytestingPolicyValidity"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/triageFindings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Rank a workspace's findings by the measurement contract §9 triage order and say why each one landed where it did. Findings whose exposure was never measured are reported as unmeasured rather than as zero exposure. Operator overrides are supplied per call, are carried with their author and reason, and are never persisted here.
        */
        post: operations["postPlaytestingTriageFindings"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/cohortMixShift": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Standardize per-cohort observation counts across runs against the approved benchmark's frozen cohort weights (§10/§11 mix-shift gate). This is a comparison, so it takes a reference and a candidate batch: a cohort mix can only have shifted between two builds. Refuses rather than padding: if the benchmark weights a cohort any supplied build never observed, or a build observed a cohort the benchmark does not weight, it names those cohorts and returns no result, because a zero-filled cohort would claim the run looked and observed nothing.
        */
        post: operations["postPlaytestingCohortMixShift"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/playtesting/branch": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
        Accept `{launchRequest}` using the same Core PlaytestLaunchRequest schema as playtest.run, including its current capabilityRevision and unique client requestId, with mode=adapter-accelerated and operation.kind=branch. Runtime requires a complete source episode, verified full-state/RNG checkpoint, an alternate legal action, and exact approved build/config provenance.
        */
        post: operations["postPlaytestingBranch"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        IncurOutput_postPlaytestingActiveRuns_Definition_0: JsonValue;
        IncurOutput_postPlaytestingActiveRuns: {
            readonly runs: {
                batchId: string;
                assignmentCount: number;
                createdAt: string;
                readonly sessions: {
                    assignmentId: string;
                    episodeId: string;
                }[];
                readonly status: {
                    batchId: string;
                    /**
                    @enum {string}
                    */
                    status: "running" | "persisting" | "completed" | "failed" | "cancelled" | "truncated";
                    cancellationReason: unknown | null;
                    result: components["schemas"]["IncurOutput_postPlaytestingActiveRuns_Definition_0"] | null;
                    error: {
                        code: string;
                        category: string;
                        retryable: boolean;
                        message: string;
                    } | null;
                };
            }[];
        } & {
            [key: string]: unknown;
        };
        IncurOutput_postPlaytestingWait_Definition_0: JsonValue;
        IncurOutput_postPlaytestingWait: {
            batchId: string;
            /**
            @enum {string}
            */
            status: "running" | "persisting" | "completed" | "failed" | "cancelled" | "truncated";
            cancellationReason: unknown | null;
            result: components["schemas"]["IncurOutput_postPlaytestingWait_Definition_0"] | null;
            error: {
                code: string;
                category: string;
                retryable: boolean;
                message: string;
            } | null;
        };
        IncurOutput_postPlaytestingPrepareReview_Definition_0: JsonValue;
        IncurOutput_postPlaytestingPrepareReview: {
            /**
            @enum {string}
            */
            analysisKind: "confirmatory" | "discovery";
            packet:
                | (
                      | {
                            packetId: string;
                            workspaceId: string;
                            batchId: string;
                            episodeId: string;
                            episodeRevision: number;
                            assignmentId: string;
                            buildSha: string;
                            gameBuild: string;
                            scenarioId: string;
                            scenarioFamily: string;
                            policyId: string;
                            policyVersion: string;
                            cohort: string;
                            /**
                @enum {string}
                */
                            outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                            outcomeMetrics: {
                                [key: string]: number | null;
                            };
                            /**
                @enum {string}
                */
                            observationMode: "headless" | "browser" | "native-visual";
                            sourceStepCount: number;
                            rubricHash: string;
                            rubricVersion: string;
                            audience: string;
                            readonly dimensionRubrics: {
                                dimensionId: string;
                                version: number;
                                /**
                    @enum {string}
                    */
                                unit: "decision" | "episode" | "cohort";
                                indicator: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                minExposure: number;
                                minIndependentUnits: number;
                                readonly scoreBands: {
                                    score: number;
                                    equals?: number;
                                    greaterThan?: number;
                                    atMost?: number;
                                    atLeast?: number;
                                    lessThan?: number;
                                }[];
                                counterexample: string;
                                readonly evidenceChecklist: string[];
                                /**
                    @constant
                    */
                                insufficient: "null";
                                humanOutcomeMapping: string | null;
                            }[];
                            readonly metrics: {
                                metricId: string;
                                metricVersion: string | number;
                                phaseId: string | null;
                                numerator: number;
                                denominator: number;
                                opportunityCount: number | null;
                                coverage: number;
                                unit: string;
                                estimate: number | null;
                                missing: number;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                independentUnits: number;
                                provenance: {
                                    workspaceId: string;
                                    buildSha?: string;
                                    evaluatorHash?: string;
                                    rubricHash?: string;
                                    measurementVersion: string;
                                    instrumentVersion?: string;
                                    generatedAt: string;
                                };
                                notes: string;
                            }[];
                            readonly coverageCells: {
                                coverageMetricId: string;
                                metricVersion: number;
                                mechanicKey: string;
                                phaseId: string | null;
                                scenarioFamily: string;
                                cohort: string;
                                policy: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                /**
                    @enum {string}
                    */
                                analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                requiredOpportunities: number;
                                requiredIndependentUnits: number;
                                unsupportedReason: string | null;
                                assignedEpisodes: number;
                                observedEpisodes: number;
                                missingAssignments: number;
                                unresolvedCohortAssignments: number;
                                missingMetricResults: number;
                                observedOpportunities: number;
                                eligibleOpportunities: number;
                                missingOpportunities: number;
                                observedIndependentUnits: number | null;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                /**
                    @enum {string}
                    */
                                status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                            }[];
                            coverageManifestHash: string;
                            chronologicalSummary: string;
                            traceArtifactId: string;
                            readonly selectedWindows: {
                                startStep: number;
                                endStep: number;
                                readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                readonly steps: {
                                    step: number;
                                    phaseId: string | null;
                                    revisionBefore: number;
                                    revisionAfter: number | null;
                                    /**
                        @enum {string}
                        */
                                    observationVisibility: "structured" | "visual-only";
                                    visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                                    readonly legalActionIds: string[];
                                    selectedActionId: string | null;
                                    preActionPrediction: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    authoritativeOutcome: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    readonly events: {
                                        eventId: string;
                                        type: string;
                                        phaseId: string | null;
                                        revision: number;
                                    }[];
                                    readonly frameRefs: {
                                        /**
                            @enum {string}
                            */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                }[];
                            }[];
                            readonly omittedWindows: {
                                startStep: number;
                                endStep: number;
                                /**
                    @enum {string}
                    */
                                reason: "ordinary-sampling" | "packet-budget";
                            }[];
                            readonly omittedArtifacts: {
                                /**
                    @constant
                    */
                                kind: "frame";
                                artifactId: string;
                                step: number;
                                /**
                    @enum {string}
                    */
                                reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                            }[];
                            readonly suppliedArtifacts: {
                                /**
                    @enum {string}
                    */
                                kind: "trace" | "frame";
                                artifactId: string;
                                sha256: string;
                            }[];
                            /**
                @constant
                */
                            visibleEvidenceOnly: true;
                            /**
                @constant
                */
                            criticRole: "playtest-analyst";
                            modelId: string | null;
                            modelRevision: string | null;
                            promptHash: string | null;
                            measurementVersion: string;
                            tokenBudget: number;
                            generatedAt: string;
                            /**
                @constant
                */
                            schema: "autodev-playtest-evidence-packet-v1";
                            readonly metricIntent: {
                                metricId: string;
                                version: number;
                                mechanicKey: string;
                                audience: string;
                                numerator: string;
                                denominator: string;
                                unit: string;
                                polarity: string;
                                targetBand: [number | null, number | null];
                                exposurePredicate: string;
                                readonly eventFields: string[];
                            }[];
                        }
                      | {
                            packetId: string;
                            workspaceId: string;
                            batchId: string;
                            episodeId: string;
                            episodeRevision: number;
                            assignmentId: string;
                            buildSha: string;
                            gameBuild: string;
                            scenarioId: string;
                            scenarioFamily: string;
                            policyId: string;
                            policyVersion: string;
                            cohort: string;
                            /**
                @enum {string}
                */
                            outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                            outcomeMetrics: {
                                [key: string]: number | null;
                            };
                            /**
                @enum {string}
                */
                            observationMode: "headless" | "browser" | "native-visual";
                            sourceStepCount: number;
                            rubricHash: string;
                            rubricVersion: string;
                            audience: string;
                            readonly dimensionRubrics: {
                                dimensionId: string;
                                version: number;
                                /**
                    @enum {string}
                    */
                                unit: "decision" | "episode" | "cohort";
                                indicator: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                minExposure: number;
                                minIndependentUnits: number;
                                readonly scoreBands: {
                                    score: number;
                                    equals?: number;
                                    greaterThan?: number;
                                    atMost?: number;
                                    atLeast?: number;
                                    lessThan?: number;
                                }[];
                                counterexample: string;
                                readonly evidenceChecklist: string[];
                                /**
                    @constant
                    */
                                insufficient: "null";
                                humanOutcomeMapping: string | null;
                            }[];
                            readonly metrics: {
                                metricId: string;
                                metricVersion: string | number;
                                phaseId: string | null;
                                numerator: number;
                                denominator: number;
                                opportunityCount: number | null;
                                coverage: number;
                                unit: string;
                                estimate: number | null;
                                missing: number;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                independentUnits: number;
                                provenance: {
                                    workspaceId: string;
                                    buildSha?: string;
                                    evaluatorHash?: string;
                                    rubricHash?: string;
                                    measurementVersion: string;
                                    instrumentVersion?: string;
                                    generatedAt: string;
                                };
                                notes: string;
                            }[];
                            readonly coverageCells: {
                                coverageMetricId: string;
                                metricVersion: number;
                                mechanicKey: string;
                                phaseId: string | null;
                                scenarioFamily: string;
                                cohort: string;
                                policy: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                /**
                    @enum {string}
                    */
                                analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                requiredOpportunities: number;
                                requiredIndependentUnits: number;
                                unsupportedReason: string | null;
                                assignedEpisodes: number;
                                observedEpisodes: number;
                                missingAssignments: number;
                                unresolvedCohortAssignments: number;
                                missingMetricResults: number;
                                observedOpportunities: number;
                                eligibleOpportunities: number;
                                missingOpportunities: number;
                                observedIndependentUnits: number | null;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                /**
                    @enum {string}
                    */
                                status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                            }[];
                            coverageManifestHash: string;
                            chronologicalSummary: string;
                            traceArtifactId: string;
                            readonly selectedWindows: {
                                startStep: number;
                                endStep: number;
                                readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                readonly steps: {
                                    step: number;
                                    phaseId: string | null;
                                    revisionBefore: number;
                                    revisionAfter: number | null;
                                    /**
                        @enum {string}
                        */
                                    observationVisibility: "structured" | "visual-only";
                                    visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                                    readonly legalActionIds: string[];
                                    selectedActionId: string | null;
                                    preActionPrediction: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    authoritativeOutcome: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    readonly events: {
                                        eventId: string;
                                        type: string;
                                        phaseId: string | null;
                                        revision: number;
                                    }[];
                                    readonly frameRefs: {
                                        /**
                            @enum {string}
                            */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                }[];
                            }[];
                            readonly omittedWindows: {
                                startStep: number;
                                endStep: number;
                                /**
                    @enum {string}
                    */
                                reason: "ordinary-sampling" | "packet-budget";
                            }[];
                            readonly omittedArtifacts: {
                                /**
                    @constant
                    */
                                kind: "frame";
                                artifactId: string;
                                step: number;
                                /**
                    @enum {string}
                    */
                                reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                            }[];
                            readonly suppliedArtifacts: {
                                /**
                    @enum {string}
                    */
                                kind: "trace" | "frame";
                                artifactId: string;
                                sha256: string;
                            }[];
                            /**
                @constant
                */
                            visibleEvidenceOnly: true;
                            /**
                @constant
                */
                            criticRole: "playtest-analyst";
                            modelId: string | null;
                            modelRevision: string | null;
                            promptHash: string | null;
                            measurementVersion: string;
                            tokenBudget: number;
                            generatedAt: string;
                            /**
                @constant
                */
                            schema: "autodev-playtest-evidence-packet-v2";
                            readonly metricIntent: {
                                metricId: string;
                                version: number;
                                mechanicKey: string;
                                audience: string;
                                numerator: string;
                                denominator: string;
                                unit: string;
                                polarity: string;
                                targetBand: [number | null, number | null];
                                exposurePredicate: string;
                                readonly eventFields: string[];
                            }[];
                            crossSessionContext:
                                | {
                                      /**
                    @constant
                    */
                                      status: "included";
                                      inventoryHash: string;
                                      selectionSeed: string;
                                      eligibleSessions: number;
                                      inclusionProbability: number;
                                      /**
                    @constant
                    */
                                      selectionMethod: "seeded-uniform-within-batch-v1";
                                      readonly sessions: {
                                          workspaceId: string;
                                          batchId: string;
                                          buildSha: string;
                                          rubricHash: string;
                                          episodeId: string;
                                          episodeRevision: number;
                                          assignmentId: string;
                                          scenarioId: string;
                                          scenarioFamily: string;
                                          policyId: string;
                                          policyVersion: string;
                                          cohort: string;
                                          /**
                        @enum {string}
                        */
                                          outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                          outcomeMetrics: {
                                              [key: string]: number | null;
                                          };
                                          readonly metrics: {
                                              metricId: string;
                                              metricVersion: string | number;
                                              phaseId: string | null;
                                              estimate: number | null;
                                              opportunityCount: number | null;
                                              coverage: number;
                                              missing: number;
                                              readonly missingReasons: (
                                                  | "no-consent"
                                                  | "withdrawn"
                                                  | "missing-ENJ"
                                                  | "missing-before-action-probe"
                                                  | "missing-feedback"
                                                  | "missing-action-or-revision-events"
                                                  | "stochastic-outcome-without-probability-target"
                                                  | "fork-unsupported"
                                                  | "partial-alternatives"
                                                  | "reward-or-continuation-contract-mismatch"
                                                  | "unsupported-evaluator"
                                                  | "unsupported-modality"
                                                  | "wrong-instrument"
                                                  | "outside-window"
                                                  | "unobserved"
                                                  | "infrastructure-failed"
                                                  | "budget-truncated"
                                                  | "cancelled"
                                                  | "revoked"
                                              )[];
                                              independentUnits: number;
                                              unit: string;
                                          }[];
                                      }[];
                                  }
                                | {
                                      /**
                    @constant
                    */
                                      status: "unavailable";
                                      reason: string;
                                      inventoryHash: string;
                                      /**
                    @constant
                    */
                                      eligibleSessions: 0;
                                  };
                        }
                      | {
                            packetId: string;
                            workspaceId: string;
                            batchId: string;
                            episodeId: string;
                            episodeRevision: number;
                            assignmentId: string;
                            buildSha: string;
                            gameBuild: string;
                            scenarioId: string;
                            scenarioFamily: string;
                            policyId: string;
                            policyVersion: string;
                            cohort: string;
                            /**
                @enum {string}
                */
                            outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                            outcomeMetrics: {
                                [key: string]: number | null;
                            };
                            /**
                @enum {string}
                */
                            observationMode: "headless" | "browser" | "native-visual";
                            sourceStepCount: number;
                            rubricHash: string;
                            rubricVersion: string;
                            audience: string;
                            readonly dimensionRubrics: {
                                dimensionId: string;
                                version: number;
                                /**
                    @enum {string}
                    */
                                unit: "decision" | "episode" | "cohort";
                                indicator: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                minExposure: number;
                                minIndependentUnits: number;
                                readonly scoreBands: {
                                    score: number;
                                    equals?: number;
                                    greaterThan?: number;
                                    atMost?: number;
                                    atLeast?: number;
                                    lessThan?: number;
                                }[];
                                counterexample: string;
                                readonly evidenceChecklist: string[];
                                /**
                    @constant
                    */
                                insufficient: "null";
                                humanOutcomeMapping: string | null;
                            }[];
                            readonly metrics: {
                                metricId: string;
                                metricVersion: string | number;
                                phaseId: string | null;
                                numerator: number;
                                denominator: number;
                                opportunityCount: number | null;
                                coverage: number;
                                unit: string;
                                estimate: number | null;
                                missing: number;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                independentUnits: number;
                                provenance: {
                                    workspaceId: string;
                                    buildSha?: string;
                                    evaluatorHash?: string;
                                    rubricHash?: string;
                                    measurementVersion: string;
                                    instrumentVersion?: string;
                                    generatedAt: string;
                                };
                                notes: string;
                            }[];
                            readonly coverageCells: {
                                coverageMetricId: string;
                                metricVersion: number;
                                mechanicKey: string;
                                phaseId: string | null;
                                scenarioFamily: string;
                                cohort: string;
                                policy: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                /**
                    @enum {string}
                    */
                                analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                requiredOpportunities: number;
                                requiredIndependentUnits: number;
                                unsupportedReason: string | null;
                                assignedEpisodes: number;
                                observedEpisodes: number;
                                missingAssignments: number;
                                unresolvedCohortAssignments: number;
                                missingMetricResults: number;
                                observedOpportunities: number;
                                eligibleOpportunities: number;
                                missingOpportunities: number;
                                observedIndependentUnits: number | null;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                /**
                    @enum {string}
                    */
                                status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                            }[];
                            coverageManifestHash: string;
                            chronologicalSummary: string;
                            traceArtifactId: string;
                            readonly selectedWindows: {
                                startStep: number;
                                endStep: number;
                                readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                readonly steps: {
                                    step: number;
                                    phaseId: string | null;
                                    revisionBefore: number;
                                    revisionAfter: number | null;
                                    /**
                        @enum {string}
                        */
                                    observationVisibility: "structured" | "visual-only";
                                    visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                                    readonly legalActionIds: string[];
                                    selectedActionId: string | null;
                                    preActionPrediction: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    authoritativeOutcome: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    readonly events: {
                                        eventId: string;
                                        type: string;
                                        phaseId: string | null;
                                        revision: number;
                                    }[];
                                    readonly frameRefs: {
                                        /**
                            @enum {string}
                            */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                }[];
                            }[];
                            readonly omittedWindows: {
                                startStep: number;
                                endStep: number;
                                /**
                    @enum {string}
                    */
                                reason: "ordinary-sampling" | "packet-budget";
                            }[];
                            readonly omittedArtifacts: {
                                /**
                    @constant
                    */
                                kind: "frame";
                                artifactId: string;
                                step: number;
                                /**
                    @enum {string}
                    */
                                reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                            }[];
                            readonly suppliedArtifacts: {
                                /**
                    @enum {string}
                    */
                                kind: "trace" | "frame";
                                artifactId: string;
                                sha256: string;
                            }[];
                            /**
                @constant
                */
                            visibleEvidenceOnly: true;
                            /**
                @constant
                */
                            criticRole: "playtest-analyst";
                            modelId: string | null;
                            modelRevision: string | null;
                            promptHash: string | null;
                            measurementVersion: string;
                            tokenBudget: number;
                            generatedAt: string;
                            /**
                @constant
                */
                            schema: "autodev-playtest-evidence-packet-v3";
                            readonly metricIntent: {
                                metricId: string;
                                version: number;
                                mechanicKey: string;
                                audience: string;
                                numerator: string;
                                denominator: string;
                                unit: string;
                                polarity: string;
                                targetBand: [number | null, number | null];
                                exposurePredicate: string;
                                readonly eventFields: string[];
                                /**
                    @enum {string}
                    */
                                analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                /**
                    @enum {string}
                    */
                                aggregationWindow: "whole-episode" | "phase" | "session" | "response";
                                /**
                    @enum {string}
                    */
                                aggregation: "ratio-of-sums-within-scenario" | "native-item-mean-and-category-distribution" | "descriptive";
                            }[];
                            crossSessionContext:
                                | {
                                      /**
                    @constant
                    */
                                      status: "included";
                                      inventoryHash: string;
                                      selectionSeed: string;
                                      eligibleSessions: number;
                                      inclusionProbability: number;
                                      /**
                    @constant
                    */
                                      selectionMethod: "seeded-uniform-within-batch-v1";
                                      readonly sessions: {
                                          workspaceId: string;
                                          batchId: string;
                                          buildSha: string;
                                          rubricHash: string;
                                          episodeId: string;
                                          episodeRevision: number;
                                          assignmentId: string;
                                          scenarioId: string;
                                          scenarioFamily: string;
                                          policyId: string;
                                          policyVersion: string;
                                          cohort: string;
                                          /**
                        @enum {string}
                        */
                                          outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                          outcomeMetrics: {
                                              [key: string]: number | null;
                                          };
                                          readonly metrics: {
                                              metricId: string;
                                              metricVersion: string | number;
                                              phaseId: string | null;
                                              estimate: number | null;
                                              opportunityCount: number | null;
                                              coverage: number;
                                              missing: number;
                                              readonly missingReasons: (
                                                  | "no-consent"
                                                  | "withdrawn"
                                                  | "missing-ENJ"
                                                  | "missing-before-action-probe"
                                                  | "missing-feedback"
                                                  | "missing-action-or-revision-events"
                                                  | "stochastic-outcome-without-probability-target"
                                                  | "fork-unsupported"
                                                  | "partial-alternatives"
                                                  | "reward-or-continuation-contract-mismatch"
                                                  | "unsupported-evaluator"
                                                  | "unsupported-modality"
                                                  | "wrong-instrument"
                                                  | "outside-window"
                                                  | "unobserved"
                                                  | "infrastructure-failed"
                                                  | "budget-truncated"
                                                  | "cancelled"
                                                  | "revoked"
                                              )[];
                                              independentUnits: number;
                                              unit: string;
                                          }[];
                                      }[];
                                  }
                                | {
                                      /**
                    @constant
                    */
                                      status: "unavailable";
                                      reason: string;
                                      inventoryHash: string;
                                      /**
                    @constant
                    */
                                      eligibleSessions: 0;
                                  };
                        }
                      | {
                            packetId: string;
                            workspaceId: string;
                            batchId: string;
                            episodeId: string;
                            episodeRevision: number;
                            assignmentId: string;
                            buildSha: string;
                            gameBuild: string;
                            scenarioId: string;
                            scenarioFamily: string;
                            policyId: string;
                            policyVersion: string;
                            cohort: string;
                            /**
                @enum {string}
                */
                            outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                            outcomeMetrics: {
                                [key: string]: number | null;
                            };
                            /**
                @enum {string}
                */
                            observationMode: "headless" | "browser" | "native-visual";
                            sourceStepCount: number;
                            rubricHash: string;
                            rubricVersion: string;
                            audience: string;
                            readonly dimensionRubrics: {
                                dimensionId: string;
                                version: number;
                                /**
                    @enum {string}
                    */
                                unit: "decision" | "episode" | "cohort";
                                indicator: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                minExposure: number;
                                minIndependentUnits: number;
                                readonly scoreBands: {
                                    score: number;
                                    equals?: number;
                                    greaterThan?: number;
                                    atMost?: number;
                                    atLeast?: number;
                                    lessThan?: number;
                                }[];
                                counterexample: string;
                                readonly evidenceChecklist: string[];
                                /**
                    @constant
                    */
                                insufficient: "null";
                                humanOutcomeMapping: string | null;
                            }[];
                            readonly metrics: {
                                metricId: string;
                                metricVersion: string | number;
                                phaseId: string | null;
                                numerator: number;
                                denominator: number;
                                opportunityCount: number | null;
                                coverage: number;
                                unit: string;
                                estimate: number | null;
                                missing: number;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                independentUnits: number;
                                provenance: {
                                    workspaceId: string;
                                    buildSha?: string;
                                    evaluatorHash?: string;
                                    rubricHash?: string;
                                    measurementVersion: string;
                                    instrumentVersion?: string;
                                    generatedAt: string;
                                };
                                notes: string;
                            }[];
                            readonly coverageCells: {
                                coverageMetricId: string;
                                metricVersion: number;
                                mechanicKey: string;
                                phaseId: string | null;
                                scenarioFamily: string;
                                cohort: string;
                                policy: string;
                                /**
                    @enum {string}
                    */
                                modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                /**
                    @enum {string}
                    */
                                analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                requiredOpportunities: number;
                                requiredIndependentUnits: number;
                                unsupportedReason: string | null;
                                assignedEpisodes: number;
                                observedEpisodes: number;
                                missingAssignments: number;
                                unresolvedCohortAssignments: number;
                                missingMetricResults: number;
                                observedOpportunities: number;
                                eligibleOpportunities: number;
                                missingOpportunities: number;
                                observedIndependentUnits: number | null;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                /**
                    @enum {string}
                    */
                                status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                            }[];
                            coverageManifestHash: string;
                            chronologicalSummary: string;
                            traceArtifactId: string;
                            readonly selectedWindows: {
                                startStep: number;
                                endStep: number;
                                readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                readonly steps: {
                                    step: number;
                                    phaseId: string | null;
                                    revisionBefore: number;
                                    revisionAfter: number | null;
                                    /**
                        @enum {string}
                        */
                                    observationVisibility: "structured" | "visual-only";
                                    visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                                    readonly legalActionIds: string[];
                                    selectedActionId: string | null;
                                    preActionPrediction: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    authoritativeOutcome: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"] | null;
                                    readonly events: {
                                        eventId: string;
                                        type: string;
                                        phaseId: string | null;
                                        revision: number;
                                    }[];
                                    readonly frameRefs: {
                                        /**
                            @enum {string}
                            */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                }[];
                            }[];
                            readonly omittedWindows: {
                                startStep: number;
                                endStep: number;
                                /**
                    @enum {string}
                    */
                                reason: "ordinary-sampling" | "packet-budget";
                            }[];
                            readonly omittedArtifacts: {
                                /**
                    @constant
                    */
                                kind: "frame";
                                artifactId: string;
                                step: number;
                                /**
                    @enum {string}
                    */
                                reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                            }[];
                            readonly suppliedArtifacts: {
                                /**
                    @enum {string}
                    */
                                kind: "trace" | "frame";
                                artifactId: string;
                                sha256: string;
                            }[];
                            /**
                @constant
                */
                            visibleEvidenceOnly: true;
                            /**
                @constant
                */
                            criticRole: "playtest-analyst";
                            modelId: string | null;
                            modelRevision: string | null;
                            promptHash: string | null;
                            measurementVersion: string;
                            tokenBudget: number;
                            generatedAt: string;
                            /**
                @constant
                */
                            schema: "autodev-playtest-evidence-packet-v4";
                            readonly metricIntent: {
                                metricId: string;
                                version: number;
                                mechanicKey: string;
                                audience: string;
                                numerator: string;
                                denominator: string;
                                unit: string;
                                polarity: string;
                                targetBand: [number | null, number | null];
                                exposurePredicate: string;
                                readonly eventFields: string[];
                                /**
                    @enum {string}
                    */
                                analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                /**
                    @enum {string}
                    */
                                aggregationWindow: "whole-episode" | "phase" | "session" | "response";
                                /**
                    @enum {string}
                    */
                                aggregation: "ratio-of-sums-within-scenario" | "native-item-mean-and-category-distribution" | "descriptive";
                            }[];
                            crossSessionContext:
                                | {
                                      /**
                    @constant
                    */
                                      status: "included";
                                      inventoryHash: string;
                                      selectionSeed: string;
                                      eligibleSessions: number;
                                      inclusionProbability: number;
                                      /**
                    @constant
                    */
                                      selectionMethod: "seeded-uniform-within-batch-v1";
                                      readonly sessions: {
                                          workspaceId: string;
                                          batchId: string;
                                          buildSha: string;
                                          rubricHash: string;
                                          episodeId: string;
                                          episodeRevision: number;
                                          assignmentId: string;
                                          scenarioId: string;
                                          scenarioFamily: string;
                                          policyId: string;
                                          policyVersion: string;
                                          cohort: string;
                                          /**
                        @enum {string}
                        */
                                          outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                          outcomeMetrics: {
                                              [key: string]: number | null;
                                          };
                                          readonly metrics: {
                                              metricId: string;
                                              metricVersion: string | number;
                                              phaseId: string | null;
                                              estimate: number | null;
                                              opportunityCount: number | null;
                                              coverage: number;
                                              missing: number;
                                              readonly missingReasons: (
                                                  | "no-consent"
                                                  | "withdrawn"
                                                  | "missing-ENJ"
                                                  | "missing-before-action-probe"
                                                  | "missing-feedback"
                                                  | "missing-action-or-revision-events"
                                                  | "stochastic-outcome-without-probability-target"
                                                  | "fork-unsupported"
                                                  | "partial-alternatives"
                                                  | "reward-or-continuation-contract-mismatch"
                                                  | "unsupported-evaluator"
                                                  | "unsupported-modality"
                                                  | "wrong-instrument"
                                                  | "outside-window"
                                                  | "unobserved"
                                                  | "infrastructure-failed"
                                                  | "budget-truncated"
                                                  | "cancelled"
                                                  | "revoked"
                                              )[];
                                              independentUnits: number;
                                              unit: string;
                                          }[];
                                      }[];
                                  }
                                | {
                                      /**
                    @constant
                    */
                                      status: "unavailable";
                                      reason: string;
                                      inventoryHash: string;
                                      /**
                    @constant
                    */
                                      eligibleSessions: 0;
                                  };
                            executionProvenance: {
                                /**
                    @enum {string}
                    */
                                mode: "autonomous-visual" | "adapter-accelerated" | "scripted-regression" | "legacy-unknown";
                                source: {
                                    /**
                        @enum {string}
                        */
                                    kind: "repo-checkout" | "deployed-build" | "URL-only" | "native-install" | "unknown";
                                    repository: string | null;
                                    revision: string | null;
                                    /**
                        @enum {string}
                        */
                                    revisionConfidence: "verified" | "unknown" | "not-applicable";
                                    /**
                        @enum {string}
                        */
                                    checkoutState: "clean" | "dirty" | "untracked" | "mixed" | "unknown" | "not-applicable";
                                    artifactFingerprint: string | null;
                                    targetId: string | null;
                                    targetOrigin: string | null;
                                };
                                /**
                    @enum {string}
                    */
                                observationSource: "engine-adapter" | "browser-ui" | "recorded-trace" | "unknown";
                                /**
                    @enum {string}
                    */
                                actionSource: "engine-policy" | "browser-input" | "scripted-control" | "unknown";
                                derivedFrom: {
                                    episodeId: string;
                                    stepId: number;
                                    stateDigest: string | null;
                                } | null;
                            };
                        }
                  )
                | {
                      /**
                @constant
                */
                      schema: "autodev-playtest-discovery-evidence-packet-v3";
                      packetId: string;
                      packetHash: string;
                      /**
                @constant
                */
                      analysisKind: "discovery";
                      workspaceId: string;
                      batchId: string;
                      episodeId: string;
                      episodeRevision: number;
                      assignmentId: string;
                      areasOfFocus: string | null;
                      target: {
                          targetId: string;
                          targetApprovalId: string;
                          targetRevision: number;
                          targetOrigin: string;
                      };
                      policy: {
                          /**
                    @enum {string}
                    */
                          policyId: "smart-direct" | "onejev-local";
                          policyVersion: string;
                          cohortId: string | null;
                      };
                      model: {
                          modelId: string | null;
                          modelRevision: string | null;
                          promptHash: string | null;
                      };
                      /**
                @constant
                */
                      observationMode: "browser";
                      executionProvenance: {
                          /**
                    @enum {string}
                    */
                          mode: "autonomous-visual" | "adapter-accelerated" | "scripted-regression" | "legacy-unknown";
                          source: {
                              /**
                        @enum {string}
                        */
                              kind: "repo-checkout" | "deployed-build" | "URL-only" | "native-install" | "unknown";
                              repository: string | null;
                              revision: string | null;
                              /**
                        @enum {string}
                        */
                              revisionConfidence: "verified" | "unknown" | "not-applicable";
                              /**
                        @enum {string}
                        */
                              checkoutState: "clean" | "dirty" | "untracked" | "mixed" | "unknown" | "not-applicable";
                              artifactFingerprint: string | null;
                              targetId: string | null;
                              targetOrigin: string | null;
                          };
                          /**
                    @enum {string}
                    */
                          observationSource: "engine-adapter" | "browser-ui" | "recorded-trace" | "unknown";
                          /**
                    @enum {string}
                    */
                          actionSource: "engine-policy" | "browser-input" | "scripted-control" | "unknown";
                          derivedFrom: {
                              episodeId: string;
                              stepId: number;
                              stateDigest: string | null;
                          } | null;
                      };
                      /**
                @enum {string}
                */
                      outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                      /**
                @enum {string}
                */
                      episodeStatus: "assigned" | "started" | "completed" | "crashed" | "infrastructure-failed" | "cancelled" | "budget-truncated";
                      termination: {
                          /**
                    @enum {string}
                    */
                          reason:
                              | "game-terminal"
                              | "step-limit"
                              | "usage-budget"
                              | "loop-guard"
                              | "cancelled"
                              | "approval-revoked"
                              | "action-refused"
                              | "no-progress"
                              | "runtime-failure"
                              | "unknown";
                          step: number | null;
                      };
                      /**
                @enum {string}
                */
                      completeness: "complete" | "partial" | "unknown";
                      readonly missingReasons: (
                          | "no-consent"
                          | "withdrawn"
                          | "missing-ENJ"
                          | "missing-before-action-probe"
                          | "missing-feedback"
                          | "missing-action-or-revision-events"
                          | "stochastic-outcome-without-probability-target"
                          | "fork-unsupported"
                          | "partial-alternatives"
                          | "reward-or-continuation-contract-mismatch"
                          | "unsupported-evaluator"
                          | "unsupported-modality"
                          | "wrong-instrument"
                          | "outside-window"
                          | "unobserved"
                          | "infrastructure-failed"
                          | "budget-truncated"
                          | "cancelled"
                          | "revoked"
                      )[];
                      sourceStepCount: number;
                      sessionContext: {
                          /**
                    @constant
                    */
                          status: "visual-discovery-session-level";
                          /**
                    @constant
                    */
                          reason: "visual-discovery-session-level";
                          batchId: string;
                          reviewSelection: {
                              /**
                        @constant
                        */
                              status: "unavailable";
                              /**
                        @constant
                        */
                              reason: "visual-discovery-session-level";
                          };
                      };
                      chronologicalSummary: string;
                      traceArtifactId: string;
                      readonly stepEvidence: {
                          step: number;
                          phaseId: string | null;
                          /**
                    @enum {string}
                    */
                          observationVisibility: "structured" | "visual-only";
                          visibleObservation: {
                              capturedAt: string;
                              viewport: {
                                  width: number;
                                  height: number;
                                  deviceScaleFactor: number;
                              } | null;
                              /**
                        @enum {string}
                        */
                              privacyState: "clear" | "redacted";
                              phase: string | null;
                              progress: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                              readonly warnings: string[];
                              readonly controls: {
                                  controlId: string;
                                  role: string;
                                  name: string;
                                  enabled: boolean;
                              }[];
                              observedControlCount: number;
                              omittedControlCount: number;
                              truncatedNameCount: number;
                          };
                          selectedActionId: string | null;
                          readonly legalActionIds: string[];
                          preActionPrediction: {
                              intention: string;
                              predictedVisibleEffect: string;
                          } | null;
                          authoritativeOutcome: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                          actionReceipt: {
                              receiptId: string;
                              step: number;
                              observationId: string;
                              /**
                        @enum {string}
                        */
                              status: "dispatched" | "refused";
                              refusalReason: string | null;
                              selectedActionId: string | null;
                              /**
                        @enum {string}
                        */
                              inputKind: "semantic-control" | "screenshot-coordinate" | "safe-key" | "no-input";
                              controlId: string | null;
                              safeKey: string | null;
                              coordinates: {
                                  x: number;
                                  y: number;
                              } | null;
                              intention: string;
                              predictedVisibleEffect: string;
                              visibleConsequence: components["schemas"]["IncurOutput_postPlaytestingPrepareReview_Definition_0"];
                              receivedAt: string;
                          } | null;
                          readonly observationNotes: {
                              noteId: string;
                              step: number;
                              label: string;
                              detail: string;
                          }[];
                          readonly frameIds: string[];
                      }[];
                      readonly frames: {
                          frameId: string;
                          step: number;
                          frameIndex: number;
                          sha256: string;
                          capturedAt: string;
                          captureWidthPx: number;
                          captureHeightPx: number;
                          visibleStateRef: string | null;
                          /**
                    @enum {string}
                    */
                          reason: "captured" | "redacted" | "expired";
                          readonly redactedSurfaces: string[];
                      }[];
                      readonly omittedFrames: {
                          frameId: string;
                          step: number;
                          /**
                    @enum {string}
                    */
                          reason:
                              | "missing"
                              | "expired"
                              | "invalid-reference"
                              | "unsupported-media"
                              | "redacted"
                              | "capture-budget-exhausted"
                              | "step-not-selected";
                      }[];
                      readonly selectedWindows: {
                          startStep: number;
                          endStep: number;
                          readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                          readonly steps: {
                              step: number;
                              phaseId: string | null;
                              readonly events: {
                                  eventId: string;
                                  type: string;
                                  phaseId: string | null;
                                  revision: number;
                              }[];
                              readonly frameRefs: {
                                  /**
                            @enum {string}
                            */
                                  kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                  id: string;
                                  step?: number;
                                  revision?: number;
                                  frameIndex?: number;
                                  phaseId?: string;
                              }[];
                          }[];
                      }[];
                      readonly omittedWindows: {
                          startStep: number;
                          endStep: number;
                          /**
                    @enum {string}
                    */
                          reason: "ordinary-sampling" | "packet-budget";
                      }[];
                      readonly omittedArtifacts: {
                          /**
                    @constant
                    */
                          kind: "frame";
                          artifactId: string;
                          step: number;
                          /**
                    @enum {string}
                    */
                          reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                      }[];
                      readonly suppliedArtifacts: {
                          /**
                    @enum {string}
                    */
                          kind: "trace" | "frame";
                          artifactId: string;
                          sha256: string;
                      }[];
                      playerSelfReport:
                          | {
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-player-debrief-v1";
                                /**
                    @constant
                    */
                                status: "absent";
                                /**
                    @constant
                    */
                                reason: "legacy-no-report";
                            }
                          | {
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-player-debrief-v1";
                                /**
                    @constant
                    */
                                status: "pending";
                                /**
                    @constant
                    */
                                reason: "episode-in-progress";
                            }
                          | {
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-player-debrief-v1";
                                /**
                    @constant
                    */
                                status: "not-applicable";
                                /**
                    @constant
                    */
                                reason: "non-reflective-policy";
                            }
                          | {
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-player-debrief-v1";
                                /**
                    @constant
                    */
                                status: "unavailable";
                                /**
                    @enum {string}
                    */
                                reason: "player-report-not-authored" | "model-response-invalid" | "interrupted-before-checkpoint";
                            }
                          | {
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-player-debrief-v1";
                                /**
                    @constant
                    */
                                status: "partial";
                                /**
                    @enum {string}
                    */
                                reason: "checkpoint-only" | "episode-interrupted" | "budget-truncated" | "action-refused";
                                source: {
                                    /**
                        @enum {string}
                        */
                                    authorRole: "player" | "supervising-director";
                                    /**
                        @constant
                        */
                                    policyId: "smart-direct";
                                    policyVersion: string;
                                    modelId: string;
                                    modelVersion: string | null;
                                };
                                checkpoint: {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-checkpoint-v1";
                                    intention: string;
                                    predictedVisibleEffect: string;
                                    evidence: {
                                        /**
                            @constant
                            */
                                        kind: "frame";
                                        id: string;
                                        step: number;
                                        frameIndex: number;
                                    };
                                };
                            }
                          | {
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-player-debrief-v1";
                                /**
                    @constant
                    */
                                status: "complete";
                                source: {
                                    /**
                        @enum {string}
                        */
                                    authorRole: "player" | "supervising-director";
                                    /**
                        @constant
                        */
                                    policyId: "smart-direct";
                                    policyVersion: string;
                                    modelId: string;
                                    modelVersion: string | null;
                                };
                                focusInterpretation: {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-focus-interpretation-v1";
                                    requestedFocus: string | null;
                                    objective: string | null;
                                    readonly inScope: string[];
                                    readonly forbiddenScope: string[];
                                    readonly stopCriteria: string[];
                                    /**
                        @enum {string}
                        */
                                    outcome: "achieved" | "partial" | "blocked" | "unattempted" | "unknown";
                                    /**
                        @constant
                        */
                                    assessmentSource: "smart-direct-self-report";
                                    readonly evidence: {
                                        /**
                            @constant
                            */
                                        kind: "frame";
                                        id: string;
                                        step: number;
                                        frameIndex: number;
                                    }[];
                                };
                                summary: string;
                            };
                      /**
                @constant
                */
                      visibleEvidenceOnly: true;
                      measurementVersion: string;
                      tokenBudget: number;
                      generatedAt: string;
                  };
            packetArtifact: {
                artifactId: string;
                sha256: string;
                bytes: number;
                mediaType: string;
                revision?: number;
            };
        };
        IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0: JsonValue;
        IncurOutput_postPlaytestingPrepareCrossSessionReview: {
            /**
            @constant
            */
            schema: "autodev-playtest-cross-session-v1";
            requested: number;
            readonly packets: {
                episodeId: string;
                batchId: string;
                packet:
                    | (
                          | {
                                packetId: string;
                                workspaceId: string;
                                batchId: string;
                                episodeId: string;
                                episodeRevision: number;
                                assignmentId: string;
                                buildSha: string;
                                gameBuild: string;
                                scenarioId: string;
                                scenarioFamily: string;
                                policyId: string;
                                policyVersion: string;
                                cohort: string;
                                /**
                    @enum {string}
                    */
                                outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                outcomeMetrics: {
                                    [key: string]: number | null;
                                };
                                /**
                    @enum {string}
                    */
                                observationMode: "headless" | "browser" | "native-visual";
                                sourceStepCount: number;
                                rubricHash: string;
                                rubricVersion: string;
                                audience: string;
                                readonly dimensionRubrics: {
                                    dimensionId: string;
                                    version: number;
                                    /**
                        @enum {string}
                        */
                                    unit: "decision" | "episode" | "cohort";
                                    indicator: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    minExposure: number;
                                    minIndependentUnits: number;
                                    readonly scoreBands: {
                                        score: number;
                                        equals?: number;
                                        greaterThan?: number;
                                        atMost?: number;
                                        atLeast?: number;
                                        lessThan?: number;
                                    }[];
                                    counterexample: string;
                                    readonly evidenceChecklist: string[];
                                    /**
                        @constant
                        */
                                    insufficient: "null";
                                    humanOutcomeMapping: string | null;
                                }[];
                                readonly metrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    coverage: number;
                                    unit: string;
                                    estimate: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    independentUnits: number;
                                    provenance: {
                                        workspaceId: string;
                                        buildSha?: string;
                                        evaluatorHash?: string;
                                        rubricHash?: string;
                                        measurementVersion: string;
                                        instrumentVersion?: string;
                                        generatedAt: string;
                                    };
                                    notes: string;
                                }[];
                                readonly coverageCells: {
                                    coverageMetricId: string;
                                    metricVersion: number;
                                    mechanicKey: string;
                                    phaseId: string | null;
                                    scenarioFamily: string;
                                    cohort: string;
                                    policy: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    /**
                        @enum {string}
                        */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    requiredOpportunities: number;
                                    requiredIndependentUnits: number;
                                    unsupportedReason: string | null;
                                    assignedEpisodes: number;
                                    observedEpisodes: number;
                                    missingAssignments: number;
                                    unresolvedCohortAssignments: number;
                                    missingMetricResults: number;
                                    observedOpportunities: number;
                                    eligibleOpportunities: number;
                                    missingOpportunities: number;
                                    observedIndependentUnits: number | null;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    /**
                        @enum {string}
                        */
                                    status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                                }[];
                                coverageManifestHash: string;
                                chronologicalSummary: string;
                                traceArtifactId: string;
                                readonly selectedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                    readonly steps: {
                                        step: number;
                                        phaseId: string | null;
                                        revisionBefore: number;
                                        revisionAfter: number | null;
                                        /**
                            @enum {string}
                            */
                                        observationVisibility: "structured" | "visual-only";
                                        visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                                        readonly legalActionIds: string[];
                                        selectedActionId: string | null;
                                        preActionPrediction:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        authoritativeOutcome:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        readonly events: {
                                            eventId: string;
                                            type: string;
                                            phaseId: string | null;
                                            revision: number;
                                        }[];
                                        readonly frameRefs: {
                                            /**
                                @enum {string}
                                */
                                            kind:
                                                | "episode"
                                                | "event"
                                                | "frame"
                                                | "replay-segment"
                                                | "review"
                                                | "finding"
                                                | "comparison"
                                                | "policy-validity";
                                            id: string;
                                            step?: number;
                                            revision?: number;
                                            frameIndex?: number;
                                            phaseId?: string;
                                        }[];
                                    }[];
                                }[];
                                readonly omittedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "ordinary-sampling" | "packet-budget";
                                }[];
                                readonly omittedArtifacts: {
                                    /**
                        @constant
                        */
                                    kind: "frame";
                                    artifactId: string;
                                    step: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                                }[];
                                readonly suppliedArtifacts: {
                                    /**
                        @enum {string}
                        */
                                    kind: "trace" | "frame";
                                    artifactId: string;
                                    sha256: string;
                                }[];
                                /**
                    @constant
                    */
                                visibleEvidenceOnly: true;
                                /**
                    @constant
                    */
                                criticRole: "playtest-analyst";
                                modelId: string | null;
                                modelRevision: string | null;
                                promptHash: string | null;
                                measurementVersion: string;
                                tokenBudget: number;
                                generatedAt: string;
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-evidence-packet-v1";
                                readonly metricIntent: {
                                    metricId: string;
                                    version: number;
                                    mechanicKey: string;
                                    audience: string;
                                    numerator: string;
                                    denominator: string;
                                    unit: string;
                                    polarity: string;
                                    targetBand: [number | null, number | null];
                                    exposurePredicate: string;
                                    readonly eventFields: string[];
                                }[];
                            }
                          | {
                                packetId: string;
                                workspaceId: string;
                                batchId: string;
                                episodeId: string;
                                episodeRevision: number;
                                assignmentId: string;
                                buildSha: string;
                                gameBuild: string;
                                scenarioId: string;
                                scenarioFamily: string;
                                policyId: string;
                                policyVersion: string;
                                cohort: string;
                                /**
                    @enum {string}
                    */
                                outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                outcomeMetrics: {
                                    [key: string]: number | null;
                                };
                                /**
                    @enum {string}
                    */
                                observationMode: "headless" | "browser" | "native-visual";
                                sourceStepCount: number;
                                rubricHash: string;
                                rubricVersion: string;
                                audience: string;
                                readonly dimensionRubrics: {
                                    dimensionId: string;
                                    version: number;
                                    /**
                        @enum {string}
                        */
                                    unit: "decision" | "episode" | "cohort";
                                    indicator: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    minExposure: number;
                                    minIndependentUnits: number;
                                    readonly scoreBands: {
                                        score: number;
                                        equals?: number;
                                        greaterThan?: number;
                                        atMost?: number;
                                        atLeast?: number;
                                        lessThan?: number;
                                    }[];
                                    counterexample: string;
                                    readonly evidenceChecklist: string[];
                                    /**
                        @constant
                        */
                                    insufficient: "null";
                                    humanOutcomeMapping: string | null;
                                }[];
                                readonly metrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    coverage: number;
                                    unit: string;
                                    estimate: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    independentUnits: number;
                                    provenance: {
                                        workspaceId: string;
                                        buildSha?: string;
                                        evaluatorHash?: string;
                                        rubricHash?: string;
                                        measurementVersion: string;
                                        instrumentVersion?: string;
                                        generatedAt: string;
                                    };
                                    notes: string;
                                }[];
                                readonly coverageCells: {
                                    coverageMetricId: string;
                                    metricVersion: number;
                                    mechanicKey: string;
                                    phaseId: string | null;
                                    scenarioFamily: string;
                                    cohort: string;
                                    policy: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    /**
                        @enum {string}
                        */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    requiredOpportunities: number;
                                    requiredIndependentUnits: number;
                                    unsupportedReason: string | null;
                                    assignedEpisodes: number;
                                    observedEpisodes: number;
                                    missingAssignments: number;
                                    unresolvedCohortAssignments: number;
                                    missingMetricResults: number;
                                    observedOpportunities: number;
                                    eligibleOpportunities: number;
                                    missingOpportunities: number;
                                    observedIndependentUnits: number | null;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    /**
                        @enum {string}
                        */
                                    status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                                }[];
                                coverageManifestHash: string;
                                chronologicalSummary: string;
                                traceArtifactId: string;
                                readonly selectedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                    readonly steps: {
                                        step: number;
                                        phaseId: string | null;
                                        revisionBefore: number;
                                        revisionAfter: number | null;
                                        /**
                            @enum {string}
                            */
                                        observationVisibility: "structured" | "visual-only";
                                        visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                                        readonly legalActionIds: string[];
                                        selectedActionId: string | null;
                                        preActionPrediction:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        authoritativeOutcome:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        readonly events: {
                                            eventId: string;
                                            type: string;
                                            phaseId: string | null;
                                            revision: number;
                                        }[];
                                        readonly frameRefs: {
                                            /**
                                @enum {string}
                                */
                                            kind:
                                                | "episode"
                                                | "event"
                                                | "frame"
                                                | "replay-segment"
                                                | "review"
                                                | "finding"
                                                | "comparison"
                                                | "policy-validity";
                                            id: string;
                                            step?: number;
                                            revision?: number;
                                            frameIndex?: number;
                                            phaseId?: string;
                                        }[];
                                    }[];
                                }[];
                                readonly omittedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "ordinary-sampling" | "packet-budget";
                                }[];
                                readonly omittedArtifacts: {
                                    /**
                        @constant
                        */
                                    kind: "frame";
                                    artifactId: string;
                                    step: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                                }[];
                                readonly suppliedArtifacts: {
                                    /**
                        @enum {string}
                        */
                                    kind: "trace" | "frame";
                                    artifactId: string;
                                    sha256: string;
                                }[];
                                /**
                    @constant
                    */
                                visibleEvidenceOnly: true;
                                /**
                    @constant
                    */
                                criticRole: "playtest-analyst";
                                modelId: string | null;
                                modelRevision: string | null;
                                promptHash: string | null;
                                measurementVersion: string;
                                tokenBudget: number;
                                generatedAt: string;
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-evidence-packet-v2";
                                readonly metricIntent: {
                                    metricId: string;
                                    version: number;
                                    mechanicKey: string;
                                    audience: string;
                                    numerator: string;
                                    denominator: string;
                                    unit: string;
                                    polarity: string;
                                    targetBand: [number | null, number | null];
                                    exposurePredicate: string;
                                    readonly eventFields: string[];
                                }[];
                                crossSessionContext:
                                    | {
                                          /**
                        @constant
                        */
                                          status: "included";
                                          inventoryHash: string;
                                          selectionSeed: string;
                                          eligibleSessions: number;
                                          inclusionProbability: number;
                                          /**
                        @constant
                        */
                                          selectionMethod: "seeded-uniform-within-batch-v1";
                                          readonly sessions: {
                                              workspaceId: string;
                                              batchId: string;
                                              buildSha: string;
                                              rubricHash: string;
                                              episodeId: string;
                                              episodeRevision: number;
                                              assignmentId: string;
                                              scenarioId: string;
                                              scenarioFamily: string;
                                              policyId: string;
                                              policyVersion: string;
                                              cohort: string;
                                              /**
                            @enum {string}
                            */
                                              outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                              outcomeMetrics: {
                                                  [key: string]: number | null;
                                              };
                                              readonly metrics: {
                                                  metricId: string;
                                                  metricVersion: string | number;
                                                  phaseId: string | null;
                                                  estimate: number | null;
                                                  opportunityCount: number | null;
                                                  coverage: number;
                                                  missing: number;
                                                  readonly missingReasons: (
                                                      | "no-consent"
                                                      | "withdrawn"
                                                      | "missing-ENJ"
                                                      | "missing-before-action-probe"
                                                      | "missing-feedback"
                                                      | "missing-action-or-revision-events"
                                                      | "stochastic-outcome-without-probability-target"
                                                      | "fork-unsupported"
                                                      | "partial-alternatives"
                                                      | "reward-or-continuation-contract-mismatch"
                                                      | "unsupported-evaluator"
                                                      | "unsupported-modality"
                                                      | "wrong-instrument"
                                                      | "outside-window"
                                                      | "unobserved"
                                                      | "infrastructure-failed"
                                                      | "budget-truncated"
                                                      | "cancelled"
                                                      | "revoked"
                                                  )[];
                                                  independentUnits: number;
                                                  unit: string;
                                              }[];
                                          }[];
                                      }
                                    | {
                                          /**
                        @constant
                        */
                                          status: "unavailable";
                                          reason: string;
                                          inventoryHash: string;
                                          /**
                        @constant
                        */
                                          eligibleSessions: 0;
                                      };
                            }
                          | {
                                packetId: string;
                                workspaceId: string;
                                batchId: string;
                                episodeId: string;
                                episodeRevision: number;
                                assignmentId: string;
                                buildSha: string;
                                gameBuild: string;
                                scenarioId: string;
                                scenarioFamily: string;
                                policyId: string;
                                policyVersion: string;
                                cohort: string;
                                /**
                    @enum {string}
                    */
                                outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                outcomeMetrics: {
                                    [key: string]: number | null;
                                };
                                /**
                    @enum {string}
                    */
                                observationMode: "headless" | "browser" | "native-visual";
                                sourceStepCount: number;
                                rubricHash: string;
                                rubricVersion: string;
                                audience: string;
                                readonly dimensionRubrics: {
                                    dimensionId: string;
                                    version: number;
                                    /**
                        @enum {string}
                        */
                                    unit: "decision" | "episode" | "cohort";
                                    indicator: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    minExposure: number;
                                    minIndependentUnits: number;
                                    readonly scoreBands: {
                                        score: number;
                                        equals?: number;
                                        greaterThan?: number;
                                        atMost?: number;
                                        atLeast?: number;
                                        lessThan?: number;
                                    }[];
                                    counterexample: string;
                                    readonly evidenceChecklist: string[];
                                    /**
                        @constant
                        */
                                    insufficient: "null";
                                    humanOutcomeMapping: string | null;
                                }[];
                                readonly metrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    coverage: number;
                                    unit: string;
                                    estimate: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    independentUnits: number;
                                    provenance: {
                                        workspaceId: string;
                                        buildSha?: string;
                                        evaluatorHash?: string;
                                        rubricHash?: string;
                                        measurementVersion: string;
                                        instrumentVersion?: string;
                                        generatedAt: string;
                                    };
                                    notes: string;
                                }[];
                                readonly coverageCells: {
                                    coverageMetricId: string;
                                    metricVersion: number;
                                    mechanicKey: string;
                                    phaseId: string | null;
                                    scenarioFamily: string;
                                    cohort: string;
                                    policy: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    /**
                        @enum {string}
                        */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    requiredOpportunities: number;
                                    requiredIndependentUnits: number;
                                    unsupportedReason: string | null;
                                    assignedEpisodes: number;
                                    observedEpisodes: number;
                                    missingAssignments: number;
                                    unresolvedCohortAssignments: number;
                                    missingMetricResults: number;
                                    observedOpportunities: number;
                                    eligibleOpportunities: number;
                                    missingOpportunities: number;
                                    observedIndependentUnits: number | null;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    /**
                        @enum {string}
                        */
                                    status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                                }[];
                                coverageManifestHash: string;
                                chronologicalSummary: string;
                                traceArtifactId: string;
                                readonly selectedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                    readonly steps: {
                                        step: number;
                                        phaseId: string | null;
                                        revisionBefore: number;
                                        revisionAfter: number | null;
                                        /**
                            @enum {string}
                            */
                                        observationVisibility: "structured" | "visual-only";
                                        visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                                        readonly legalActionIds: string[];
                                        selectedActionId: string | null;
                                        preActionPrediction:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        authoritativeOutcome:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        readonly events: {
                                            eventId: string;
                                            type: string;
                                            phaseId: string | null;
                                            revision: number;
                                        }[];
                                        readonly frameRefs: {
                                            /**
                                @enum {string}
                                */
                                            kind:
                                                | "episode"
                                                | "event"
                                                | "frame"
                                                | "replay-segment"
                                                | "review"
                                                | "finding"
                                                | "comparison"
                                                | "policy-validity";
                                            id: string;
                                            step?: number;
                                            revision?: number;
                                            frameIndex?: number;
                                            phaseId?: string;
                                        }[];
                                    }[];
                                }[];
                                readonly omittedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "ordinary-sampling" | "packet-budget";
                                }[];
                                readonly omittedArtifacts: {
                                    /**
                        @constant
                        */
                                    kind: "frame";
                                    artifactId: string;
                                    step: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                                }[];
                                readonly suppliedArtifacts: {
                                    /**
                        @enum {string}
                        */
                                    kind: "trace" | "frame";
                                    artifactId: string;
                                    sha256: string;
                                }[];
                                /**
                    @constant
                    */
                                visibleEvidenceOnly: true;
                                /**
                    @constant
                    */
                                criticRole: "playtest-analyst";
                                modelId: string | null;
                                modelRevision: string | null;
                                promptHash: string | null;
                                measurementVersion: string;
                                tokenBudget: number;
                                generatedAt: string;
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-evidence-packet-v3";
                                readonly metricIntent: {
                                    metricId: string;
                                    version: number;
                                    mechanicKey: string;
                                    audience: string;
                                    numerator: string;
                                    denominator: string;
                                    unit: string;
                                    polarity: string;
                                    targetBand: [number | null, number | null];
                                    exposurePredicate: string;
                                    readonly eventFields: string[];
                                    /**
                        @enum {string}
                        */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    /**
                        @enum {string}
                        */
                                    aggregationWindow: "whole-episode" | "phase" | "session" | "response";
                                    /**
                        @enum {string}
                        */
                                    aggregation: "ratio-of-sums-within-scenario" | "native-item-mean-and-category-distribution" | "descriptive";
                                }[];
                                crossSessionContext:
                                    | {
                                          /**
                        @constant
                        */
                                          status: "included";
                                          inventoryHash: string;
                                          selectionSeed: string;
                                          eligibleSessions: number;
                                          inclusionProbability: number;
                                          /**
                        @constant
                        */
                                          selectionMethod: "seeded-uniform-within-batch-v1";
                                          readonly sessions: {
                                              workspaceId: string;
                                              batchId: string;
                                              buildSha: string;
                                              rubricHash: string;
                                              episodeId: string;
                                              episodeRevision: number;
                                              assignmentId: string;
                                              scenarioId: string;
                                              scenarioFamily: string;
                                              policyId: string;
                                              policyVersion: string;
                                              cohort: string;
                                              /**
                            @enum {string}
                            */
                                              outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                              outcomeMetrics: {
                                                  [key: string]: number | null;
                                              };
                                              readonly metrics: {
                                                  metricId: string;
                                                  metricVersion: string | number;
                                                  phaseId: string | null;
                                                  estimate: number | null;
                                                  opportunityCount: number | null;
                                                  coverage: number;
                                                  missing: number;
                                                  readonly missingReasons: (
                                                      | "no-consent"
                                                      | "withdrawn"
                                                      | "missing-ENJ"
                                                      | "missing-before-action-probe"
                                                      | "missing-feedback"
                                                      | "missing-action-or-revision-events"
                                                      | "stochastic-outcome-without-probability-target"
                                                      | "fork-unsupported"
                                                      | "partial-alternatives"
                                                      | "reward-or-continuation-contract-mismatch"
                                                      | "unsupported-evaluator"
                                                      | "unsupported-modality"
                                                      | "wrong-instrument"
                                                      | "outside-window"
                                                      | "unobserved"
                                                      | "infrastructure-failed"
                                                      | "budget-truncated"
                                                      | "cancelled"
                                                      | "revoked"
                                                  )[];
                                                  independentUnits: number;
                                                  unit: string;
                                              }[];
                                          }[];
                                      }
                                    | {
                                          /**
                        @constant
                        */
                                          status: "unavailable";
                                          reason: string;
                                          inventoryHash: string;
                                          /**
                        @constant
                        */
                                          eligibleSessions: 0;
                                      };
                            }
                          | {
                                packetId: string;
                                workspaceId: string;
                                batchId: string;
                                episodeId: string;
                                episodeRevision: number;
                                assignmentId: string;
                                buildSha: string;
                                gameBuild: string;
                                scenarioId: string;
                                scenarioFamily: string;
                                policyId: string;
                                policyVersion: string;
                                cohort: string;
                                /**
                    @enum {string}
                    */
                                outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                outcomeMetrics: {
                                    [key: string]: number | null;
                                };
                                /**
                    @enum {string}
                    */
                                observationMode: "headless" | "browser" | "native-visual";
                                sourceStepCount: number;
                                rubricHash: string;
                                rubricVersion: string;
                                audience: string;
                                readonly dimensionRubrics: {
                                    dimensionId: string;
                                    version: number;
                                    /**
                        @enum {string}
                        */
                                    unit: "decision" | "episode" | "cohort";
                                    indicator: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    minExposure: number;
                                    minIndependentUnits: number;
                                    readonly scoreBands: {
                                        score: number;
                                        equals?: number;
                                        greaterThan?: number;
                                        atMost?: number;
                                        atLeast?: number;
                                        lessThan?: number;
                                    }[];
                                    counterexample: string;
                                    readonly evidenceChecklist: string[];
                                    /**
                        @constant
                        */
                                    insufficient: "null";
                                    humanOutcomeMapping: string | null;
                                }[];
                                readonly metrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    coverage: number;
                                    unit: string;
                                    estimate: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    independentUnits: number;
                                    provenance: {
                                        workspaceId: string;
                                        buildSha?: string;
                                        evaluatorHash?: string;
                                        rubricHash?: string;
                                        measurementVersion: string;
                                        instrumentVersion?: string;
                                        generatedAt: string;
                                    };
                                    notes: string;
                                }[];
                                readonly coverageCells: {
                                    coverageMetricId: string;
                                    metricVersion: number;
                                    mechanicKey: string;
                                    phaseId: string | null;
                                    scenarioFamily: string;
                                    cohort: string;
                                    policy: string;
                                    /**
                        @enum {string}
                        */
                                    modality: "headless" | "browser" | "native-visual" | "human-post-play";
                                    /**
                        @enum {string}
                        */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    requiredOpportunities: number;
                                    requiredIndependentUnits: number;
                                    unsupportedReason: string | null;
                                    assignedEpisodes: number;
                                    observedEpisodes: number;
                                    missingAssignments: number;
                                    unresolvedCohortAssignments: number;
                                    missingMetricResults: number;
                                    observedOpportunities: number;
                                    eligibleOpportunities: number;
                                    missingOpportunities: number;
                                    observedIndependentUnits: number | null;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    /**
                        @enum {string}
                        */
                                    status: "unsupported" | "unsupported-modality" | "not-assigned" | "partial" | "covered" | "insufficient";
                                }[];
                                coverageManifestHash: string;
                                chronologicalSummary: string;
                                traceArtifactId: string;
                                readonly selectedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                                    readonly steps: {
                                        step: number;
                                        phaseId: string | null;
                                        revisionBefore: number;
                                        revisionAfter: number | null;
                                        /**
                            @enum {string}
                            */
                                        observationVisibility: "structured" | "visual-only";
                                        visibleObservation: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                                        readonly legalActionIds: string[];
                                        selectedActionId: string | null;
                                        preActionPrediction:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        authoritativeOutcome:
                                            components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"] | null;
                                        readonly events: {
                                            eventId: string;
                                            type: string;
                                            phaseId: string | null;
                                            revision: number;
                                        }[];
                                        readonly frameRefs: {
                                            /**
                                @enum {string}
                                */
                                            kind:
                                                | "episode"
                                                | "event"
                                                | "frame"
                                                | "replay-segment"
                                                | "review"
                                                | "finding"
                                                | "comparison"
                                                | "policy-validity";
                                            id: string;
                                            step?: number;
                                            revision?: number;
                                            frameIndex?: number;
                                            phaseId?: string;
                                        }[];
                                    }[];
                                }[];
                                readonly omittedWindows: {
                                    startStep: number;
                                    endStep: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "ordinary-sampling" | "packet-budget";
                                }[];
                                readonly omittedArtifacts: {
                                    /**
                        @constant
                        */
                                    kind: "frame";
                                    artifactId: string;
                                    step: number;
                                    /**
                        @enum {string}
                        */
                                    reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                                }[];
                                readonly suppliedArtifacts: {
                                    /**
                        @enum {string}
                        */
                                    kind: "trace" | "frame";
                                    artifactId: string;
                                    sha256: string;
                                }[];
                                /**
                    @constant
                    */
                                visibleEvidenceOnly: true;
                                /**
                    @constant
                    */
                                criticRole: "playtest-analyst";
                                modelId: string | null;
                                modelRevision: string | null;
                                promptHash: string | null;
                                measurementVersion: string;
                                tokenBudget: number;
                                generatedAt: string;
                                /**
                    @constant
                    */
                                schema: "autodev-playtest-evidence-packet-v4";
                                readonly metricIntent: {
                                    metricId: string;
                                    version: number;
                                    mechanicKey: string;
                                    audience: string;
                                    numerator: string;
                                    denominator: string;
                                    unit: string;
                                    polarity: string;
                                    targetBand: [number | null, number | null];
                                    exposurePredicate: string;
                                    readonly eventFields: string[];
                                    /**
                        @enum {string}
                        */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    /**
                        @enum {string}
                        */
                                    aggregationWindow: "whole-episode" | "phase" | "session" | "response";
                                    /**
                        @enum {string}
                        */
                                    aggregation: "ratio-of-sums-within-scenario" | "native-item-mean-and-category-distribution" | "descriptive";
                                }[];
                                crossSessionContext:
                                    | {
                                          /**
                        @constant
                        */
                                          status: "included";
                                          inventoryHash: string;
                                          selectionSeed: string;
                                          eligibleSessions: number;
                                          inclusionProbability: number;
                                          /**
                        @constant
                        */
                                          selectionMethod: "seeded-uniform-within-batch-v1";
                                          readonly sessions: {
                                              workspaceId: string;
                                              batchId: string;
                                              buildSha: string;
                                              rubricHash: string;
                                              episodeId: string;
                                              episodeRevision: number;
                                              assignmentId: string;
                                              scenarioId: string;
                                              scenarioFamily: string;
                                              policyId: string;
                                              policyVersion: string;
                                              cohort: string;
                                              /**
                            @enum {string}
                            */
                                              outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                              outcomeMetrics: {
                                                  [key: string]: number | null;
                                              };
                                              readonly metrics: {
                                                  metricId: string;
                                                  metricVersion: string | number;
                                                  phaseId: string | null;
                                                  estimate: number | null;
                                                  opportunityCount: number | null;
                                                  coverage: number;
                                                  missing: number;
                                                  readonly missingReasons: (
                                                      | "no-consent"
                                                      | "withdrawn"
                                                      | "missing-ENJ"
                                                      | "missing-before-action-probe"
                                                      | "missing-feedback"
                                                      | "missing-action-or-revision-events"
                                                      | "stochastic-outcome-without-probability-target"
                                                      | "fork-unsupported"
                                                      | "partial-alternatives"
                                                      | "reward-or-continuation-contract-mismatch"
                                                      | "unsupported-evaluator"
                                                      | "unsupported-modality"
                                                      | "wrong-instrument"
                                                      | "outside-window"
                                                      | "unobserved"
                                                      | "infrastructure-failed"
                                                      | "budget-truncated"
                                                      | "cancelled"
                                                      | "revoked"
                                                  )[];
                                                  independentUnits: number;
                                                  unit: string;
                                              }[];
                                          }[];
                                      }
                                    | {
                                          /**
                        @constant
                        */
                                          status: "unavailable";
                                          reason: string;
                                          inventoryHash: string;
                                          /**
                        @constant
                        */
                                          eligibleSessions: 0;
                                      };
                                executionProvenance: {
                                    /**
                        @enum {string}
                        */
                                    mode: "autonomous-visual" | "adapter-accelerated" | "scripted-regression" | "legacy-unknown";
                                    source: {
                                        /**
                            @enum {string}
                            */
                                        kind: "repo-checkout" | "deployed-build" | "URL-only" | "native-install" | "unknown";
                                        repository: string | null;
                                        revision: string | null;
                                        /**
                            @enum {string}
                            */
                                        revisionConfidence: "verified" | "unknown" | "not-applicable";
                                        /**
                            @enum {string}
                            */
                                        checkoutState: "clean" | "dirty" | "untracked" | "mixed" | "unknown" | "not-applicable";
                                        artifactFingerprint: string | null;
                                        targetId: string | null;
                                        targetOrigin: string | null;
                                    };
                                    /**
                        @enum {string}
                        */
                                    observationSource: "engine-adapter" | "browser-ui" | "recorded-trace" | "unknown";
                                    /**
                        @enum {string}
                        */
                                    actionSource: "engine-policy" | "browser-input" | "scripted-control" | "unknown";
                                    derivedFrom: {
                                        episodeId: string;
                                        stepId: number;
                                        stateDigest: string | null;
                                    } | null;
                                };
                            }
                      )
                    | {
                          /**
                    @constant
                    */
                          schema: "autodev-playtest-discovery-evidence-packet-v3";
                          packetId: string;
                          packetHash: string;
                          /**
                    @constant
                    */
                          analysisKind: "discovery";
                          workspaceId: string;
                          batchId: string;
                          episodeId: string;
                          episodeRevision: number;
                          assignmentId: string;
                          areasOfFocus: string | null;
                          target: {
                              targetId: string;
                              targetApprovalId: string;
                              targetRevision: number;
                              targetOrigin: string;
                          };
                          policy: {
                              /**
                        @enum {string}
                        */
                              policyId: "smart-direct" | "onejev-local";
                              policyVersion: string;
                              cohortId: string | null;
                          };
                          model: {
                              modelId: string | null;
                              modelRevision: string | null;
                              promptHash: string | null;
                          };
                          /**
                    @constant
                    */
                          observationMode: "browser";
                          executionProvenance: {
                              /**
                        @enum {string}
                        */
                              mode: "autonomous-visual" | "adapter-accelerated" | "scripted-regression" | "legacy-unknown";
                              source: {
                                  /**
                            @enum {string}
                            */
                                  kind: "repo-checkout" | "deployed-build" | "URL-only" | "native-install" | "unknown";
                                  repository: string | null;
                                  revision: string | null;
                                  /**
                            @enum {string}
                            */
                                  revisionConfidence: "verified" | "unknown" | "not-applicable";
                                  /**
                            @enum {string}
                            */
                                  checkoutState: "clean" | "dirty" | "untracked" | "mixed" | "unknown" | "not-applicable";
                                  artifactFingerprint: string | null;
                                  targetId: string | null;
                                  targetOrigin: string | null;
                              };
                              /**
                        @enum {string}
                        */
                              observationSource: "engine-adapter" | "browser-ui" | "recorded-trace" | "unknown";
                              /**
                        @enum {string}
                        */
                              actionSource: "engine-policy" | "browser-input" | "scripted-control" | "unknown";
                              derivedFrom: {
                                  episodeId: string;
                                  stepId: number;
                                  stateDigest: string | null;
                              } | null;
                          };
                          /**
                    @enum {string}
                    */
                          outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                          /**
                    @enum {string}
                    */
                          episodeStatus:
                              "assigned" | "started" | "completed" | "crashed" | "infrastructure-failed" | "cancelled" | "budget-truncated";
                          termination: {
                              /**
                        @enum {string}
                        */
                              reason:
                                  | "game-terminal"
                                  | "step-limit"
                                  | "usage-budget"
                                  | "loop-guard"
                                  | "cancelled"
                                  | "approval-revoked"
                                  | "action-refused"
                                  | "no-progress"
                                  | "runtime-failure"
                                  | "unknown";
                              step: number | null;
                          };
                          /**
                    @enum {string}
                    */
                          completeness: "complete" | "partial" | "unknown";
                          readonly missingReasons: (
                              | "no-consent"
                              | "withdrawn"
                              | "missing-ENJ"
                              | "missing-before-action-probe"
                              | "missing-feedback"
                              | "missing-action-or-revision-events"
                              | "stochastic-outcome-without-probability-target"
                              | "fork-unsupported"
                              | "partial-alternatives"
                              | "reward-or-continuation-contract-mismatch"
                              | "unsupported-evaluator"
                              | "unsupported-modality"
                              | "wrong-instrument"
                              | "outside-window"
                              | "unobserved"
                              | "infrastructure-failed"
                              | "budget-truncated"
                              | "cancelled"
                              | "revoked"
                          )[];
                          sourceStepCount: number;
                          sessionContext: {
                              /**
                        @constant
                        */
                              status: "visual-discovery-session-level";
                              /**
                        @constant
                        */
                              reason: "visual-discovery-session-level";
                              batchId: string;
                              reviewSelection: {
                                  /**
                            @constant
                            */
                                  status: "unavailable";
                                  /**
                            @constant
                            */
                                  reason: "visual-discovery-session-level";
                              };
                          };
                          chronologicalSummary: string;
                          traceArtifactId: string;
                          readonly stepEvidence: {
                              step: number;
                              phaseId: string | null;
                              /**
                        @enum {string}
                        */
                              observationVisibility: "structured" | "visual-only";
                              visibleObservation: {
                                  capturedAt: string;
                                  viewport: {
                                      width: number;
                                      height: number;
                                      deviceScaleFactor: number;
                                  } | null;
                                  /**
                            @enum {string}
                            */
                                  privacyState: "clear" | "redacted";
                                  phase: string | null;
                                  progress: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                                  readonly warnings: string[];
                                  readonly controls: {
                                      controlId: string;
                                      role: string;
                                      name: string;
                                      enabled: boolean;
                                  }[];
                                  observedControlCount: number;
                                  omittedControlCount: number;
                                  truncatedNameCount: number;
                              };
                              selectedActionId: string | null;
                              readonly legalActionIds: string[];
                              preActionPrediction: {
                                  intention: string;
                                  predictedVisibleEffect: string;
                              } | null;
                              authoritativeOutcome: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                              actionReceipt: {
                                  receiptId: string;
                                  step: number;
                                  observationId: string;
                                  /**
                            @enum {string}
                            */
                                  status: "dispatched" | "refused";
                                  refusalReason: string | null;
                                  selectedActionId: string | null;
                                  /**
                            @enum {string}
                            */
                                  inputKind: "semantic-control" | "screenshot-coordinate" | "safe-key" | "no-input";
                                  controlId: string | null;
                                  safeKey: string | null;
                                  coordinates: {
                                      x: number;
                                      y: number;
                                  } | null;
                                  intention: string;
                                  predictedVisibleEffect: string;
                                  visibleConsequence: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview_Definition_0"];
                                  receivedAt: string;
                              } | null;
                              readonly observationNotes: {
                                  noteId: string;
                                  step: number;
                                  label: string;
                                  detail: string;
                              }[];
                              readonly frameIds: string[];
                          }[];
                          readonly frames: {
                              frameId: string;
                              step: number;
                              frameIndex: number;
                              sha256: string;
                              capturedAt: string;
                              captureWidthPx: number;
                              captureHeightPx: number;
                              visibleStateRef: string | null;
                              /**
                        @enum {string}
                        */
                              reason: "captured" | "redacted" | "expired";
                              readonly redactedSurfaces: string[];
                          }[];
                          readonly omittedFrames: {
                              frameId: string;
                              step: number;
                              /**
                        @enum {string}
                        */
                              reason:
                                  | "missing"
                                  | "expired"
                                  | "invalid-reference"
                                  | "unsupported-media"
                                  | "redacted"
                                  | "capture-budget-exhausted"
                                  | "step-not-selected";
                          }[];
                          readonly selectedWindows: {
                              startStep: number;
                              endStep: number;
                              readonly selectionReasons: ("event-bearing-step" | "terminal" | "ordinary-sample")[];
                              readonly steps: {
                                  step: number;
                                  phaseId: string | null;
                                  readonly events: {
                                      eventId: string;
                                      type: string;
                                      phaseId: string | null;
                                      revision: number;
                                  }[];
                                  readonly frameRefs: {
                                      /**
                                @enum {string}
                                */
                                      kind:
                                          "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                      id: string;
                                      step?: number;
                                      revision?: number;
                                      frameIndex?: number;
                                      phaseId?: string;
                                  }[];
                              }[];
                          }[];
                          readonly omittedWindows: {
                              startStep: number;
                              endStep: number;
                              /**
                        @enum {string}
                        */
                              reason: "ordinary-sampling" | "packet-budget";
                          }[];
                          readonly omittedArtifacts: {
                              /**
                        @constant
                        */
                              kind: "frame";
                              artifactId: string;
                              step: number;
                              /**
                        @enum {string}
                        */
                              reason: "missing" | "expired" | "invalid-reference" | "unsupported-media" | "step-not-selected";
                          }[];
                          readonly suppliedArtifacts: {
                              /**
                        @enum {string}
                        */
                              kind: "trace" | "frame";
                              artifactId: string;
                              sha256: string;
                          }[];
                          playerSelfReport:
                              | {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-debrief-v1";
                                    /**
                        @constant
                        */
                                    status: "absent";
                                    /**
                        @constant
                        */
                                    reason: "legacy-no-report";
                                }
                              | {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-debrief-v1";
                                    /**
                        @constant
                        */
                                    status: "pending";
                                    /**
                        @constant
                        */
                                    reason: "episode-in-progress";
                                }
                              | {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-debrief-v1";
                                    /**
                        @constant
                        */
                                    status: "not-applicable";
                                    /**
                        @constant
                        */
                                    reason: "non-reflective-policy";
                                }
                              | {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-debrief-v1";
                                    /**
                        @constant
                        */
                                    status: "unavailable";
                                    /**
                        @enum {string}
                        */
                                    reason: "player-report-not-authored" | "model-response-invalid" | "interrupted-before-checkpoint";
                                }
                              | {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-debrief-v1";
                                    /**
                        @constant
                        */
                                    status: "partial";
                                    /**
                        @enum {string}
                        */
                                    reason: "checkpoint-only" | "episode-interrupted" | "budget-truncated" | "action-refused";
                                    source: {
                                        /**
                            @enum {string}
                            */
                                        authorRole: "player" | "supervising-director";
                                        /**
                            @constant
                            */
                                        policyId: "smart-direct";
                                        policyVersion: string;
                                        modelId: string;
                                        modelVersion: string | null;
                                    };
                                    checkpoint: {
                                        /**
                            @constant
                            */
                                        schema: "autodev-playtest-player-checkpoint-v1";
                                        intention: string;
                                        predictedVisibleEffect: string;
                                        evidence: {
                                            /**
                                @constant
                                */
                                            kind: "frame";
                                            id: string;
                                            step: number;
                                            frameIndex: number;
                                        };
                                    };
                                }
                              | {
                                    /**
                        @constant
                        */
                                    schema: "autodev-playtest-player-debrief-v1";
                                    /**
                        @constant
                        */
                                    status: "complete";
                                    source: {
                                        /**
                            @enum {string}
                            */
                                        authorRole: "player" | "supervising-director";
                                        /**
                            @constant
                            */
                                        policyId: "smart-direct";
                                        policyVersion: string;
                                        modelId: string;
                                        modelVersion: string | null;
                                    };
                                    focusInterpretation: {
                                        /**
                            @constant
                            */
                                        schema: "autodev-playtest-focus-interpretation-v1";
                                        requestedFocus: string | null;
                                        objective: string | null;
                                        readonly inScope: string[];
                                        readonly forbiddenScope: string[];
                                        readonly stopCriteria: string[];
                                        /**
                            @enum {string}
                            */
                                        outcome: "achieved" | "partial" | "blocked" | "unattempted" | "unknown";
                                        /**
                            @constant
                            */
                                        assessmentSource: "smart-direct-self-report";
                                        readonly evidence: {
                                            /**
                                @constant
                                */
                                            kind: "frame";
                                            id: string;
                                            step: number;
                                            frameIndex: number;
                                        }[];
                                    };
                                    summary: string;
                                };
                          /**
                    @constant
                    */
                          visibleEvidenceOnly: true;
                          measurementVersion: string;
                          tokenBudget: number;
                          generatedAt: string;
                      };
                artifact: {
                    artifactId: string;
                    sha256: string;
                    bytes: number;
                    mediaType: string;
                    revision?: number;
                };
            }[];
            readonly receipts: {
                episodeId: string;
                batchId: string | null;
                /**
                @enum {string}
                */
                reason:
                    | "unknown-session"
                    | "excluded-ineligible-session"
                    | "batch-not-completed"
                    | "not-selected-for-review"
                    | "critique-budget-exhausted"
                    | "packet-unavailable"
                    | "not-authorized"
                    | "review-already-running"
                    | "review-already-submitted";
                detail: string;
            }[];
            readonly budget: {
                batchId: string;
                reviewCap: number;
                actualCritiques: number;
                reserved: number;
                requested: number;
                remaining: number;
            }[];
        };
        IncurOutput_postPlaytestingSubmitDiscoveryReview_Definition_0: JsonValue;
        IncurOutput_postPlaytestingSubmitDiscoveryReview: {
            /**
            @constant
            */
            schema: "autodev-playtest-discovery-session-review-v1";
            /**
            @constant
            */
            analysisKind: "discovery";
            reviewId: string;
            version: number;
            workspaceId: string;
            batchId: string;
            episodeId: string;
            supersedes: string | null;
            evidencePacket: {
                packetId: string;
                artifact: {
                    artifactId: string;
                    sha256: string;
                    bytes: number;
                    mediaType: string;
                    revision?: number;
                };
            };
            /**
            @constant
            */
            authorRole: "playtest-analyst";
            authorId: string;
            measurementVersion: string;
            chronologicalSummary: string;
            readonly observations: components["schemas"]["IncurOutput_postPlaytestingSubmitDiscoveryReview_Definition_0"][];
            readonly interpretations: components["schemas"]["IncurOutput_postPlaytestingSubmitDiscoveryReview_Definition_0"][];
            readonly alternativeExplanations: components["schemas"]["IncurOutput_postPlaytestingSubmitDiscoveryReview_Definition_0"][];
            readonly experiments: components["schemas"]["IncurOutput_postPlaytestingSubmitDiscoveryReview_Definition_0"][];
            readonly evidenceRefs: {
                /**
                @enum {string}
                */
                kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                id: string;
                step?: number;
                revision?: number;
                frameIndex?: number;
                phaseId?: string;
            }[];
            createdAt: string;
            /**
            @enum {string}
            */
            status: "hypothesis" | "not observed";
        };
    };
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
                            version: 64;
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
    getGetProviders: {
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
                            schema: "autodev-control-providers-v5";
                            orchestratorTier: string;
                            quotaAxi:
                                | ({
                                      generatedAt: string;
                                      schemaVersion: number;
                                      readonly providers: ({
                                          provider: string;
                                          accountKey?: string;
                                          readonly accountKeys?: string[];
                                          label?: string;
                                          source?: string;
                                          plan?: string;
                                          readonly windows: ({
                                              id: string;
                                              label: string;
                                              /**
                                        @enum {string}
                                        */
                                              kind: "session" | "weekly" | "monthly" | "model" | "credits" | "unknown";
                                              percentUsed?: number;
                                              percentRemaining?: number;
                                              shareOf?: string;
                                              startsAt?: string;
                                              resetsAt?: string;
                                              resetText?: string;
                                              windowSeconds?: number;
                                          } & {
                                              [key: string]: unknown;
                                          })[];
                                          readonly quotaSemantics?: {
                                              /**
                                        @enum {string}
                                        */
                                              status: "known" | "partial" | "unknown";
                                              description?: string;
                                              readonly effectiveAvailability: ({
                                                  scope: string;
                                                  /**
                                            @enum {string}
                                            */
                                                  status: "known" | "unknown";
                                                  effectivePercentRemaining?: number;
                                                  readonly boundedBy: string[];
                                                  readonly limitingWindowIds?: string[];
                                                  readonly boundConflict?: {
                                                      readonly exhaustedWindowIds: string[];
                                                      readonly liveWindowIds: string[];
                                                  } & {
                                                      [key: string]: unknown;
                                                  };
                                                  readonly runway?: {
                                                      /**
                                                @enum {string}
                                                */
                                                      status: "exhausted_now" | "projected_exhaustion" | "through_reset" | "unknown";
                                                      usableRunwaySeconds?: number;
                                                      projectedExhaustedAt?: string;
                                                      limitingWindowId?: string;
                                                      /**
                                                @enum {string}
                                                */
                                                      projectionConfidence?: "early" | "established";
                                                      readonly unmeasurableWindowIds?: string[];
                                                  } & {
                                                      [key: string]: unknown;
                                                  };
                                                  readonly selection?: {
                                                      /**
                                                @enum {string}
                                                */
                                                      status: "known" | "unknown";
                                                      spendPriority?: number;
                                                      readonly unmeasurableWindowIds?: string[];
                                                  } & {
                                                      [key: string]: unknown;
                                                  };
                                              } & {
                                                  [key: string]: unknown;
                                              })[];
                                              readonly unresolvedWindowIds?: string[];
                                          } & {
                                              [key: string]: unknown;
                                          };
                                          readonly state: {
                                              /**
                                        @enum {string}
                                        */
                                              status: "fresh" | "stale" | "unavailable" | "auth_required" | "rate_limited" | "error";
                                              stale: boolean;
                                              refreshedAt?: string;
                                              error?: string;
                                              retryAfter?: string;
                                              /**
                                        @enum {string}
                                        */
                                              authStatus?: "usable" | "expired_refreshable" | "unusable";
                                              /**
                                        @enum {string}
                                        */
                                              reason?:
                                                  | "keychain_access_required"
                                                  | "credentials_expired"
                                                  | "inference_opt_in_required"
                                                  | "usage_not_yet_reported";
                                              remedyCommand?: string;
                                              readonly untrustedWindowIds?: string[];
                                          } & {
                                              [key: string]: unknown;
                                          };
                                      } & {
                                          [key: string]: unknown;
                                      })[];
                                      readonly help?: string[];
                                  } & {
                                      [key: string]: unknown;
                                  })
                                | null;
                            readonly tiers: {
                                tier: string;
                                readonly groups: string[][];
                            }[];
                            readonly providers: {
                                id: string;
                                readonly links: {
                                    usage: string | null;
                                    documentation: string | null;
                                };
                                route?: {
                                    baseUrl: string;
                                    healthUrl: string | null;
                                } | null;
                                readonly credential: {
                                    envKey: string | null;
                                    configured: boolean;
                                };
                                disabled: boolean;
                                readonly roles: {
                                    readonly orchestrator: {
                                        priority: 1 | 2 | 3 | "auto" | "disabled";
                                        model: string | null;
                                        reasoningEffort?: string | null;
                                        effectiveReasoningEffort?: string | null;
                                        reasoningEffortInForce?: boolean;
                                        readonly supportedReasoningLevels?: string[];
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
                                        canServe?: boolean;
                                        cannotServeReason?: string | null;
                                    };
                                    readonly subagent: {
                                        priority: 1 | 2 | 3 | "auto" | "disabled";
                                        model: string | null;
                                        reasoningEffort?: string | null;
                                        effectiveReasoningEffort?: string | null;
                                        reasoningEffortInForce?: boolean;
                                        readonly supportedReasoningLevels?: string[];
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
                                        canServe?: boolean;
                                        cannotServeReason?: string | null;
                                    };
                                };
                                agentLimits: {
                                    perSession: number | null;
                                    acrossSessions: number | null;
                                } | null;
                                readonly modelApi?: {
                                    api: string;
                                    host: string | null;
                                    chosenHost: string | null;
                                    readonly hosts: {
                                        id: string;
                                        label: string;
                                        installed: boolean;
                                    }[];
                                };
                                readonly agentModels: {
                                    role: string;
                                    tier: string;
                                    model: string | null;
                                    tierModel: string | null;
                                }[];
                                readonly models: {
                                    tier: string;
                                    model: string;
                                }[];
                                readonly priorities: {
                                    tier: string;
                                    group: number;
                                }[];
                                orchestratorReasoningEffort: string | null;
                                health: {
                                    cooldown: {
                                        kind: string;
                                        failureClass: string | null;
                                        until: string;
                                        resetsAt: string | null;
                                        lastResortEligible: boolean;
                                        /**
                                        @enum {string}
                                        */
                                        scope?: "provider" | "model";
                                        model?: string | null;
                                    } | null;
                                    readonly modelCooldowns?: {
                                        [key: string]: {
                                            kind: string;
                                            failureClass: string | null;
                                            until: string;
                                            resetsAt: string | null;
                                            lastResortEligible: boolean;
                                            /**
                                            @enum {string}
                                            */
                                            scope?: "provider" | "model";
                                            model?: string | null;
                                        };
                                    };
                                    failureStreak: number;
                                    probeFailureStreak: number;
                                    inFlightRequests: number;
                                    activeAgents: number;
                                    attempts: number;
                                    successes: number;
                                    failures: number;
                                    lastSuccessAt: string | null;
                                    lastFailure: {
                                        at: string;
                                        failureClass: string | null;
                                        status: number | null;
                                        model?: string | null;
                                    } | null;
                                    lastCheck: {
                                        at: string;
                                        ok: boolean;
                                        failureClass: string | null;
                                        detail: string;
                                        models?:
                                            | (
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "observed";
                                                        source: string;
                                                        observedAt: string;
                                                        lastAttemptAt: string;
                                                        models: {
                                                            id: string;
                                                            displayName: string | null;
                                                            routeability:
                                                                | {
                                                                      /**
                                                    @constant
                                                    */
                                                                      status: "supported";
                                                                  }
                                                                | {
                                                                      /**
                                                    @constant
                                                    */
                                                                      status: "unsupported";
                                                                      reason: string;
                                                                  };
                                                        }[];
                                                    }
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "declared";
                                                        /**
                                            Format: uri
                                            */
                                                        source: string;
                                                        models: {
                                                            id: string;
                                                            displayName: string | null;
                                                            routeability:
                                                                | {
                                                                      /**
                                                    @constant
                                                    */
                                                                      status: "supported";
                                                                  }
                                                                | {
                                                                      /**
                                                    @constant
                                                    */
                                                                      status: "unsupported";
                                                                      reason: string;
                                                                  };
                                                        }[];
                                                    }
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "stale";
                                                        source: string;
                                                        observedAt: string;
                                                        lastAttemptAt: string;
                                                        reason: string;
                                                        models: {
                                                            id: string;
                                                            displayName: string | null;
                                                            routeability:
                                                                | {
                                                                      /**
                                                    @constant
                                                    */
                                                                      status: "supported";
                                                                  }
                                                                | {
                                                                      /**
                                                    @constant
                                                    */
                                                                      status: "unsupported";
                                                                      reason: string;
                                                                  };
                                                        }[];
                                                    }
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "unavailable";
                                                        source: string | null;
                                                        lastAttemptAt: string | null;
                                                        reason: string;
                                                    }
                                              )
                                            | null;
                                    } | null;
                                } | null;
                                routingQuota?: {
                                    readonly models: {
                                        model: string;
                                        exclusion: {
                                            /**
                                            @constant
                                            */
                                            source: "quota-axi";
                                            scope: string;
                                            limitingWindowId: string;
                                            resetsAt: string | null;
                                        } | null;
                                    }[];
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
    getGetProviderModels: {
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
                            @constant
                            */
                            schema: "autodev-control-provider-model-discovery-v2";
                            /**
                            @constant
                            */
                            source: "runtime-provider-discovery";
                            providers: {
                                provider: string;
                                discovery:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "observed";
                                          source: string;
                                          observedAt: string;
                                          lastAttemptAt: string;
                                          models: {
                                              id: string;
                                              displayName: string | null;
                                              routeability:
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "supported";
                                                    }
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "unsupported";
                                                        reason: string;
                                                    };
                                          }[];
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "declared";
                                          /**
                                    Format: uri
                                    */
                                          source: string;
                                          models: {
                                              id: string;
                                              displayName: string | null;
                                              routeability:
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "supported";
                                                    }
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "unsupported";
                                                        reason: string;
                                                    };
                                          }[];
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "stale";
                                          source: string;
                                          observedAt: string;
                                          lastAttemptAt: string;
                                          reason: string;
                                          models: {
                                              id: string;
                                              displayName: string | null;
                                              routeability:
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "supported";
                                                    }
                                                  | {
                                                        /**
                                            @constant
                                            */
                                                        status: "unsupported";
                                                        reason: string;
                                                    };
                                          }[];
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "unavailable";
                                          source: string | null;
                                          lastAttemptAt: string | null;
                                          reason: string;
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
    getGetProviderVersions: {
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
                            schema: "autodev-control-provider-versions-v1";
                            /**
                            @constant
                            */
                            source: "runtime-provider-cli-versions";
                            readonly providers: {
                                provider: string;
                                cli:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "observed";
                                          command: string;
                                          version: string;
                                          observedAt: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "unavailable";
                                          /**
                                    @enum {string}
                                    */
                                          kind: "not-installed" | "not-readable";
                                          command: string | null;
                                          reason: string;
                                          lastAttemptAt: string | null;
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
    getGetPermissions: {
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
                            schema: "autodev-control-permissions-v2";
                            source: string;
                            /**
                            @constant
                            */
                            readOnly: true;
                            executionContractObserved: boolean;
                            revision: string | null;
                            sourceText: string | null;
                            policy: {
                                /**
                                @enum {string}
                                */
                                approvalPolicy: "never" | "on-request";
                                approvalsReviewer: string;
                                webSearch: boolean;
                            } | null;
                            /**
                            @enum {string}
                            */
                            policyStatus: "valid" | "invalid" | "unavailable";
                            policyReason: string | null;
                            applied: {
                                /**
                                @enum {string}
                                */
                                approvalPolicy: "never" | "on-request";
                                approvalsReviewer: string;
                                webSearch: boolean;
                            } | null;
                            appliedSource: string;
                            readonly rolePermissions: {
                                [key: string]: {
                                    readOnly: boolean;
                                    readonly mcp: string[];
                                    readonly mcpTools: {
                                        [key: string]: string[];
                                    };
                                    readonly skills: string[];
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
    getGetRouting: {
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
                            schema: "autodev-control-routing-v1";
                            readonly runtime: {
                                readonly roleAssignments: {
                                    [key: string]: {
                                        readonly orchestrator?: {
                                            priority: 1 | 2 | 3 | "auto" | "disabled";
                                            model: string | null;
                                            reasoningEffort?: string | null;
                                        };
                                        readonly subagent?: {
                                            priority: 1 | 2 | 3 | "auto" | "disabled";
                                            model: string | null;
                                            reasoningEffort?: string | null;
                                        };
                                    };
                                };
                                readonly disabledProviders: string[];
                                readonly disabledModels: string[];
                                readonly disabledAgentRoles: string[];
                                readonly agentEnablementRevisions: {
                                    [key: string]: number;
                                };
                                readonly providerLimits: {
                                    [key: string]: {
                                        perSession: number | null;
                                        acrossSessions: number | null;
                                    };
                                };
                                readonly providerHosts: {
                                    [key: string]: string;
                                };
                                readonly agentModels: {
                                    [key: string]: {
                                        [key: string]: string;
                                    };
                                };
                            };
                            readonly routes: {
                                provider: string;
                                baseUrl: string;
                            }[];
                            readonly cooldowns: {
                                [key: string]: unknown;
                            };
                            readonly concurrency?: {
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
                            readonly allocation: {
                                role: string;
                                tier: string | null;
                                readonly candidates: {
                                    provider: string;
                                    model: string | null;
                                    /**
                                    @enum {string}
                                    */
                                    status: "selected" | "available" | "excluded";
                                    reason: string | null;
                                    detail: string | null;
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
                                surfaceUrl: string | null;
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
    getGetMcpRuntime: {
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
                            schema: "autodev-control-mcp-runtime-v4";
                            source: string;
                            publishedAt: string | null;
                            inFlight: {
                                readonly scopes: {
                                    server: string;
                                    tool: string;
                                    role: string | null;
                                    workspace: string | null;
                                    sessionId: string | null;
                                    count: number;
                                }[];
                                overflowCalls: number;
                            } | null;
                            nativeTasks: {
                                working: number;
                                input_required: number;
                                completed: number;
                                failed: number;
                                cancelled: number;
                                terminal_unknown: number;
                                uncertainBackends: number;
                            } | null;
                            nativeTaskScopes: {
                                readonly scopes: {
                                    server: string;
                                    tool: string;
                                    role: string | null;
                                    workspace: string | null;
                                    sessionId: string | null;
                                    count: number;
                                    /**
                                    @enum {string}
                                    */
                                    status: "working" | "input_required" | "completed" | "failed" | "cancelled" | "terminal_unknown";
                                }[];
                                overflowTasks: number;
                            } | null;
                            commandScheduler?: {
                                activeExecutions: number;
                                activeSubscribers: number;
                                queuedRequests: number;
                                quarantinedWorkspaces: number;
                                executionStarts: number;
                                joinedRequests: number;
                                readonly activeCommands?: {
                                    commandId: string;
                                    /**
                                    @enum {string}
                                    */
                                    phase: "observing_inputs" | "executing" | "cleaning_up";
                                    elapsedMs: number;
                                    subscribers: number;
                                    possiblyStalled: boolean;
                                }[];
                            } | null;
                            observedServers: number | null;
                            health: {
                                ready: number;
                                error: number;
                                stale: number;
                                configured: number;
                                observed: number;
                            } | null;
                            readonly servers: {
                                /**
                                @enum {string}
                                */
                                health: "configured" | "ready" | "error" | "observed" | "stale";
                                lastSeenAt: string | null;
                                lastStatus: string;
                                initAttempts: number | null;
                                toolDiscoveryAttempts: number | null;
                                failures: number;
                                toolCalls: number;
                                averageDurationMs: number;
                                readonly roles: {
                                    role: string;
                                    /**
                                    @enum {string}
                                    */
                                    health: "configured" | "ready" | "error" | "observed" | "stale";
                                    lastSeenAt: string | null;
                                    lastStatus: string;
                                }[];
                                readonly tools: {
                                    name: string;
                                    count: number;
                                    errors: number;
                                }[];
                                name: string;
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
    getGetMcpApplied: {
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
                            schema: "autodev-control-mcp-applied-v3";
                            source: string;
                            /**
                            @constant
                            */
                            declarationSource: ".rulesync/mcp.jsonc";
                            target: string;
                            available: boolean;
                            readonly declaredServers: {
                                name: string;
                                command: string | null;
                                readonly args: string[];
                                cwd: string | null;
                                url: string | null;
                                bearerTokenEnvVar: string | null;
                                readonly httpHeaderNames: string[];
                            }[];
                            readonly servers: {
                                name: string;
                                command: string | null;
                                readonly args: string[];
                                cwd: string | null;
                                url: string | null;
                                bearerTokenEnvVar: string | null;
                                readonly httpHeaderNames: string[];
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
    getGetHooksApplied: {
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
                            schema: "autodev-control-hooks-applied-v1";
                            source: string;
                            /**
                            @constant
                            */
                            declarationSource: ".rulesync/hooks.jsonc";
                            target: string;
                            available: boolean;
                            readonly declaredEvents: {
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
    getGetPrompts: {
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
                            schema: "autodev-control-prompts-v2";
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
                            totalCommands: number | null;
                            readonly commands: {
                                name: string;
                                path: string;
                                description?: string;
                            }[];
                            rolePrompts:
                                | {
                                      role: string;
                                      path: string;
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
    getGetPromptDetail: {
        parameters: {
            query: {
                name: string;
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
                            /**
                            @constant
                            */
                            schema: "autodev-control-prompt-detail-v4";
                            name: string;
                            /**
                            @enum {string}
                            */
                            type: "command" | "role";
                            source: string;
                            content: string;
                            preview: string;
                            revision: string;
                            readonly diff: {
                                summary: string;
                                identifier: string;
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
    getListPromptVersions: {
        parameters: {
            query: {
                name: string;
                offset?: number;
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
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-prompt-versions-v2";
                            name: string;
                            /**
                            @enum {string}
                            */
                            status: "available" | "unavailable";
                            readonly versions: {
                                versionHash: string;
                                updatedAt: string;
                            }[];
                            hasMore: boolean;
                            offset: number;
                            limit: number;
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
    getGetPromptVersion: {
        parameters: {
            query: {
                name: string;
                versionHash: string;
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
                            /**
                            @constant
                            */
                            schema: "autodev-control-prompt-version-v1";
                            name: string;
                            versionHash: string;
                            updatedAt: string;
                            content: string;
                            diff: string;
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
    getGetSkills: {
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
                            schema: "autodev-control-skills-v2";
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
                            executionContractObserved: boolean;
                            executionContractRevision: string | null;
                            readonly assignmentRoles: string[];
                            telemetryObserved: boolean;
                            readonly skills: {
                                name: string;
                                description: string;
                                path: string;
                                readonly roles: string[];
                                scope: ("repo" | "user" | "admin" | "system") | null;
                                scopeLocation: string | null;
                                workspace: string | null;
                                observedUse: number | null;
                                observedError: number | null;
                            }[];
                            unresolvedAssignments:
                                | {
                                      name: string;
                                      readonly roles: string[];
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
    getGetSkillContent: {
        parameters: {
            query: {
                name: string;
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
                            /**
                            @constant
                            */
                            schema: "autodev-control-skill-content-v2";
                            name: string;
                            path: string;
                            content: string;
                            revision: string;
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
                                provenanceRecorded?: boolean;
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
    postPlaytestingCapabilities: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": {
                    workspaceId?: string;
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
                        data: {
                            workspaceId: string;
                            capabilityRevision?: string;
                            workspaceEnabled: boolean;
                            /**
                            @enum {string}
                            */
                            workspaceCatalog: "valid" | "invalid" | "unavailable";
                            approved: boolean;
                            approvalRevision: number | null;
                            buildSha: string | null;
                            gameBuild: string | null;
                            readonly allowedScenarios: string[];
                            readonly approvedPolicies: string[];
                            readonly supportedPolicies: string[];
                            readonly runnablePolicies: string[];
                            readonly unsupportedApprovedPolicies: string[];
                            /**
                            @enum {string}
                            */
                            configurationStatus: "validated" | "invalid" | "not-checked";
                            maxBatchAssignments: number;
                            readonly runnableAssignments: {
                                scenarioId: string;
                                scenarioFamily: string;
                                policyId: string;
                                policyVersion: string;
                                cohort: string;
                                strategy: string;
                                maxStepsPerEpisode: number;
                            }[];
                            admissibleSeeds:
                                | {
                                      seed: string;
                                      /**
                                @enum {string}
                                */
                                      purpose: "discovery" | "confirmation" | "regression";
                                  }[]
                                | null;
                            readonly policyProfiles: {
                                policyId: string;
                                version: string;
                                cohort: string;
                                strategy: string;
                            }[];
                            limits: {
                                workerCount: number;
                                episodeCount: number;
                                maxStepsPerEpisode: number;
                                wallTimeMs: number;
                                cpuCores: number;
                                memoryBytes: number;
                                processCount: number;
                                artifactBytes: number;
                                critiqueCount: number;
                            } | null;
                            /**
                            @enum {string}
                            */
                            issueReporting: "disabled" | "review";
                            humanStudyAllowed: boolean;
                            revokedAt: string | null;
                            /**
                            @constant
                            */
                            runPreflight: "required-at-start";
                            /**
                            @enum {string}
                            */
                            configuredIssueReporting: "disabled" | "review";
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
    postPlaytestingRun: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    launchRequest:
                        | {
                              /**
                        @constant
                        */
                              schema: "autodev-playtest-launch-v1";
                              /**
                        @constant
                        */
                              mode: "adapter-accelerated";
                              workspaceId: string;
                              requestId: string;
                              capabilityRevision: string;
                              operation:
                                  | {
                                        /**
                            @constant
                            */
                                        kind: "batch";
                                        assignments: {
                                            scenario: string;
                                            policy: string;
                                            seed: string;
                                            goal?: string;
                                            maxSteps?: number;
                                        }[];
                                    }
                                  | {
                                        /**
                            @constant
                            */
                                        kind: "branch";
                                        parentEpisodeId: string;
                                        branchStep: number;
                                        alternativeActionId: string;
                                        policy?: string;
                                        maxSteps?: number;
                                    };
                          }
                        | {
                              /**
                        @constant
                        */
                              schema: "autodev-playtest-launch-v1";
                              /**
                        @constant
                        */
                              mode: "autonomous-visual";
                              workspaceId: string;
                              requestId: string;
                              capabilityRevision: string;
                              targetId: string;
                              /**
                        @enum {string}
                        */
                              policyId: "smart-direct" | "onejev-local";
                              areasOfFocus: string | null;
                              limits: {
                                  episodeCount: number;
                                  maxStepsPerEpisode: number;
                                  wallTimeMs: number;
                                  smartRequestsPerEpisode: number;
                                  smartTokensPerEpisode: number;
                                  screenshotCountPerEpisode: number;
                                  artifactBytesPerEpisode: number;
                              };
                          }
                        | {
                              /**
                        @constant
                        */
                              schema: "autodev-playtest-launch-v1";
                              /**
                        @constant
                        */
                              mode: "scripted-regression";
                              workspaceId: string;
                              requestId: string;
                              capabilityRevision: string;
                              recipeId: string;
                              maxSteps: number;
                              wallTimeMs: number;
                          };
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
                        data: {
                            batchId: string;
                            assignmentCount: number;
                            readonly assignmentIds: string[];
                            readonly sessions: {
                                assignmentId: string;
                                episodeId: string;
                            }[];
                            createdAt: string;
                            /**
                            @enum {string}
                            */
                            status: "running" | "persisting" | "completed" | "failed" | "cancelled" | "truncated";
                        } & {
                            [key: string]: unknown;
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
    postPlaytestingActiveRuns: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": {
                    workspaceId?: string;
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
                        data: components["schemas"]["IncurOutput_postPlaytestingActiveRuns"];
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
    postPlaytestingLookupRequest: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    requestId: string;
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
                        data: {
                            requestId: string;
                            /**
                            @enum {string}
                            */
                            state: "not-found" | "expired" | "pending" | "accepted";
                            batchId: string | null;
                            assignmentCount: number | null;
                            readonly assignmentIds: string[];
                            readonly sessions: {
                                assignmentId: string;
                                episodeId: string;
                            }[];
                            createdAt: string | null;
                            status: ("running" | "persisting" | "completed" | "failed" | "cancelled" | "truncated") | null;
                        } & {
                            [key: string]: unknown;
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
    postPlaytestingWait: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    batchId: string;
                    /**
                    @default 0
                    */
                    waitMs?: number;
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
                        data: components["schemas"]["IncurOutput_postPlaytestingWait"];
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
    postPlaytestingCancel: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    batchId: string;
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
                        data: {
                            batchId: string;
                            cancellationRequested: boolean;
                        } & {
                            [key: string]: unknown;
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
    getPlaytestingListEpisodes: {
        parameters: {
            query?: {
                workspaceId?: string;
                q?: string;
                batchId?: string;
                buildSha?: string;
                scenario?: string;
                policy?: string;
                cohort?: string;
                status?: "assigned" | "started" | "completed" | "crashed" | "infrastructure-failed" | "cancelled" | "budget-truncated";
                gameOutcome?: "win" | "loss" | "dnf" | "other" | "unknown";
                reviewStatus?: "reviewed" | "unreviewed";
                startedAtFrom?: string;
                startedAtTo?: string;
                cursor?: string;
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
                        readonly data: {
                            /**
                            @constant
                            */
                            schema: "autodev-control-playtesting-page-v1";
                            workspaceId: string;
                            /**
                            @constant
                            */
                            resource: "episodes";
                            /**
                            @constant
                            */
                            readOnly: true;
                            readonly page: {
                                readonly rows: unknown[];
                                total: number;
                                nextCursor: string | null;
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
    getPlaytestingReadEpisode: {
        parameters: {
            query: {
                episodeId: string;
                workspaceId?: string;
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
                            episode: {
                                schema: string;
                                episodeId: string;
                                revision: number;
                                batchId: string;
                                assignmentId: string | null;
                                branchLineage: {
                                    parentEpisodeId: string;
                                    parentEpisodeRevision: number;
                                    parentBatchId: string;
                                    branchStep: number;
                                    parentTrace: {
                                        artifactId: string;
                                        sha256: string;
                                        bytes: number;
                                        mediaType: string;
                                        revision?: number;
                                    };
                                    parentCheckpoint: {
                                        stateHash: string;
                                        rngCheckpoint: {
                                            algorithm: string;
                                            version: string;
                                            stateHash: string | null;
                                            reproducible: boolean;
                                        };
                                    };
                                    alternativeActionId: string;
                                    /**
                                    @constant
                                    */
                                    rngPolicy: "same-stream";
                                    rngPolicyVersion: string;
                                    replayTransitionHash: string;
                                    snapshotArtifact: {
                                        artifactId: string;
                                        sha256: string;
                                        bytes: number;
                                        mediaType: string;
                                        revision?: number;
                                    } | null;
                                    snapshotIntegrityHash: string;
                                    forkStateHash: string;
                                    forkRngCheckpoint: {
                                        algorithm: string;
                                        version: string;
                                        stateHash: string | null;
                                        reproducible: boolean;
                                    };
                                    continuationPolicyId: string;
                                    continuationPolicyVersion: string;
                                } | null;
                                executionProvenance: {
                                    mode: string;
                                };
                                playerDebrief:
                                    | {
                                          /**
                                    @constant
                                    */
                                          schema: "autodev-playtest-player-debrief-v1";
                                          /**
                                    @constant
                                    */
                                          status: "absent";
                                          /**
                                    @constant
                                    */
                                          reason: "legacy-no-report";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          schema: "autodev-playtest-player-debrief-v1";
                                          /**
                                    @constant
                                    */
                                          status: "pending";
                                          /**
                                    @constant
                                    */
                                          reason: "episode-in-progress";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          schema: "autodev-playtest-player-debrief-v1";
                                          /**
                                    @constant
                                    */
                                          status: "not-applicable";
                                          /**
                                    @constant
                                    */
                                          reason: "non-reflective-policy";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          schema: "autodev-playtest-player-debrief-v1";
                                          /**
                                    @constant
                                    */
                                          status: "unavailable";
                                          /**
                                    @enum {string}
                                    */
                                          reason: "player-report-not-authored" | "model-response-invalid" | "interrupted-before-checkpoint";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          schema: "autodev-playtest-player-debrief-v1";
                                          /**
                                    @constant
                                    */
                                          status: "partial";
                                          /**
                                    @enum {string}
                                    */
                                          reason: "checkpoint-only" | "episode-interrupted" | "budget-truncated" | "action-refused";
                                          source: {
                                              /**
                                        @enum {string}
                                        */
                                              authorRole: "player" | "supervising-director";
                                              /**
                                        @constant
                                        */
                                              policyId: "smart-direct";
                                              policyVersion: string;
                                              modelId: string;
                                              modelVersion: string | null;
                                          };
                                          checkpoint: {
                                              /**
                                        @constant
                                        */
                                              schema: "autodev-playtest-player-checkpoint-v1";
                                              intention: string;
                                              predictedVisibleEffect: string;
                                              evidence: {
                                                  /**
                                            @constant
                                            */
                                                  kind: "frame";
                                                  id: string;
                                                  step: number;
                                                  frameIndex: number;
                                              };
                                          };
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          schema: "autodev-playtest-player-debrief-v1";
                                          /**
                                    @constant
                                    */
                                          status: "complete";
                                          source: {
                                              /**
                                        @enum {string}
                                        */
                                              authorRole: "player" | "supervising-director";
                                              /**
                                        @constant
                                        */
                                              policyId: "smart-direct";
                                              policyVersion: string;
                                              modelId: string;
                                              modelVersion: string | null;
                                          };
                                          focusInterpretation: {
                                              /**
                                        @constant
                                        */
                                              schema: "autodev-playtest-focus-interpretation-v1";
                                              requestedFocus: string | null;
                                              objective: string | null;
                                              readonly inScope: string[];
                                              readonly forbiddenScope: string[];
                                              readonly stopCriteria: string[];
                                              /**
                                        @enum {string}
                                        */
                                              outcome: "achieved" | "partial" | "blocked" | "unattempted" | "unknown";
                                              /**
                                        @constant
                                        */
                                              assessmentSource: "smart-direct-self-report";
                                              readonly evidence: {
                                                  /**
                                            @constant
                                            */
                                                  kind: "frame";
                                                  id: string;
                                                  step: number;
                                                  frameIndex: number;
                                              }[];
                                          };
                                          summary: string;
                                      };
                                identity: {
                                    workspaceId: string;
                                };
                                scenarioFamily: string | null;
                                policyCohort: string | null;
                                strategy: string;
                                /**
                                @enum {string}
                                */
                                status: "assigned" | "started" | "completed" | "crashed" | "infrastructure-failed" | "cancelled" | "budget-truncated";
                                termination: {
                                    /**
                                    @enum {string}
                                    */
                                    reason:
                                        | "game-terminal"
                                        | "step-limit"
                                        | "usage-budget"
                                        | "loop-guard"
                                        | "cancelled"
                                        | "approval-revoked"
                                        | "action-refused"
                                        | "no-progress"
                                        | "runtime-failure"
                                        | "unknown";
                                    step: number | null;
                                };
                                /**
                                @enum {string}
                                */
                                outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                outcomeMetrics: {
                                    [key: string]: number | null;
                                };
                                completionCounts: {
                                    assigned: number;
                                    started: number;
                                    completed: number;
                                    crashed: number;
                                    infrastructureFailed: number;
                                    cancelled: number;
                                    budgetTruncated: number;
                                    reviewed: number;
                                    eligible: number;
                                };
                                /**
                                @enum {string}
                                */
                                replayStatus: "verified" | "trace-replayable" | "non-reproducible" | "unavailable" | "invalid";
                                trace: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                } | null;
                                readonly frames: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                                readonly highlightClips?: {
                                    id: string;
                                    /**
                                    @constant
                                    */
                                    mediaType: "image/gif";
                                    sha256: string;
                                    bytes: number;
                                    title: string;
                                    /**
                                    @enum {string}
                                    */
                                    reason: "anomaly-or-termination" | "event-sequence" | "progress-milestone" | "session-summary";
                                    startStep: number;
                                    endStep: number;
                                    frameCount: number;
                                    durationMs: number;
                                    readonly frameIds: string[];
                                }[];
                                stepCount: number;
                                readonly metrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    coverage: number;
                                    unit: string;
                                    estimate: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    independentUnits: number;
                                    provenance: {
                                        workspaceId: string;
                                        buildSha?: string;
                                        evaluatorHash?: string;
                                        rubricHash?: string;
                                        measurementVersion: string;
                                        instrumentVersion?: string;
                                        generatedAt: string;
                                    };
                                    notes: string;
                                }[];
                                readonly findingIds: string[];
                                assignedAt: string;
                                startedAt: string | null;
                                completedAt: string | null;
                                simulationWallMs: number | null;
                                logicalTicks: number | null;
                                policyInferenceMs: number | null;
                                nativeDurationMs: number | null;
                                /**
                                @enum {string}
                                */
                                completeness: "complete" | "partial" | "unknown";
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                            };
                            review: {
                                /**
                                @constant
                                */
                                schema: "autodev-playtest-session-review-v6";
                                reviewId: string;
                                version: number;
                                episodeId: string;
                                supersedes: string | null;
                                evidencePacket: {
                                    packetId: string;
                                    artifact: {
                                        artifactId: string;
                                        sha256: string;
                                        bytes: number;
                                        mediaType: string;
                                        revision?: number;
                                    };
                                } | null;
                                /**
                                @constant
                                */
                                authorRole: "playtest-analyst";
                                authorId: string;
                                rubricHash: string;
                                measurementVersion: string;
                                provenance: {
                                    workspaceId: string;
                                    buildSha?: string;
                                    evaluatorHash?: string;
                                    rubricHash?: string;
                                    measurementVersion: string;
                                    instrumentVersion?: string;
                                    generatedAt: string;
                                };
                                chronologicalSummary: string;
                                readonly authoritativeMetrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    coverage: number;
                                    unit: string;
                                    estimate: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    independentUnits: number;
                                    provenance: {
                                        workspaceId: string;
                                        buildSha?: string;
                                        evaluatorHash?: string;
                                        rubricHash?: string;
                                        measurementVersion: string;
                                        instrumentVersion?: string;
                                        generatedAt: string;
                                    };
                                    notes: string;
                                }[];
                                readonly observations: {
                                    text: string;
                                    readonly evidenceRefs: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                }[];
                                readonly interpretations: {
                                    text: string;
                                    readonly evidenceRefs: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                }[];
                                readonly anchors: {
                                    dimensionId: string;
                                    version: number;
                                    /**
                                    @enum {string}
                                    */
                                    unit: "decision" | "episode" | "cohort";
                                    score: 0 | 1 | 2 | 3 | 4 | null;
                                    rationale: string;
                                    counterexampleId?: string;
                                    readonly evidenceChecklist: string[];
                                    readonly evidenceRefs: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                    independentUnits: number | null;
                                    eligibleOpportunities: number | null;
                                    /**
                                    @enum {string}
                                    */
                                    insufficientReason?:
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked";
                                }[];
                                readonly alternativeExplanations: string[];
                                reportCompleteness: {
                                    crossSessionContext:
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "available";
                                              readonly evidenceRefs: {
                                                  /**
                                            @enum {string}
                                            */
                                                  kind:
                                                      | "episode"
                                                      | "event"
                                                      | "frame"
                                                      | "replay-segment"
                                                      | "review"
                                                      | "finding"
                                                      | "comparison"
                                                      | "policy-validity";
                                                  id: string;
                                                  step?: number;
                                                  revision?: number;
                                                  frameIndex?: number;
                                                  phaseId?: string;
                                              }[];
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "unavailable";
                                              reason: string;
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "not-recorded";
                                              reason: string;
                                          };
                                    alternatives:
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "provided";
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "none-identified";
                                              reason: string;
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "not-recorded";
                                              reason: string;
                                          };
                                    experiments:
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "proposed";
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "none-recommended";
                                              reason: string;
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "not-recorded";
                                              reason: string;
                                          };
                                    followUp:
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "proposed";
                                              text: string;
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "none";
                                              reason: string;
                                          }
                                        | {
                                              /**
                                        @constant
                                        */
                                              status: "not-recorded";
                                              reason: string;
                                          };
                                };
                                readonly experiments: {
                                    hypothesis: string;
                                    falsifier: string;
                                    metricId: string;
                                    readonly controls: string[];
                                    budget: string;
                                }[];
                                /**
                                @enum {string}
                                */
                                status: "verified" | "corroborated" | "hypothesis" | "not observed";
                                readonly findings: {
                                    identity: {
                                        /**
                                        @constant
                                        */
                                        identitySchema: "autodev-playtest-finding-identity-v1";
                                        workspaceId: string;
                                        mechanicKey: string;
                                        failureSignature: {
                                            readonly events: string[];
                                            action: string | null;
                                            witness: string;
                                        };
                                        scope: {
                                            scenarioFamily: string;
                                            phase: string | null;
                                            modality: ("headless" | "browser" | "native-visual" | "human-post-play") | null;
                                        };
                                    };
                                    fingerprint: string;
                                    findingId: string;
                                    version: number;
                                    title: string;
                                    description: string;
                                    /**
                                    @enum {string}
                                    */
                                    severity: "catastrophic" | "major" | "minor" | "informational";
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                                    /**
                                    @enum {string}
                                    */
                                    verificationStage:
                                        | "not-yet-validated"
                                        | "fixed-on-reproduced-case"
                                        | "sustained-improvement"
                                        | "regressed-elsewhere"
                                        | "insufficient-evidence";
                                    /**
                                    @enum {string}
                                    */
                                    evidenceStatus: "verified" | "corroborated" | "hypothesis" | "not observed";
                                    affectedEpisodes: number | null;
                                    totalEligibleEpisodes: number | null;
                                    affectedOpportunities: number | null;
                                    totalEligibleOpportunities: number | null;
                                    readonly affectedCohorts: string[];
                                    readonly evidenceRefs: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                    readonly experimentIds: string[];
                                    readonly issueRefs: string[];
                                    lastVerifiedBuild: string | null;
                                    nextReviewAt: string | null;
                                }[];
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                                createdAt: string;
                                notes: string;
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
    getPlaytestingReadWindow: {
        parameters: {
            query: {
                episodeId: string;
                artifactId: string;
                fromStep: number;
                toStep: number;
                maxBytes?: number;
                workspaceId?: string;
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
                            artifactId: string;
                            sourceSha256: string;
                            contentSha256: string;
                            bytes: number;
                            fromStep: number;
                            toStep: number;
                            lineCount: number;
                            bytesBase64: string;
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
    postPlaytestingMetrics: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    episodeId?: string;
                    batchId?: string;
                    cursor?: string;
                    /**
                    @default 50
                    */
                    limit?: number;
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
                                  episodeId: string;
                                  /**
                            @enum {string}
                            */
                                  outcome: "win" | "loss" | "dnf" | "other" | "unknown";
                                  readonly numericResults: {
                                      metricId: string;
                                      metricVersion: string | number;
                                      phaseId: string | null;
                                      numerator: number;
                                      denominator: number;
                                      opportunityCount: number | null;
                                      coverage: number;
                                      unit: string;
                                      estimate: number | null;
                                      missing: number;
                                      readonly missingReasons: (
                                          | "no-consent"
                                          | "withdrawn"
                                          | "missing-ENJ"
                                          | "missing-before-action-probe"
                                          | "missing-feedback"
                                          | "missing-action-or-revision-events"
                                          | "stochastic-outcome-without-probability-target"
                                          | "fork-unsupported"
                                          | "partial-alternatives"
                                          | "reward-or-continuation-contract-mismatch"
                                          | "unsupported-evaluator"
                                          | "unsupported-modality"
                                          | "wrong-instrument"
                                          | "outside-window"
                                          | "unobserved"
                                          | "infrastructure-failed"
                                          | "budget-truncated"
                                          | "cancelled"
                                          | "revoked"
                                      )[];
                                      independentUnits: number;
                                      provenance: {
                                          workspaceId: string;
                                          buildSha?: string;
                                          evaluatorHash?: string;
                                          rubricHash?: string;
                                          measurementVersion: string;
                                          instrumentVersion?: string;
                                          generatedAt: string;
                                      };
                                      notes: string;
                                  }[];
                              }
                            | {
                                  /**
                            @constant
                            */
                                  kind: "per-episode-metrics";
                                  batchId: string;
                                  readonly rows: {
                                      episodeId: string;
                                      readonly metrics: {
                                          metricId: string;
                                          metricVersion: string | number;
                                          phaseId: string | null;
                                          numerator: number;
                                          denominator: number;
                                          opportunityCount: number | null;
                                          coverage: number;
                                          unit: string;
                                          estimate: number | null;
                                          missing: number;
                                          readonly missingReasons: (
                                              | "no-consent"
                                              | "withdrawn"
                                              | "missing-ENJ"
                                              | "missing-before-action-probe"
                                              | "missing-feedback"
                                              | "missing-action-or-revision-events"
                                              | "stochastic-outcome-without-probability-target"
                                              | "fork-unsupported"
                                              | "partial-alternatives"
                                              | "reward-or-continuation-contract-mismatch"
                                              | "unsupported-evaluator"
                                              | "unsupported-modality"
                                              | "wrong-instrument"
                                              | "outside-window"
                                              | "unobserved"
                                              | "infrastructure-failed"
                                              | "budget-truncated"
                                              | "cancelled"
                                              | "revoked"
                                          )[];
                                          independentUnits: number;
                                          provenance: {
                                              workspaceId: string;
                                              buildSha?: string;
                                              evaluatorHash?: string;
                                              rubricHash?: string;
                                              measurementVersion: string;
                                              instrumentVersion?: string;
                                              generatedAt: string;
                                          };
                                          notes: string;
                                      }[];
                                  }[];
                                  total: number;
                                  nextCursor: string | null;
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
    postPlaytestingCompare: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    benchmarkId: string;
                    experimentId: string;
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
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-playtest-comparison-v2";
                            comparisonId: string;
                            version: number;
                            benchmarkId: string;
                            experimentId: string | null;
                            baseline: {
                                id: string;
                                version: string | number;
                            };
                            candidate: {
                                id: string;
                                version: string | number;
                            };
                            /**
                            @enum {string}
                            */
                            freezeStatus: "frozen" | "spent" | "not-comparable";
                            pairing: {
                                /**
                                @enum {string}
                                */
                                mode:
                                    | "distribution-matched"
                                    | "not-comparable"
                                    | "observational"
                                    | "paired-counterfactual"
                                    | "paired-initial-condition";
                                pairMap: {
                                    [key: string]: string;
                                };
                                allocationPlanHash: string | null;
                                rngAlgorithm: string | null;
                                rngStreamVersion: string | null;
                                readonly couplingDiagnostics: string[];
                                readonly exclusions: string[];
                            };
                            readonly sourceFindingIds: string[];
                            readonly episodeRefs: {
                                /**
                                @enum {string}
                                */
                                kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                id: string;
                                step?: number;
                                revision?: number;
                                frameIndex?: number;
                                phaseId?: string;
                            }[];
                            measurementVersion: string;
                            readonly metrics: {
                                metricId: string;
                                metricVersion: string | number;
                                /**
                                @enum {string}
                                */
                                compatibility:
                                    | "paired-initial-condition"
                                    | "paired-counterfactual"
                                    | "distribution-matched"
                                    | "observational"
                                    | "not-comparable";
                                meaningfulMargin: number | null;
                                guardrailMargin: number | null;
                                orientedBenefitDelta: number | null;
                                /**
                                @enum {string}
                                */
                                classification:
                                    "improved" | "regressed" | "no-material-change" | "inconclusive" | "not-comparable" | "breach" | "uncertain";
                                baseline: {
                                    /**
                                    @enum {string}
                                    */
                                    arm: "baseline" | "candidate";
                                    assigned: number;
                                    eligible: number;
                                    missing: number;
                                    independentUnits: number;
                                    exposure: number;
                                    estimate: number | null;
                                    rawDelta: number | null;
                                    interval: {
                                        lower: number;
                                        upper: number;
                                        method: string;
                                        libraryVersion: string;
                                        confidenceLevel: number;
                                        resamples: number | null;
                                        seed: string | null;
                                    } | null;
                                };
                                candidate: {
                                    /**
                                    @enum {string}
                                    */
                                    arm: "baseline" | "candidate";
                                    assigned: number;
                                    eligible: number;
                                    missing: number;
                                    independentUnits: number;
                                    exposure: number;
                                    estimate: number | null;
                                    rawDelta: number | null;
                                    interval: {
                                        lower: number;
                                        upper: number;
                                        method: string;
                                        libraryVersion: string;
                                        confidenceLevel: number;
                                        resamples: number | null;
                                        seed: string | null;
                                    } | null;
                                };
                                interval: {
                                    lower: number;
                                    upper: number;
                                    method: string;
                                    libraryVersion: string;
                                    confidenceLevel: number;
                                    resamples: number | null;
                                    seed: string | null;
                                } | null;
                                sourceSemantics: {
                                    baseline: {
                                        metricId: string;
                                        metricVersion: string | number;
                                        /**
                                        @enum {string}
                                        */
                                        source: "deterministic" | "critic" | "human";
                                        quantityHash: string;
                                        sourceHash: string;
                                        modality: string;
                                        independentUnit: string;
                                    };
                                    candidate: {
                                        metricId: string;
                                        metricVersion: string | number;
                                        /**
                                        @enum {string}
                                        */
                                        source: "deterministic" | "critic" | "human";
                                        quantityHash: string;
                                        sourceHash: string;
                                        modality: string;
                                        independentUnit: string;
                                    };
                                } | null;
                                /**
                                @enum {string}
                                */
                                guardrailStatus: "passed" | "breached" | "uncertain" | "not-applicable";
                                notes: string;
                            }[];
                            /**
                            @enum {string}
                            */
                            decision:
                                | "denied"
                                | "eligible-for-owner-promotion"
                                | "hold-inconclusive"
                                | "hold-not-comparable"
                                | "hold-regression"
                                | "owner-decided";
                            ownerDecisionAt: string | null;
                            ownerDecisionReason: string | null;
                            ownerDecisionBy: string | null;
                            ownerDisposition: ("promote" | "hold" | "not-recorded") | null;
                            humanPreference: {
                                /**
                                @enum {string}
                                */
                                answer: "A" | "B" | "tie" | "unable-to-judge" | "not-collected";
                                interval: {
                                    lower: number;
                                    upper: number;
                                    method: string;
                                    libraryVersion: string;
                                    confidenceLevel: number;
                                    resamples: number | null;
                                    seed: string | null;
                                } | null;
                            };
                            provenance: {
                                workspaceId: string;
                                measurementVersion: string;
                                generatedAt: string;
                            };
                            notes: string;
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
    postPlaytestingDecideComparison: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    comparisonId: string;
                    expectedVersion: number;
                    /**
                    @enum {string}
                    */
                    disposition: "promote" | "hold";
                    reason: string;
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
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-playtest-comparison-v2";
                            comparisonId: string;
                            version: number;
                            benchmarkId: string;
                            experimentId: string | null;
                            baseline: {
                                id: string;
                                version: string | number;
                            };
                            candidate: {
                                id: string;
                                version: string | number;
                            };
                            /**
                            @enum {string}
                            */
                            freezeStatus: "frozen" | "spent" | "not-comparable";
                            pairing: {
                                /**
                                @enum {string}
                                */
                                mode:
                                    | "distribution-matched"
                                    | "not-comparable"
                                    | "observational"
                                    | "paired-counterfactual"
                                    | "paired-initial-condition";
                                pairMap: {
                                    [key: string]: string;
                                };
                                allocationPlanHash: string | null;
                                rngAlgorithm: string | null;
                                rngStreamVersion: string | null;
                                readonly couplingDiagnostics: string[];
                                readonly exclusions: string[];
                            };
                            readonly sourceFindingIds: string[];
                            readonly episodeRefs: {
                                /**
                                @enum {string}
                                */
                                kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                id: string;
                                step?: number;
                                revision?: number;
                                frameIndex?: number;
                                phaseId?: string;
                            }[];
                            measurementVersion: string;
                            readonly metrics: {
                                metricId: string;
                                metricVersion: string | number;
                                /**
                                @enum {string}
                                */
                                compatibility:
                                    | "paired-initial-condition"
                                    | "paired-counterfactual"
                                    | "distribution-matched"
                                    | "observational"
                                    | "not-comparable";
                                meaningfulMargin: number | null;
                                guardrailMargin: number | null;
                                orientedBenefitDelta: number | null;
                                /**
                                @enum {string}
                                */
                                classification:
                                    "improved" | "regressed" | "no-material-change" | "inconclusive" | "not-comparable" | "breach" | "uncertain";
                                baseline: {
                                    /**
                                    @enum {string}
                                    */
                                    arm: "baseline" | "candidate";
                                    assigned: number;
                                    eligible: number;
                                    missing: number;
                                    independentUnits: number;
                                    exposure: number;
                                    estimate: number | null;
                                    rawDelta: number | null;
                                    interval: {
                                        lower: number;
                                        upper: number;
                                        method: string;
                                        libraryVersion: string;
                                        confidenceLevel: number;
                                        resamples: number | null;
                                        seed: string | null;
                                    } | null;
                                };
                                candidate: {
                                    /**
                                    @enum {string}
                                    */
                                    arm: "baseline" | "candidate";
                                    assigned: number;
                                    eligible: number;
                                    missing: number;
                                    independentUnits: number;
                                    exposure: number;
                                    estimate: number | null;
                                    rawDelta: number | null;
                                    interval: {
                                        lower: number;
                                        upper: number;
                                        method: string;
                                        libraryVersion: string;
                                        confidenceLevel: number;
                                        resamples: number | null;
                                        seed: string | null;
                                    } | null;
                                };
                                interval: {
                                    lower: number;
                                    upper: number;
                                    method: string;
                                    libraryVersion: string;
                                    confidenceLevel: number;
                                    resamples: number | null;
                                    seed: string | null;
                                } | null;
                                sourceSemantics: {
                                    baseline: {
                                        metricId: string;
                                        metricVersion: string | number;
                                        /**
                                        @enum {string}
                                        */
                                        source: "deterministic" | "critic" | "human";
                                        quantityHash: string;
                                        sourceHash: string;
                                        modality: string;
                                        independentUnit: string;
                                    };
                                    candidate: {
                                        metricId: string;
                                        metricVersion: string | number;
                                        /**
                                        @enum {string}
                                        */
                                        source: "deterministic" | "critic" | "human";
                                        quantityHash: string;
                                        sourceHash: string;
                                        modality: string;
                                        independentUnit: string;
                                    };
                                } | null;
                                /**
                                @enum {string}
                                */
                                guardrailStatus: "passed" | "breached" | "uncertain" | "not-applicable";
                                notes: string;
                            }[];
                            /**
                            @enum {string}
                            */
                            decision:
                                | "denied"
                                | "eligible-for-owner-promotion"
                                | "hold-inconclusive"
                                | "hold-not-comparable"
                                | "hold-regression"
                                | "owner-decided";
                            ownerDecisionAt: string | null;
                            ownerDecisionReason: string | null;
                            ownerDecisionBy: string | null;
                            ownerDisposition: ("promote" | "hold" | "not-recorded") | null;
                            humanPreference: {
                                /**
                                @enum {string}
                                */
                                answer: "A" | "B" | "tie" | "unable-to-judge" | "not-collected";
                                interval: {
                                    lower: number;
                                    upper: number;
                                    method: string;
                                    libraryVersion: string;
                                    confidenceLevel: number;
                                    resamples: number | null;
                                    seed: string | null;
                                } | null;
                            };
                            provenance: {
                                workspaceId: string;
                                measurementVersion: string;
                                generatedAt: string;
                            };
                            notes: string;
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
    postPlaytestingPrepareReview: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    episodeId: string;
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
                        data: components["schemas"]["IncurOutput_postPlaytestingPrepareReview"];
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
    postPlaytestingPrepareCrossSessionReview: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    episodeIds: string[];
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
                        data: components["schemas"]["IncurOutput_postPlaytestingPrepareCrossSessionReview"];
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
    postPlaytestingSubmitDiscoveryReview: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    episodeId: string;
                    packetId: string;
                    packetArtifactId: string;
                    packetSha256: string;
                    chronologicalSummary: string;
                    observations: {
                        hypothesisId: string;
                        /**
                        @enum {string}
                        */
                        status: "hypothesis" | "not-observed";
                        text: string;
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
                    interpretations: {
                        hypothesisId: string;
                        /**
                        @enum {string}
                        */
                        status: "hypothesis" | "not-observed";
                        text: string;
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
                    alternativeExplanations: {
                        hypothesisId: string;
                        /**
                        @enum {string}
                        */
                        status: "hypothesis" | "not-observed";
                        text: string;
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
                    experiments: {
                        hypothesis: string;
                        falsifier: string;
                        controls: string[];
                        budget: string;
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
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
                        data: components["schemas"]["IncurOutput_postPlaytestingSubmitDiscoveryReview"];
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
    postPlaytestingSubmitReview: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    episodeId: string;
                    packetId: string;
                    packetArtifactId: string;
                    packetSha256: string;
                    chronologicalSummary: string;
                    /**
                    @enum {string}
                    */
                    status: "hypothesis" | "not observed";
                    evidenceRefs: {
                        /**
                        @enum {string}
                        */
                        kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                        id: string;
                        step?: number;
                        revision?: number;
                        frameIndex?: number;
                        phaseId?: string;
                    }[];
                    observations: {
                        text: string;
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
                    interpretations: {
                        text: string;
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
                    /**
                    @default []
                    */
                    dimensionEvidence?: {
                        dimensionId: string;
                        rationale: string;
                        /**
                        @default []
                        */
                        evidenceRefs?: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                        counterexampleId?: string;
                    }[];
                    alternativeExplanations: string[];
                    reportCompleteness: {
                        crossSessionContext:
                            | {
                                  /**
                            @constant
                            */
                                  status: "available";
                                  evidenceRefs: {
                                      /**
                                @enum {string}
                                */
                                      kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                                      id: string;
                                      step?: number;
                                      revision?: number;
                                      frameIndex?: number;
                                      phaseId?: string;
                                  }[];
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "unavailable";
                                  reason: string;
                              };
                        alternatives:
                            | {
                                  /**
                            @constant
                            */
                                  status: "provided";
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "none-identified";
                                  reason: string;
                              };
                        experiments:
                            | {
                                  /**
                            @constant
                            */
                                  status: "proposed";
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "none-recommended";
                                  reason: string;
                              };
                        followUp:
                            | {
                                  /**
                            @constant
                            */
                                  status: "proposed";
                                  text: string;
                              }
                            | {
                                  /**
                            @constant
                            */
                                  status: "none";
                                  reason: string;
                              };
                    };
                    experiments: {
                        hypothesis: string;
                        falsifier: string;
                        metricId: string;
                        controls: string[];
                        budget: string;
                    }[];
                    /**
                    @default []
                    */
                    findings?: {
                        identity: {
                            mechanicKey: string;
                            failureSignature: {
                                action?: string | null;
                                witness: string;
                            };
                        };
                        title: string;
                        description: string;
                        /**
                        @constant
                        */
                        evidenceStatus: "hypothesis";
                        evidenceRefs: {
                            /**
                            @enum {string}
                            */
                            kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                            id: string;
                            step?: number;
                            revision?: number;
                            frameIndex?: number;
                            phaseId?: string;
                        }[];
                    }[];
                    rubricHash: string;
                    notes?: string;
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
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-playtest-session-review-v6";
                            reviewId: string;
                            version: number;
                            episodeId: string;
                            supersedes: string | null;
                            evidencePacket: {
                                packetId: string;
                                artifact: {
                                    artifactId: string;
                                    sha256: string;
                                    bytes: number;
                                    mediaType: string;
                                    revision?: number;
                                };
                            } | null;
                            /**
                            @constant
                            */
                            authorRole: "playtest-analyst";
                            authorId: string;
                            rubricHash: string;
                            measurementVersion: string;
                            provenance: {
                                workspaceId: string;
                                buildSha?: string;
                                evaluatorHash?: string;
                                rubricHash?: string;
                                measurementVersion: string;
                                instrumentVersion?: string;
                                generatedAt: string;
                            };
                            chronologicalSummary: string;
                            readonly authoritativeMetrics: {
                                metricId: string;
                                metricVersion: string | number;
                                phaseId: string | null;
                                numerator: number;
                                denominator: number;
                                opportunityCount: number | null;
                                coverage: number;
                                unit: string;
                                estimate: number | null;
                                missing: number;
                                readonly missingReasons: (
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked"
                                )[];
                                independentUnits: number;
                                provenance: {
                                    workspaceId: string;
                                    buildSha?: string;
                                    evaluatorHash?: string;
                                    rubricHash?: string;
                                    measurementVersion: string;
                                    instrumentVersion?: string;
                                    generatedAt: string;
                                };
                                notes: string;
                            }[];
                            readonly observations: {
                                text: string;
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                            }[];
                            readonly interpretations: {
                                text: string;
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                            }[];
                            readonly anchors: {
                                dimensionId: string;
                                version: number;
                                /**
                                @enum {string}
                                */
                                unit: "decision" | "episode" | "cohort";
                                score: 0 | 1 | 2 | 3 | 4 | null;
                                rationale: string;
                                counterexampleId?: string;
                                readonly evidenceChecklist: string[];
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                                independentUnits: number | null;
                                eligibleOpportunities: number | null;
                                /**
                                @enum {string}
                                */
                                insufficientReason?:
                                    | "no-consent"
                                    | "withdrawn"
                                    | "missing-ENJ"
                                    | "missing-before-action-probe"
                                    | "missing-feedback"
                                    | "missing-action-or-revision-events"
                                    | "stochastic-outcome-without-probability-target"
                                    | "fork-unsupported"
                                    | "partial-alternatives"
                                    | "reward-or-continuation-contract-mismatch"
                                    | "unsupported-evaluator"
                                    | "unsupported-modality"
                                    | "wrong-instrument"
                                    | "outside-window"
                                    | "unobserved"
                                    | "infrastructure-failed"
                                    | "budget-truncated"
                                    | "cancelled"
                                    | "revoked";
                            }[];
                            readonly alternativeExplanations: string[];
                            reportCompleteness: {
                                crossSessionContext:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "available";
                                          readonly evidenceRefs: {
                                              /**
                                        @enum {string}
                                        */
                                              kind:
                                                  | "episode"
                                                  | "event"
                                                  | "frame"
                                                  | "replay-segment"
                                                  | "review"
                                                  | "finding"
                                                  | "comparison"
                                                  | "policy-validity";
                                              id: string;
                                              step?: number;
                                              revision?: number;
                                              frameIndex?: number;
                                              phaseId?: string;
                                          }[];
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "unavailable";
                                          reason: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "not-recorded";
                                          reason: string;
                                      };
                                alternatives:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "provided";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "none-identified";
                                          reason: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "not-recorded";
                                          reason: string;
                                      };
                                experiments:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "proposed";
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "none-recommended";
                                          reason: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "not-recorded";
                                          reason: string;
                                      };
                                followUp:
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "proposed";
                                          text: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "none";
                                          reason: string;
                                      }
                                    | {
                                          /**
                                    @constant
                                    */
                                          status: "not-recorded";
                                          reason: string;
                                      };
                            };
                            readonly experiments: {
                                hypothesis: string;
                                falsifier: string;
                                metricId: string;
                                readonly controls: string[];
                                budget: string;
                            }[];
                            /**
                            @enum {string}
                            */
                            status: "verified" | "corroborated" | "hypothesis" | "not observed";
                            readonly findings: {
                                identity: {
                                    /**
                                    @constant
                                    */
                                    identitySchema: "autodev-playtest-finding-identity-v1";
                                    workspaceId: string;
                                    mechanicKey: string;
                                    failureSignature: {
                                        readonly events: string[];
                                        action: string | null;
                                        witness: string;
                                    };
                                    scope: {
                                        scenarioFamily: string;
                                        phase: string | null;
                                        modality: ("headless" | "browser" | "native-visual" | "human-post-play") | null;
                                    };
                                };
                                fingerprint: string;
                                findingId: string;
                                version: number;
                                title: string;
                                description: string;
                                /**
                                @enum {string}
                                */
                                severity: "catastrophic" | "major" | "minor" | "informational";
                                /**
                                @enum {string}
                                */
                                status: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                                /**
                                @enum {string}
                                */
                                verificationStage:
                                    | "not-yet-validated"
                                    | "fixed-on-reproduced-case"
                                    | "sustained-improvement"
                                    | "regressed-elsewhere"
                                    | "insufficient-evidence";
                                /**
                                @enum {string}
                                */
                                evidenceStatus: "verified" | "corroborated" | "hypothesis" | "not observed";
                                affectedEpisodes: number | null;
                                totalEligibleEpisodes: number | null;
                                affectedOpportunities: number | null;
                                totalEligibleOpportunities: number | null;
                                readonly affectedCohorts: string[];
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                                readonly experimentIds: string[];
                                readonly issueRefs: string[];
                                lastVerifiedBuild: string | null;
                                nextReviewAt: string | null;
                            }[];
                            readonly evidenceRefs: {
                                /**
                                @enum {string}
                                */
                                kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                id: string;
                                step?: number;
                                revision?: number;
                                frameIndex?: number;
                                phaseId?: string;
                            }[];
                            createdAt: string;
                            notes: string;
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
    postPlaytestingSubmitCrossSessionSynthesis: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    summary: string;
                    claims: {
                        /**
                        @enum {string}
                        */
                        kind: "pattern" | "counterexample" | "confounder";
                        text: string;
                        evidenceRefs: {
                            episodeId: string;
                            packetId: string;
                            locator: {
                                /**
                                @enum {string}
                                */
                                kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                                id: string;
                                step?: number;
                                revision?: number;
                                frameIndex?: number;
                                phaseId?: string;
                            };
                        }[];
                    }[];
                    experiments: {
                        hypothesis: string;
                        falsifier: string;
                        metricId: string;
                        controls: string[];
                        budget: string;
                        evidenceRefs: {
                            episodeId: string;
                            packetId: string;
                            locator: {
                                /**
                                @enum {string}
                                */
                                kind: "episode" | "event" | "frame" | "review" | "finding" | "comparison" | "replay-segment";
                                id: string;
                                step?: number;
                                revision?: number;
                                frameIndex?: number;
                                phaseId?: string;
                            };
                        }[];
                    }[];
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
                        data: {
                            /**
                            @constant
                            */
                            schema: "autodev-playtest-cross-session-synthesis-v2";
                            synthesisId: string;
                            /**
                            @constant
                            */
                            version: 1;
                            analysisId: string;
                            workspaceId: string;
                            /**
                            @constant
                            */
                            authorRole: "playtest-analyst";
                            authorId: string;
                            modelId: string | null;
                            modelRevision: string | null;
                            promptHash: string | null;
                            generatedAt: string;
                            /**
                            @constant
                            */
                            status: "hypothesis";
                            summary: string;
                            readonly contributors: {
                                episodeId: string;
                                batchId: string;
                                packetId: string;
                            }[];
                            readonly packetEligibleEpisodeIds: string[];
                            metricAggregation: {
                                /**
                                @constant
                                */
                                schema: "autodev-playtest-cross-session-metric-aggregation-v1";
                                workspaceId: string;
                                analysisId: string;
                                /**
                                @enum {string}
                                */
                                status: "available" | "partial" | "no-applicable-metrics" | "insufficient-packets" | "unavailable" | "not-recorded";
                                /**
                                @constant
                                */
                                method: "ratio-of-sums-within-identical-stratum-v1";
                                readonly sourcePackets: {
                                    episodeId: string;
                                    batchId: string;
                                    packetId: string;
                                }[];
                                readonly rows: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    phaseId: string | null;
                                    unit: string;
                                    /**
                                    @constant
                                    */
                                    aggregation: "ratio-of-sums-within-scenario";
                                    /**
                                    @enum {string}
                                    */
                                    aggregationWindow: "whole-episode" | "phase" | "session" | "response";
                                    /**
                                    @enum {string}
                                    */
                                    analysisUnit: "episode" | "decision" | "cohort" | "learner-identity" | "participant";
                                    buildSha: string;
                                    gameBuild: string;
                                    rubricHash: string;
                                    evaluatorHash: string;
                                    measurementVersion: string;
                                    scenarioId: string;
                                    scenarioFamily: string;
                                    policyId: string;
                                    policyVersion: string;
                                    cohort: string;
                                    /**
                                    @enum {string}
                                    */
                                    observationMode: "headless" | "browser" | "native-visual";
                                    readonly sourcePacketIndices: number[];
                                    sessionCount: number;
                                    numerator: number;
                                    denominator: number;
                                    opportunityCount: number | null;
                                    missing: number;
                                    readonly missingReasons: (
                                        | "no-consent"
                                        | "withdrawn"
                                        | "missing-ENJ"
                                        | "missing-before-action-probe"
                                        | "missing-feedback"
                                        | "missing-action-or-revision-events"
                                        | "stochastic-outcome-without-probability-target"
                                        | "fork-unsupported"
                                        | "partial-alternatives"
                                        | "reward-or-continuation-contract-mismatch"
                                        | "unsupported-evaluator"
                                        | "unsupported-modality"
                                        | "wrong-instrument"
                                        | "outside-window"
                                        | "unobserved"
                                        | "infrastructure-failed"
                                        | "budget-truncated"
                                        | "cancelled"
                                        | "revoked"
                                    )[];
                                    estimate: number | null;
                                    coverage: number | null;
                                    independentUnits: number | null;
                                }[];
                                readonly omittedMetrics: {
                                    metricId: string;
                                    metricVersion: string | number;
                                    /**
                                    @enum {string}
                                    */
                                    reason: "unsupported-aggregation" | "missing-frozen-semantics" | "not-recorded";
                                }[];
                                reason:
                                    | (
                                          | "fewer-than-two-packets"
                                          | "no-applicable-metric-rows"
                                          | "no-supported-aggregation"
                                          | "aggregation-result-exceeds-budget"
                                          | "historical-packet-predates-aggregation-semantics"
                                          | "historical-synthesis-predates-aggregation"
                                      )
                                    | null;
                            };
                            readonly claims: {
                                /**
                                @enum {string}
                                */
                                kind: "pattern" | "counterexample" | "confounder";
                                text: string;
                                readonly evidenceRefs: {
                                    episodeId: string;
                                    packetId: string;
                                    locator: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    };
                                }[];
                            }[];
                            readonly experiments: {
                                hypothesis: string;
                                falsifier: string;
                                metricId: string;
                                readonly controls: string[];
                                budget: string;
                                readonly evidenceRefs: {
                                    episodeId: string;
                                    packetId: string;
                                    locator: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    };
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
    postPlaytestingFindings: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    /**
                    @enum {string}
                    */
                    severity?: "catastrophic" | "major" | "minor" | "informational";
                    /**
                    @enum {string}
                    */
                    status?: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                    /**
                    @enum {string}
                    */
                    verificationStage?:
                        "not-yet-validated" | "fixed-on-reproduced-case" | "sustained-improvement" | "regressed-elsewhere" | "insufficient-evidence";
                    cursor?: string;
                    /**
                    @default 50
                    */
                    limit?: number;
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
                        data: {
                            readonly rows: {
                                identity: {
                                    /**
                                    @constant
                                    */
                                    identitySchema: "autodev-playtest-finding-identity-v1";
                                    workspaceId: string;
                                    mechanicKey: string;
                                    failureSignature: {
                                        readonly events: string[];
                                        action: string | null;
                                        witness: string;
                                    };
                                    scope: {
                                        scenarioFamily: string;
                                        phase: string | null;
                                        modality: ("headless" | "browser" | "native-visual" | "human-post-play") | null;
                                    };
                                };
                                fingerprint: string;
                                findingId: string;
                                version: number;
                                title: string;
                                description: string;
                                /**
                                @enum {string}
                                */
                                severity: "catastrophic" | "major" | "minor" | "informational";
                                /**
                                @enum {string}
                                */
                                status: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                                /**
                                @enum {string}
                                */
                                verificationStage:
                                    | "not-yet-validated"
                                    | "fixed-on-reproduced-case"
                                    | "sustained-improvement"
                                    | "regressed-elsewhere"
                                    | "insufficient-evidence";
                                /**
                                @enum {string}
                                */
                                evidenceStatus: "verified" | "corroborated" | "hypothesis" | "not observed";
                                affectedEpisodes: number | null;
                                totalEligibleEpisodes: number | null;
                                affectedOpportunities: number | null;
                                totalEligibleOpportunities: number | null;
                                readonly affectedCohorts: string[];
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                                readonly experimentIds: string[];
                                readonly issueRefs: string[];
                                lastVerifiedBuild: string | null;
                                nextReviewAt: string | null;
                            }[];
                            total: number;
                            nextCursor: string | null;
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
    postPlaytestingIssueDrafts: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    /**
                    @enum {string}
                    */
                    severity?: "catastrophic" | "major" | "minor" | "informational";
                    /**
                    @enum {string}
                    */
                    status?: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                    /**
                    @enum {string}
                    */
                    verificationStage?:
                        "not-yet-validated" | "fixed-on-reproduced-case" | "sustained-improvement" | "regressed-elsewhere" | "insufficient-evidence";
                    cursor?: string;
                    /**
                    @default 50
                    */
                    limit?: number;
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
                        data: {
                            readonly drafts: {
                                draftId: string;
                                findingId: string;
                                findingVersion: number;
                                fingerprint: string;
                                title: string;
                                body: string;
                                /**
                                @enum {string}
                                */
                                severity: "catastrophic" | "major" | "minor" | "informational";
                                /**
                                @enum {string}
                                */
                                evidenceStatus: "verified" | "corroborated" | "hypothesis" | "not observed";
                                /**
                                @enum {string}
                                */
                                verificationStage:
                                    | "not-yet-validated"
                                    | "fixed-on-reproduced-case"
                                    | "sustained-improvement"
                                    | "regressed-elsewhere"
                                    | "insufficient-evidence";
                                /**
                                @enum {string}
                                */
                                disposition: "ready-for-operator-review" | "hypothesis-not-a-confirmed-defect" | "no-issue-proposed";
                                readonly evidenceRefs: {
                                    /**
                                    @enum {string}
                                    */
                                    kind: "episode" | "event" | "frame" | "replay-segment" | "review" | "finding" | "comparison" | "policy-validity";
                                    id: string;
                                    step?: number;
                                    revision?: number;
                                    frameIndex?: number;
                                    phaseId?: string;
                                }[];
                                /**
                                @constant
                                */
                                requiresOperatorAction: true;
                            }[];
                            refusal: string | null;
                            examinedFindings: number;
                            nextCursor: string | null;
                            /**
                            @constant
                            */
                            published: false;
                            /**
                            @constant
                            */
                            requiresOperatorAction: true;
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
    postPlaytestingPolicyValidity: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    batchId: string;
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
                        data: {
                            batchId: string;
                            batchStatus: string;
                            buildSha: string | null;
                            coverageManifestHash: string | null;
                            policyVersionsBasis: string | null;
                            readonly records: {
                                validity: {
                                    workspaceId: string;
                                    buildSha: string;
                                    cohortId: string;
                                    observationSchemaHash: string;
                                    actionSchemaHash: string;
                                    policyId: string;
                                    policyVersion: string;
                                    readonly heldOutHumanStateIds: string[];
                                    /**
                                    @enum {string}
                                    */
                                    competence: "passed" | "failed" | "insufficient" | "unvalidated-synthetic";
                                    legalityRate: number | null;
                                    repeatability: number | null;
                                    actionAgreement: number | null;
                                    distributionDivergence: number | null;
                                    coverage: number;
                                    readonly failureModes: string[];
                                    interval: {
                                        lower: number;
                                        upper: number;
                                        method: string;
                                        libraryVersion: string;
                                        confidenceLevel: number;
                                        resamples: number | null;
                                        seed: string | null;
                                    } | null;
                                    createdAt: string;
                                };
                                validityId: string;
                                locator: {
                                    /**
                                    @constant
                                    */
                                    kind: "policy-validity";
                                    id: string;
                                };
                                humanProxyRefusal: string | null;
                                observedEpisodes: number;
                                observedOpportunities: number;
                                eligibleOpportunities: number;
                            }[];
                            readonly unmeasurable: {
                                policyId: string;
                                cohortId: string;
                                policyVersion: string | null;
                                /**
                                @enum {string}
                                */
                                reason:
                                    "no-eligible-opportunities" | "no-observed-episodes" | "policy-version-undeclared" | "schema-hashes-unavailable";
                            }[];
                            /**
                            @constant
                            */
                            preregisteredHumanEvidence: false;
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
    postPlaytestingTriageFindings: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    /**
                    @enum {string}
                    */
                    severity?: "catastrophic" | "major" | "minor" | "informational";
                    /**
                    @enum {string}
                    */
                    status?: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                    /**
                    @enum {string}
                    */
                    verificationStage?:
                        "not-yet-validated" | "fixed-on-reproduced-case" | "sustained-improvement" | "regressed-elsewhere" | "insufficient-evidence";
                    overrides?: {
                        findingId: string;
                        author: string;
                        reason: string;
                        /**
                        @enum {string}
                        */
                        forcedSeverity: "catastrophic" | "major" | "minor" | "informational";
                    }[];
                    cursor?: string;
                    /**
                    @default 50
                    */
                    limit?: number;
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
                        data: {
                            readonly ranked: {
                                rank: number;
                                finding: {
                                    identity: {
                                        /**
                                        @constant
                                        */
                                        identitySchema: "autodev-playtest-finding-identity-v1";
                                        workspaceId: string;
                                        mechanicKey: string;
                                        failureSignature: {
                                            readonly events: string[];
                                            action: string | null;
                                            witness: string;
                                        };
                                        scope: {
                                            scenarioFamily: string;
                                            phase: string | null;
                                            modality: ("headless" | "browser" | "native-visual" | "human-post-play") | null;
                                        };
                                    };
                                    fingerprint: string;
                                    findingId: string;
                                    version: number;
                                    title: string;
                                    description: string;
                                    /**
                                    @enum {string}
                                    */
                                    severity: "catastrophic" | "major" | "minor" | "informational";
                                    /**
                                    @enum {string}
                                    */
                                    status: "open" | "fixed" | "regressed" | "withdrawn" | "stale";
                                    /**
                                    @enum {string}
                                    */
                                    verificationStage:
                                        | "not-yet-validated"
                                        | "fixed-on-reproduced-case"
                                        | "sustained-improvement"
                                        | "regressed-elsewhere"
                                        | "insufficient-evidence";
                                    /**
                                    @enum {string}
                                    */
                                    evidenceStatus: "verified" | "corroborated" | "hypothesis" | "not observed";
                                    affectedEpisodes: number | null;
                                    totalEligibleEpisodes: number | null;
                                    affectedOpportunities: number | null;
                                    totalEligibleOpportunities: number | null;
                                    readonly affectedCohorts: string[];
                                    readonly evidenceRefs: {
                                        /**
                                        @enum {string}
                                        */
                                        kind:
                                            | "episode"
                                            | "event"
                                            | "frame"
                                            | "replay-segment"
                                            | "review"
                                            | "finding"
                                            | "comparison"
                                            | "policy-validity";
                                        id: string;
                                        step?: number;
                                        revision?: number;
                                        frameIndex?: number;
                                        phaseId?: string;
                                    }[];
                                    readonly experimentIds: string[];
                                    readonly issueRefs: string[];
                                    lastVerifiedBuild: string | null;
                                    nextReviewAt: string | null;
                                };
                                /**
                                @enum {string}
                                */
                                effectiveSeverity: "catastrophic" | "major" | "minor" | "informational";
                                priorityScoreKey: string;
                                explanation: string;
                                override: {
                                    findingId: string;
                                    author: string;
                                    reason: string;
                                    /**
                                    @enum {string}
                                    */
                                    forcedSeverity: "catastrophic" | "major" | "minor" | "informational";
                                } | null;
                            }[];
                            examinedFindings: number;
                            rankedFindings: number;
                            nextCursor: string | null;
                            readonly overridesNotInPage: string[];
                            /**
                            @constant
                            */
                            persisted: false;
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
    postPlaytestingCohortMixShift: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    workspaceId?: string;
                    referenceBatchId: string;
                    candidateBatchId: string;
                    metricId: string;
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
                        data: {
                            referenceBatchId: string;
                            candidateBatchId: string;
                            referenceBuildSha: string;
                            candidateBuildSha: string;
                            metricId: string;
                            benchmarkId: string;
                            benchmarkContentHash: string | null;
                            standardized: boolean;
                            result: {
                                /**
                                @constant
                                */
                                schema: "autodev-playtest-cohort-standardization-v1";
                                benchmarkId: string;
                                benchmarkVersion: number;
                                benchmarkContentHash: string;
                                readonly builds: {
                                    /**
                                    @constant
                                    */
                                    schema: "autodev-playtest-cohort-standardization-v1";
                                    benchmarkId: string;
                                    benchmarkVersion: number;
                                    buildId: string;
                                    rawObservedRate: number | null;
                                    rawObservedState: string;
                                    standardizedRate: number | null;
                                    standardizationState: string;
                                    sourceCoverage: number | null;
                                    totalObserved: number;
                                    totalMissing: number;
                                    totalEligible: number;
                                    readonly cohorts: {
                                        cohortKey: string;
                                        benchmarkWeight: number;
                                        numerator: number;
                                        denominator: number;
                                        missing: number;
                                        eligible: number;
                                        observedRate: number | null;
                                        sampleProportion: number | null;
                                        cohortCoverage: number | null;
                                    }[];
                                }[];
                            } | null;
                            buildObservations: {
                                [key: string]: {
                                    [key: string]: {
                                        numerator: number;
                                        denominator: number;
                                        missing: number;
                                    };
                                };
                            };
                            contributingEpisodesByBuild: {
                                [key: string]: number;
                            };
                            skippedRowsByBuild: {
                                [key: string]: number;
                            };
                            readonly refusals: {
                                buildId: string;
                                /**
                                @enum {string}
                                */
                                reason: "cohort-set-mismatch" | "insufficient-builds";
                                readonly unobservedCohorts: string[];
                                readonly unweightedCohorts: string[];
                            }[];
                            readonly examinedEpisodes: number[];
                            readonly scoredEpisodes: number[];
                            readonly nextCursor: (string | null)[];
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
    postPlaytestingBranch: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    launchRequest: {
                        /**
                        @constant
                        */
                        schema: "autodev-playtest-launch-v1";
                        /**
                        @constant
                        */
                        mode: "adapter-accelerated";
                        workspaceId: string;
                        requestId: string;
                        capabilityRevision: string;
                        operation: {
                            /**
                            @constant
                            */
                            kind: "branch";
                            parentEpisodeId: string;
                            branchStep: number;
                            alternativeActionId: string;
                            policy?: string;
                            maxSteps?: number;
                        };
                    };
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
                        data: {
                            batchId: string;
                            assignmentCount: number;
                            readonly assignmentIds: string[];
                            readonly sessions: {
                                assignmentId: string;
                                episodeId: string;
                            }[];
                            createdAt: string;
                            /**
                            @enum {string}
                            */
                            status: "running" | "persisting" | "completed" | "failed" | "cancelled" | "truncated";
                        } & {
                            [key: string]: unknown;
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
