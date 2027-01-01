/**
The Commands MCP server: one independently admitted role/workspace/session
scope, exposed through the SDK's native task primitives.

The Runtime Commands service allocates a distinct instance per admitted
scope and supplies the trusted grant. Reconnecting projections may share the
service-owned scheduler and native task store. This module never derives
authority from MCP input, from the process environment, or from the catalogue
it is given. The effective tool set is the intersection of the installed
catalogue and the canonical role contract, and every lifecycle operation is
re-authorized before it acts.

The tools are registered as **optional** task tools. The SDK refuses an
ordinary `tools/call` for a tool declared `required` unless the client
augments the request, which would make the surface unreachable to every
client that does not speak the tasks extension. Declared `optional`, an
ordinary call creates the native task and polls it to its terminal state,
while an augmented call receives the task immediately and drives the native
lifecycle -- creation, status, result and cancellation -- itself.
*/
import { createHash } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { hasControlCharacters, isRecord, MAX_WORKSPACE_SCRIPT_TIMEOUT_MS, type WorkspaceDelivery } from "@simulatorlife/autodev-core";
import { Cli } from "incur";

import { roleContract } from "../shared/execution-contract.ts";
import { runWithDependencyState } from "./command-dependency-state.ts";
import { commandInputObservation } from "./command-input-revision.ts";
import { type CommandSelection, resolveCommandInvocation } from "./command-invocation.ts";
import { admitPnpm } from "./command-pnpm-version.ts";
import { commandResultContent } from "./command-result-content.ts";
import {
    CommandScheduler,
    type CommandSchedulingEvent,
    refusedCommandOutcome,
    type ScheduledCommandOutcome,
    type SettleWorkspaceCommand
} from "./command-scheduler.ts";
import { RUN_SCRIPT_COMMAND_ID, runScriptAdvertisedDefinition, undeclaredScriptMessage, workspaceValidationCommand } from "./command-scripts.ts";
import type { SupervisedCommandProgress } from "./command-supervisor.ts";
import { createLocalHostedRecovery, DurableCommandTaskStore, type HostedRecovery } from "./command-task-store.ts";
import {
    advertisedCommandResultSchema,
    COMMAND_NO_PROCESS_LAUNCH_META,
    type CommandCatalogue,
    type CommandDefinition,
    commandInputSchema,
    type CommandResult,
    commandResultSchema,
    HOSTED_COMMAND_SUBMISSION_KEY,
    isWorkspaceChangePossible,
    MAX_COMMAND_INPUT_ELEMENTS,
    parseCommandCatalogue,
    type PostSettleStatus,
    requiresGoalInputObservation,
    resolveProfileCommands
} from "./commands-catalogue.ts";
import { type CommandExecutionScope, prepareCommand, probePnpmVersion, requestedGitHubBranch, runConfinedCommand } from "./commands-execution.ts";
import {
    type GitHubRepositoryIdentity,
    hasCanonicalGitHubOrigin,
    isPublishableBranch,
    parseGitHubRepositoryIdentity
} from "./commands-github-policy.ts";
import { startGitHubProxy } from "./commands-github-proxy.ts";
import {
    recordCommandCleanupOutcome,
    recordCommandDenial,
    recordCommandExecutionSpan,
    recordCommandInputObservation,
    recordCommandScheduling
} from "./mcp-telemetry.ts";

/**
How long a finished task's result is kept before the store drops it.
*/
const RETENTION_MS = 120_000;
/**
Bound the active revocation detection interval without another protocol.
*/
const REVOCATION_CHECK_MS = 250;

/**
Only scheduler-owned lifecycle facts; no output or other task identity.
*/
const COMMAND_PROGRESS: Partial<Record<CommandSchedulingEvent, { progress: number; message: string }>> = {
    queued: { progress: 1, message: "Waiting for command admission." },
    observing_inputs: { progress: 1, message: "Verifying workspace input freshness." },
    execute: { progress: 2, message: "Command executing." },
    join: { progress: 2, message: "Following an equivalent in-flight command." }
};
const LIVE_PROGRESS_UPDATE_INTERVAL_MS = 3000;
const MAX_PROGRESS_TAIL_CHARS = 700;

function formatLiveProgressMessage(progress: SupervisedCommandProgress): string {
    const parts = [
        `Command executing (${Math.round(progress.elapsedMs / 1000)}s`,
        `stdout=${progress.stdoutBytes}B`,
        `stderr=${progress.stderrBytes}B`,
        `lastActivity=${progress.lastActivityAt}`
    ];
    if (progress.rootPid !== null) {
        parts.push(`pid=${progress.rootPid}`, `descendants=${progress.descendantCount}`);
    }
    const header = `${parts.join(", ")})${progress.possiblyStalled ? " [no output for >60s; possibly stalled]" : ""}.`;
    const tail = progress.latestOutput.trim();
    if (!tail) return header;
    const boundedTail = tail.length > MAX_PROGRESS_TAIL_CHARS ? `...${tail.slice(-MAX_PROGRESS_TAIL_CHARS)}` : tail;
    return `${header} Latest output:\n${boundedTail}`;
}

interface ActiveCommand {
    readonly controller: AbortController;
    done: Promise<boolean>;
    cancelling: boolean;
}

interface GitHubAuthorization {
    readonly repository: GitHubRepositoryIdentity;
    /**
    How the workspace publishes, which decides the branches a push may name.
    */
    readonly delivery: WorkspaceDelivery;
    /**
    Resolve the operator-configured runtime secret inside the trusted broker.
    */
    readonly readToken: () => string | null;
}

async function runAuthorizedGitHubCommand(
    commandId: string,
    definition: CommandDefinition,
    requestedArguments: readonly string[],
    role: string,
    scope: CommandExecutionScope,
    authorization: GitHubAuthorization | undefined,
    workspaceId: string | null,
    signal: AbortSignal,
    onStarted: (pid: number) => void,
    onCleanupUncertain: () => void,
    recoveryDescriptor?: number,
    onProgress?: (progress: SupervisedCommandProgress) => void
): Promise<CommandResult> {
    const started = performance.now();
    const failure = (message: string): CommandResult => ({
        commandId,
        status: signal.aborted ? "cancelled" : "startup_failure",
        exitCode: null,
        durationMs: Math.round(performance.now() - started),
        stdout: "",
        stderr: signal.aborted ? "" : message,
        outputTruncated: false
    });

    const identity = parseGitHubRepositoryIdentity(workspaceId);
    const operation = definition.gitHubTransport;
    const branch = operation ? requestedGitHubBranch(operation, requestedArguments) : null;
    if (
        role !== "orchestrator" ||
        !authorization ||
        !identity ||
        !operation ||
        authorization.repository.owner !== identity.owner ||
        authorization.repository.repository !== identity.repository
    ) {
        return failure("GitHub authorization is unavailable for this workspace.");
    }
    if (!branch) return failure("The command must name one valid Git branch.");
    if (operation === "push" && !isPublishableBranch(branch, authorization.delivery)) {
        return failure("This workspace delivers through pull requests: only an autodev/<name> branch can be pushed, never the base branch.");
    }
    if (!hasCanonicalGitHubOrigin(scope.workspace, identity)) {
        return failure("GitHub access requires a checkout configured for its canonical authorized repository.");
    }

    let token: string | null;
    try {
        token = authorization.readToken();
    } catch {
        token = null;
    }
    if (!token || token.trim() !== token || hasControlCharacters(token)) {
        return failure("GitHub authorization is unavailable for this workspace.");
    }

    let proxy: Awaited<ReturnType<typeof startGitHubProxy>>;
    try {
        proxy = await startGitHubProxy({ repository: identity, access: { operation, branch }, token, signal });
    } catch {
        return failure("The GitHub transport could not start.");
    }
    try {
        return await runConfinedCommand(
            commandId,
            definition,
            requestedArguments,
            {
                ...scope,
                gitHubTransport: {
                    repository: identity,
                    endpoint: proxy.endpoint,
                    remoteUrl: proxy.remoteUrl,
                    clientAuthorization: proxy.clientAuthorization
                }
            },
            signal,
            onStarted,
            onCleanupUncertain,
            recoveryDescriptor,
            onProgress
        );
    } finally {
        try {
            await proxy.close();
        } catch {
            onCleanupUncertain();
        }
    }
}

export interface CommandsServerGrant {
    readonly role: string;
    /**
  The host-authorized workspace id, when the checkout holds an entitlement.
  */
    readonly workspaceId: string | null;
    /**
  Observation only. Never used by a role, profile, recovery or GitHub grant.
  */
    readonly observedProjectId?: string | null;
    readonly commandProfile?: string | null;
    readonly catalogue: CommandCatalogue;
    readonly catalogueRevision?: string;
    readonly scope: CommandExecutionScope;
    /**
  Broker-only authorization for the orchestrator's scoped GitHub push.
  */
    readonly gitHubAuthorization?: GitHubAuthorization;
    /**
  The private directory this scope's task records live in. It belongs to
  the Runtime's own run directory, never to the workspace.
  */
    readonly taskDirectory: string;
    /**
  Recheck the installed catalogue revision and trusted session grant.
  */
    readonly isAuthorized: () => boolean;
    /**
  Existing Runtime admission owner must serialize across workspace sessions.
  */
    readonly tryAcquireWorkspace: (definition: CommandDefinition) => CommandWorkspaceLease | null;
    readonly describeWorkspaceBlock?: () => string;
    readonly reconcileWorkspaceLease?: () => boolean;
    readonly scheduler?: CommandScheduler;
    /**
  A Runtime Commands session store shared by its reconnecting MCP frontends.
  */
    readonly taskStore?: DurableCommandTaskStore;
    /**
  Register cancellation with the Runtime Commands session that owns the task.
  */
    readonly registerTaskCancellation?: (taskId: string, cancel: () => Promise<void>) => () => void;
    readonly beginWorkspaceCommand?: (workspace: string) => SettleWorkspaceCommand;
    readonly allowGoalObservation?: (commandId: string) => boolean;
    /**
  Resolve declared scripts at call time. No admission-time manifest snapshot
  can authorize or refuse a name in a warm scope.
  */
    readonly currentScripts?: () => ReadonlyMap<string, CommandDefinition>;
    /**
  The canonical commands the workspace's scoped scripts widen with
  selectors, resolved when the scope was admitted.
  */
    readonly scopedCommands?: ReadonlyMap<string, CommandDefinition>;
    /**
  Re-resolve the scoped commands at call time. A scoped call whose script is
  no longer declared is refused; an unscoped call still runs the profile's
  command.
  */
    readonly currentScopedCommands?: () => ReadonlyMap<string, CommandDefinition>;
    /**
  Why a `host_install` command's post-settle action could not take effect, or
  null. Asked before the command runs, so a refusal leaves the host unchanged.
  */
    readonly refusePostSettle?: (action: NonNullable<CommandDefinition["postSettle"]>) => Promise<string | null>;
    /**
  Start a `host_install` command's post-settle action after its successful
  result is recorded. Returns whether the action could be started.
  */
    readonly startPostSettle?: (action: NonNullable<CommandDefinition["postSettle"]>) => PostSettleStatus;
}

/**
A workspace-wide exclusive lease.

Two sessions in one workspace must not run commands against it at the same
time: an install and a test would race over the same build outputs.

The lease records the command it was taken for, because a lease outlives its
holder whenever that holder dies without releasing it. The record is what
lets a later server tell an abandoned lease from a live one instead of
refusing every command in that workspace forever.
*/
export interface CommandWorkspaceLease {
    /**
  Protected inherited recovery inode; never passed to workspace code.
  */
    readonly supervisorDescriptor?: number;
    /**
  Record the independent supervisor before the command can start.
  
  The supervisor is created before the command is launched. A missing PID
  is not proof of settlement; only verified cleanup (or a command that
  never started) permits release.
  */
    noteCommand(pid: number): void;
    /**
  Release the lease after verified cleanup, or retain its durable lock
  when the executor cannot establish that the workspace is idle.
  Throw if recovery evidence cannot be recorded or the guard identity
  cannot be verified; the scheduler quarantines the affected workspace.
  */
    release(isCleanupVerified?: boolean): void;
}

/**
Whether a command may run in one workspace.

A definition that names its workspaces runs only in those; one that does
not runs wherever the role holds the grant. The role grant is already
intersected before this is consulted, so an unlisted workspace can only ever
narrow the surface further.
*/
function isCommandEligibleInWorkspace(definition: CommandDefinition, workspaceId: string | null): boolean {
    if (!definition.workspaces) return true;
    if (!workspaceId) return false;
    return definition.workspaces.includes(workspaceId);
}

function grantedProfileCommands(
    grant: Pick<CommandsServerGrant, "role" | "workspaceId" | "commandProfile" | "catalogue">
): Map<string, CommandDefinition> {
    const contract = roleContract(grant.role);
    if (contract.readOnly === true || !contract.mcp.includes("commands")) {
        throw new Error("Role is not authorized for command execution.");
    }
    const allowed = new Set(contract.mcpTools?.commands);
    const catalogue = parseCommandCatalogue(grant.catalogue);
    const commands = resolveProfileCommands(catalogue, grant.commandProfile);
    const granted = new Map<string, CommandDefinition>();
    for (const [commandId, definition] of Object.entries(commands)) {
        if (!allowed.has(commandId) || !isCommandEligibleInWorkspace(definition, grant.workspaceId)) continue;
        granted.set(commandId, definition);
    }
    return granted;
}

/**
The command ids one role may run, and the definitions behind them.

`run_script` is not among them: its catalogue entry is only the runner the
workspace's declared scripts are built from ({@link effectiveScriptRunner}).
A command a scoped script widens is its scoped definition.
*/
export function effectiveCommands(
    grant: Pick<CommandsServerGrant, "role" | "workspaceId" | "commandProfile" | "catalogue" | "scopedCommands">
): Map<string, CommandDefinition> {
    const effective = grantedProfileCommands(grant);
    effective.delete(RUN_SCRIPT_COMMAND_ID);
    const scoped = grant.scopedCommands ?? new Map<string, CommandDefinition>();
    for (const [commandId, definition] of scoped) {
        if (effective.has(commandId)) effective.set(commandId, definition);
    }
    return effective;
}

/**
The profile's script runner, whichever role holds `run_script`: a scoped
command runs through it as the canonical command the role already holds.
*/
export function profileScriptRunner(grant: Pick<CommandsServerGrant, "commandProfile" | "catalogue">): CommandDefinition | undefined {
    const commands = resolveProfileCommands(grant.catalogue, grant.commandProfile);
    return Object.hasOwn(commands, RUN_SCRIPT_COMMAND_ID) ? commands[RUN_SCRIPT_COMMAND_ID] : undefined;
}

/**
The `run_script` runner the role's grant and the workspace's profile allow,
if any.
*/
export function effectiveScriptRunner(
    grant: Pick<CommandsServerGrant, "role" | "workspaceId" | "commandProfile" | "catalogue">
): CommandDefinition | undefined {
    return grantedProfileCommands(grant).get(RUN_SCRIPT_COMMAND_ID);
}

/**
Resolve the trusted per-call timeout for a granted Commands scope, reading
current workspace script declarations on each call so warm manifest edits
and withdrawals take effect without expanding granted role privileges.
*/
export function commandsScopeTimeoutMs(
    grant: Pick<CommandsServerGrant, "role" | "workspaceId" | "commandProfile" | "catalogue" | "scopedCommands" | "currentScripts">
): (tool: string, toolArguments?: unknown) => number | undefined {
    const effective = effectiveCommands(grant);
    const scriptRunner = effectiveScriptRunner(grant);
    return (tool, toolArguments) => {
        if (tool !== RUN_SCRIPT_COMMAND_ID || !scriptRunner) return effective.get(tool)?.timeoutMs;
        if (isRecord(toolArguments) && typeof toolArguments.script === "string") {
            const current = grant.currentScripts?.().get(toolArguments.script)?.timeoutMs;
            if (current !== undefined) return current;
            // A hosted retry with an idempotencyKey may be retrieving a task
            // admitted before the script was withdrawn from the manifest.
            return Object.hasOwn(toolArguments, HOSTED_COMMAND_SUBMISSION_KEY) ? MAX_WORKSPACE_SCRIPT_TIMEOUT_MS : undefined;
        }
        // Task retrieval has no new script arguments. Its existing task
        // may have been admitted before a manifest change or withdrawal.
        // Preserve the bounded maximum rather than re-authorizing against
        // the manifest or reusing a stale admission-time snapshot.
        return MAX_WORKSPACE_SCRIPT_TIMEOUT_MS;
    };
}

/**
The current admission decision for one fresh submission.

An already admitted submission is recovered by its durable identity, never by
the current manifest. A fresh submission is admitted only while the workspace
still declares what it names.
*/
export type HostedCommandAdmissionDecision = { readonly admitted: true } | { readonly admitted: false; readonly message: string };

/**
Resolve whether a fresh submission of one tool may be admitted now.

Only the workspace's declared scripts change while a scope stays warm, so only
`run_script` carries a manifest-dependent admission decision. Every other
granted command keeps the decision its own declaration already made.
*/
export function commandsScopeHostedAdmission(
    grant: Pick<CommandsServerGrant, "role" | "workspaceId" | "commandProfile" | "catalogue" | "currentScripts">
): (tool: string, toolArguments?: unknown) => HostedCommandAdmissionDecision {
    const scriptRunner = effectiveScriptRunner(grant);
    return (tool, toolArguments) => {
        const script = tool === RUN_SCRIPT_COMMAND_ID && isRecord(toolArguments) ? toolArguments.script : undefined;
        if (!scriptRunner || typeof script !== "string") return { admitted: true };
        const declared = grant.currentScripts?.();
        return declared?.has(script) ? { admitted: true } : { admitted: false, message: undeclaredScriptMessage(declared) };
    };
}

/**
A command that did not succeed is a tool-level error: the native task that
ran it is `failed`, and its result says so too, so a client that reads only
the result and a client that reads only the task status agree. It is still a
result -- the observed exit status and bounded output -- not a protocol
error.
*/
function resultPayload(result: CommandResult, hasNoProcessLaunchProof: boolean) {
    return {
        isError: result.status !== "succeeded",
        content: commandResultContent(result),
        structuredContent: result,
        ...(hasNoProcessLaunchProof && { _meta: { [COMMAND_NO_PROCESS_LAUNCH_META]: true } })
    };
}

/**
Submit a command unless its post-settle action could not take effect; then it
settles as a failure that never launched a process.
*/
async function submitUnlessRefused(
    commandId: string,
    definition: CommandDefinition,
    grant: Pick<CommandsServerGrant, "refusePostSettle">,
    submit: () => Promise<ScheduledCommandOutcome>
): Promise<ScheduledCommandOutcome> {
    const refusal = definition.postSettle === undefined ? null : await grant.refusePostSettle?.(definition.postSettle);
    return refusal ? refusedCommandOutcome(commandId, refusal) : submit();
}

type CommandOperationInputSchema = ReturnType<typeof commandInputSchema>;
type IncurCommandOperationDefinition = Cli.FileCommand<undefined, undefined, CommandOperationInputSchema, typeof commandResultSchema>;
type IncurCommandOperationContext = Parameters<NonNullable<IncurCommandOperationDefinition["run"]>>[0];

interface CommandOperationInvocation {
    readonly definition: CommandDefinition;
    readonly options: Record<string, unknown>;
    readonly argv: readonly string[];
    readonly selection: CommandSelection | null;
}

interface CommandTaskExecutionObservers {
    readonly invocation: CommandOperationInvocation;
    readonly observeProgress?: (progress: SupervisedCommandProgress) => void;
    readonly observeScheduling?: (event: CommandSchedulingEvent, elapsedMs: number) => void;
    readonly observeNoProcessLaunch?: () => void;
}

type IncurCommandMcpMetadata = Exclude<NonNullable<IncurCommandOperationDefinition["mcp"]>, false>;
type CanonicalCommandOperationMcp = Omit<IncurCommandMcpMetadata, "annotations"> & {
    readonly annotations: NonNullable<IncurCommandMcpMetadata["annotations"]>;
};
type CanonicalCommandOperationDefinition = Omit<IncurCommandOperationDefinition, "description" | "mcp" | "options" | "output" | "run"> & {
    readonly description: string;
    readonly mcp: CanonicalCommandOperationMcp;
    readonly options: CommandOperationInputSchema;
    readonly output: typeof commandResultSchema;
    readonly run: (
        context: Pick<IncurCommandOperationContext, "options" | "mcp" | "request">,
        taskContext?: CommandTaskExecutionObservers
    ) => Promise<CommandResult>;
};

interface CanonicalCommandOperation {
    readonly definition: CanonicalCommandOperationDefinition;
    readonly prepareInput: (input: unknown) => CommandOperationInvocation;
}

export interface CommandsServer {
    readonly cli: ReturnType<typeof Cli.create>;
    readonly server: McpServer;
    /**
  The command ids this scope exposes, for health and diagnostics.
  */
    readonly commandIds: readonly string[];
    /**
    Private in-process gateway capability; not an MCP tool.
    */
    readonly hostedRecovery: HostedRecovery;
    close(): Promise<void>;
}

export function createCommandsMcpServer(grant: CommandsServerGrant): CommandsServer {
    let isClosed = false;
    let closing: Promise<void> | undefined;
    let isRevoked = false;
    const active = new Map<string, ActiveCommand>();
    const directExecutions = new Map<AbortController, Promise<void>>();
    const scheduler = grant.scheduler ?? new CommandScheduler();
    const catalogueRevision = grant.catalogueRevision ?? createHash("sha256").update(JSON.stringify(grant.catalogue)).digest("hex");
    const admittedContext = grant.scheduler ? { role: grant.role, workspace: grant.observedProjectId ?? grant.workspaceId } : undefined;
    let consecutiveAuthErrors = 0;
    const isAuthorized = (): boolean => {
        if (!isRevoked) {
            try {
                const allowedNow = grant.isAuthorized();
                consecutiveAuthErrors = 0;
                isRevoked = !allowedNow;
            } catch {
                // Tolerate one transient I/O hiccup (for example EMFILE under host
                // load) before permanently latching revocation; explicit false always
                // revokes immediately.
                consecutiveAuthErrors += 1;
                if (consecutiveAuthErrors >= 2) {
                    isRevoked = true;
                }
            }
            if (isRevoked) {
                for (const execution of active.values()) execution.controller.abort();
            }
        }
        return !isClosed && !isRevoked;
    };
    const authorize = (): void => {
        if (!isAuthorized()) {
            throw new Error("Command execution grant is unavailable or revoked.");
        }
    };
    authorize();
    const effective = effectiveCommands(grant);
    const cli = Cli.create("commands", {
        description: "Run the commands granted to this role and workspace.",
        sync: false,
        update: false
    });
    const canonicalOperations = new Map<string, CanonicalCommandOperation>();
    const commandIds: string[] = [];
    // The MCP server is created after the task store it carries, so the
    // store's status notifications reach it through this holder.
    const mcpServer: { current: McpServer | undefined } = { current: undefined };
    const cancelActiveTask = async (taskId: string): Promise<void> => {
        const execution = active.get(taskId);
        if (!execution) throw new Error("Command is not active in this backend.");
        execution.cancelling = true;
        execution.controller.abort();
        // Wait for this subscription to detach, or, if it was the last one,
        // for the subprocess and its descendants to settle. The shared
        // scheduler keeps the execution's guard independently of this task.
        const isCleanupVerified = await execution.done;
        if (!isCleanupVerified) throw new Error("Command cleanup is uncertain; workspace lease retained.");
    };
    const store =
        grant.taskStore ??
        new DurableCommandTaskStore({
            directory: grant.taskDirectory,
            authorize,
            onStatusChange: (task) => {
                void mcpServer.current?.server
                    .notification({
                        method: "notifications/tasks/status",
                        params: task
                    })
                    .catch(() => {});
            },
            cancel: cancelActiveTask
        });
    const server = new McpServer(
        { name: "commands", version: "1.0.0" },
        {
            taskStore: store,
            // Declared up front so `tools/list` is served even when the grant
            // resolves to no launchable command (for example a role whose
            // commands are not yet in the installed catalogue): an empty
            // grant lists no tools rather than failing as an unknown method.
            capabilities: {
                tools: {},
                tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } }
            },
            maxTaskQueueSize: 16,
            maxToolInputElements: MAX_COMMAND_INPUT_ELEMENTS
        }
    );
    mcpServer.current = server;
    // Do not advertise a tool the scope cannot actually launch.
    const isLaunchable = (definition: CommandDefinition): boolean => {
        try {
            if (definition.gitHubTransport) {
                const authorization = grant.gitHubAuthorization;
                const canonical = parseGitHubRepositoryIdentity(grant.workspaceId);
                if (!authorization || !canonical || grant.role !== "orchestrator") return false;
                const isRepositoryMatching =
                    authorization.repository.owner === canonical.owner && authorization.repository.repository === canonical.repository;
                const canReadToken = isRepositoryMatching && Boolean(authorization.readToken());
                if (!canReadToken) return false;
                const transport = {
                    repository: authorization.repository,
                    endpoint: "http://127.0.0.1:1",
                    remoteUrl: "http://127.0.0.1:1/" + canonical.owner + "/" + canonical.repository + ".git",
                    clientAuthorization: "Bearer " + "A".repeat(43)
                };
                const launchCheck = [definition.gitHubTransport, "--", "launch-check"];
                prepareCommand({ ...grant.scope, gitHubTransport: transport }, definition, launchCheck, grant.scope.scratch);
                return true;
            }
            prepareCommand(grant.scope, definition, [], grant.scope.scratch);
            return true;
        } catch {
            return false;
        }
    };
    /**
    Register one tool. `select` picks the definition a call runs: the tool's
    own for a catalogue command, the named script for `run_script`.
    */
    const registerCommandTool = (
        commandId: string,
        advertised: CommandDefinition,
        isOpenWorld: boolean,
        select: (arguments_: Record<string, unknown>) => CommandDefinition
    ): void => {
        const inputSchema = commandInputSchema(advertised);
        const prepareInput = (input: unknown): CommandOperationInvocation => {
            const options = inputSchema.parse(input) as Record<string, unknown>;
            const definition = workspaceValidationCommand(select(options), grant.scope.workspace);
            const { argv, selection } = resolveCommandInvocation(definition, options, grant.scope.workspace);
            return { definition, options, argv, selection };
        };
        const canonicalDefinition: CanonicalCommandOperationDefinition = {
            description: advertised.coalescing
                ? advertised.description +
                  " Input freshness is reported separately: changed or unverified inputs do not establish validation of newer edits."
                : advertised.description,
            options: inputSchema,
            output: commandResultSchema,
            mcp: {
                name: commandId,
                annotations: {
                    readOnlyHint: advertised.concurrency === "read_only",
                    destructiveHint: advertised.concurrency !== "read_only",
                    idempotentHint: advertised.concurrency === "read_only",
                    openWorldHint: isOpenWorld
                }
            },
            run: async (context, taskContext) => {
                try {
                    authorize();
                } catch (error) {
                    recordCommandDenial(commandId, advertised.executionClass, "authorization_revoked", admittedContext);
                    throw error;
                }

                let invocation: CommandOperationInvocation;
                try {
                    invocation = taskContext?.invocation ?? prepareInput(context.options);
                } catch (error) {
                    recordCommandDenial(commandId, advertised.executionClass, "invalid_arguments", admittedContext);
                    throw error;
                }
                const definition = invocation.definition;
                const callerSignal = context.mcp?.signal ?? context.request?.signal;
                const controller = new AbortController();
                const abortCaller = (): void => controller.abort();
                callerSignal?.addEventListener("abort", abortCaller, { once: true });
                if (callerSignal?.aborted) abortCaller();
                const revocationCheck = setInterval(() => {
                    if (!isAuthorized()) controller.abort();
                }, REVOCATION_CHECK_MS);
                revocationCheck.unref();
                const directSettled = taskContext ? undefined : Promise.withResolvers<void>();
                if (directSettled) directExecutions.set(controller, directSettled.promise);
                try {
                    const inputObservation = commandInputObservation(
                        catalogueRevision,
                        commandId,
                        definition,
                        invocation.argv,
                        grant.scope,
                        requiresGoalInputObservation(commandId, definition) && grant.allowGoalObservation?.(commandId) === true,
                        invocation.selection?.paths,
                        invocation.selection?.workspaces
                    );
                    const outcome = await submitUnlessRefused(commandId, definition, grant, () =>
                        scheduler.submit({
                            workspace: grant.scope.workspace,
                            ...(inputObservation && { inputObservation }),
                            ...(grant.beginWorkspaceCommand && {
                                beginWorkspaceCommand: grant.beginWorkspaceCommand
                            }),
                            commandId,
                            timeoutMs: definition.timeoutMs,
                            readOnly: definition.concurrency === "read_only",
                            signal: controller.signal,
                            authorize,
                            acquire: () => grant.tryAcquireWorkspace(definition),
                            ...(grant.describeWorkspaceBlock && {
                                describeBlock: grant.describeWorkspaceBlock
                            }),
                            ...(grant.reconcileWorkspaceLease && {
                                reconcileSettled: grant.reconcileWorkspaceLease
                            }),
                            run: (runSignal, lease, cleanupUncertain, onProgress) =>
                                recordCommandExecutionSpan(
                                    commandId,
                                    definition.executionClass,
                                    async () => {
                                        const admission = await admitPnpm(commandId, definition, grant.scope, runSignal, probePnpmVersion);
                                        if ("refusal" in admission) return admission.refusal;
                                        return runWithDependencyState(
                                            grant.scope.dependencyStateRoot,
                                            definition,
                                            invocation.selection,
                                            (isDependencyRepair) => {
                                                const executionScope = {
                                                    ...admission.scope,
                                                    isDependencyRepair,
                                                    ...(inputObservation?.workspaceReadRoots && {
                                                        workspaceReadRoots: inputObservation.workspaceReadRoots
                                                    })
                                                };
                                                if (definition.gitHubTransport) {
                                                    return runAuthorizedGitHubCommand(
                                                        commandId,
                                                        definition,
                                                        invocation.argv,
                                                        grant.role,
                                                        executionScope,
                                                        grant.gitHubAuthorization,
                                                        grant.workspaceId,
                                                        runSignal,
                                                        (pid) => lease.noteCommand(pid),
                                                        cleanupUncertain,
                                                        lease.supervisorDescriptor,
                                                        onProgress
                                                    );
                                                }
                                                return runConfinedCommand(
                                                    commandId,
                                                    definition,
                                                    invocation.argv,
                                                    executionScope,
                                                    runSignal,
                                                    (pid) => lease.noteCommand(pid),
                                                    cleanupUncertain,
                                                    lease.supervisorDescriptor,
                                                    onProgress
                                                );
                                            }
                                        );
                                    },
                                    {
                                        metadata: context.mcp?._meta,
                                        admittedContext
                                    }
                                ),
                            ...(taskContext?.observeProgress && { observeProgress: taskContext.observeProgress }),
                            observeScheduling: (event, elapsedMs) => {
                                recordCommandScheduling(commandId, definition.executionClass, event, elapsedMs, admittedContext);
                                if (event === "reject") {
                                    recordCommandDenial(commandId, definition.executionClass, "workspace_busy", admittedContext);
                                }
                                taskContext?.observeScheduling?.(event, elapsedMs);
                            },
                            observeCleanup: (verified) =>
                                recordCommandCleanupOutcome(
                                    commandId,
                                    definition.executionClass,
                                    verified ? "verified" : "uncertain",
                                    admittedContext
                                )
                        })
                    );
                    recordCommandInputObservation(commandId, definition.executionClass, outcome.result, admittedContext);
                    const postSettle =
                        outcome.cleanupVerified && outcome.result.status === "succeeded" && definition.postSettle !== undefined
                            ? {
                                  action: definition.postSettle,
                                  status: grant.startPostSettle?.(definition.postSettle) ?? "failed"
                              }
                            : undefined;
                    if (outcome.noProcessLaunched) taskContext?.observeNoProcessLaunch?.();
                    return {
                        ...outcome.result,
                        ...(invocation.selection && { selection: invocation.selection }),
                        cleanupVerified: outcome.cleanupVerified,
                        workspaceMayHaveChanged:
                            !outcome.noProcessLaunched &&
                            isWorkspaceChangePossible(outcome.result, definition.concurrency === "read_only", outcome.cleanupVerified),
                        ...(outcome.cleanupVerified && { settledAt: outcome.settledAt ?? new Date().toISOString() }),
                        ...(postSettle && { postSettle })
                    };
                } finally {
                    clearInterval(revocationCheck);
                    callerSignal?.removeEventListener("abort", abortCaller);
                    if (directSettled) {
                        directExecutions.delete(controller);
                        directSettled.resolve();
                    }
                }
            }
        };
        canonicalOperations.set(commandId, { definition: canonicalDefinition, prepareInput });
        const operation = canonicalOperations.get(commandId);
        if (!operation) throw new Error("Canonical command operation is unavailable.");
        cli.command(commandId, operation.definition);

        server.experimental.tasks.registerToolTask(
            commandId,
            {
                description: operation.definition.description,
                inputSchema: operation.definition.options,
                outputSchema: advertisedCommandResultSchema,
                annotations: operation.definition.mcp.annotations,
                execution: { taskSupport: "optional" }
            },
            {
                createTask: async (arguments_, extra) => {
                    try {
                        authorize();
                    } catch (error) {
                        recordCommandDenial(commandId, advertised.executionClass, "authorization_revoked", admittedContext);
                        throw error;
                    }
                    let invocation: CommandOperationInvocation;
                    try {
                        invocation = operation.prepareInput(arguments_);
                    } catch (error) {
                        recordCommandDenial(commandId, advertised.executionClass, "invalid_arguments", admittedContext);
                        throw error;
                    }
                    const definition = invocation.definition;
                    let createdTaskId: string | undefined;
                    try {
                        authorize();
                        // Cancellation before admission is still a request cancellation.
                        // Once the task exists, its explicit lifecycle owns cancellation.
                        extra.signal.throwIfAborted();
                        let task;
                        try {
                            task = await extra.taskStore.createTask({
                                ttl: definition.timeoutMs + RETENTION_MS,
                                pollInterval: 150
                            });
                        } catch (error) {
                            recordCommandDenial(commandId, definition.executionClass, "task_store_rejected", admittedContext);
                            throw error;
                        }
                        createdTaskId = task.taskId;
                        authorize();
                        const execution: ActiveCommand = {
                            controller: new AbortController(),
                            cancelling: false,
                            done: Promise.resolve(true)
                        };
                        const detached = store.isDetachedTask(task.taskId);
                        const unregisterCancellation =
                            grant.registerTaskCancellation?.(task.taskId, () => cancelActiveTask(task.taskId)) ?? (() => {});
                        active.set(task.taskId, execution);
                        const abortRequest = (): void => execution.controller.abort();
                        if (!detached) {
                            extra.signal.addEventListener("abort", abortRequest, { once: true });
                            if (extra.signal.aborted) abortRequest();
                        }
                        execution.done = (async () => {
                            let isCleanupVerified = false;
                            let hasNoProcessLaunchProof = false;
                            let lastUpdateAt = 0;
                            let lastReportedProgress = -1;
                            const notifyProgress = (progress: number, message: string): void => {
                                const progressToken = extra._meta?.progressToken;
                                if (progressToken === undefined) return;
                                const nextProgress = Math.max(lastReportedProgress + 1, progress);
                                lastReportedProgress = nextProgress;
                                void extra
                                    .sendNotification({
                                        method: "notifications/progress",
                                        params: { progressToken, progress: nextProgress, message }
                                    })
                                    .catch(() => {});
                            };
                            try {
                                const result = await operation.definition.run(
                                    {
                                        options: invocation.options,
                                        mcp: {
                                            signal: execution.controller.signal,
                                            ...(extra._meta && { _meta: extra._meta })
                                        }
                                    },
                                    {
                                        invocation,
                                        observeNoProcessLaunch: () => {
                                            hasNoProcessLaunchProof = true;
                                        },
                                        observeProgress: (progress) => {
                                            if (execution.controller.signal.aborted || !isAuthorized()) return;
                                            const now = performance.now();
                                            if (now - lastUpdateAt < LIVE_PROGRESS_UPDATE_INTERVAL_MS) return;
                                            lastUpdateAt = now;
                                            const message = formatLiveProgressMessage(progress);
                                            void extra.taskStore.updateTaskStatus(task.taskId, "working", message).catch(() => {});
                                            const executePhase = COMMAND_PROGRESS.execute;
                                            if (!executePhase) return;
                                            const elapsedProgress = Math.floor(progress.elapsedMs / 1000) + 1;
                                            notifyProgress(Math.max(executePhase.progress, elapsedProgress), message);
                                        },
                                        observeScheduling: (event, _elapsedMs) => {
                                            const phase = COMMAND_PROGRESS[event];
                                            if (!phase || execution.controller.signal.aborted || !isAuthorized()) return;
                                            void extra.taskStore.updateTaskStatus(task.taskId, "working", phase.message).catch(() => {});
                                            notifyProgress(phase.progress, phase.message);
                                        }
                                    }
                                );
                                isCleanupVerified = result.cleanupVerified === true;
                                if (execution.cancelling) {
                                    if (!isCleanupVerified) {
                                        store.interrupt(task.taskId, "Command cleanup is uncertain; workspace lease retained.");
                                    } else if (!isClosed && !isAuthorized()) {
                                        store.interrupt(task.taskId, "The command was aborted when the execution grant ended.");
                                    }
                                    // The cancellation owner records its terminal state after cleanup.
                                } else if (isAuthorized()) {
                                    await extra.taskStore.storeTaskResult(
                                        task.taskId,
                                        result.status === "succeeded" ? "completed" : "failed",
                                        resultPayload(result, hasNoProcessLaunchProof)
                                    );
                                } else {
                                    store.interrupt(task.taskId, "The command was aborted when the execution grant ended.");
                                }
                                return isCleanupVerified;
                            } catch {
                                store.interrupt(task.taskId, "Command subscription could not be settled.");
                                return isCleanupVerified;
                            } finally {
                                if (!detached) extra.signal.removeEventListener("abort", abortRequest);
                                unregisterCancellation();
                                active.delete(task.taskId);
                            }
                        })();
                        return { task };
                    } catch (error) {
                        if (createdTaskId) store.interrupt(createdTaskId, "Command admission ended before launch.");
                        throw error;
                    }
                },
                getTask: (_arguments, extra) => {
                    authorize();
                    return extra.taskStore.getTask(extra.taskId);
                },
                getTaskResult: async (_arguments, extra) => {
                    authorize();
                    return CallToolResultSchema.parse(await extra.taskStore.getTaskResult(extra.taskId));
                }
            }
        );
        commandIds.push(commandId);
    };
    const profileCommands = grantedProfileCommands(grant);
    for (const [commandId, definition] of effective) {
        if (!isLaunchable(definition)) continue;
        const unscoped = profileCommands.get(commandId);
        const select =
            unscoped && grant.currentScopedCommands && grant.scopedCommands?.has(commandId)
                ? (arguments_: Record<string, unknown>) => {
                      const current = grant.currentScopedCommands?.().get(commandId);
                      if (current) return current;
                      if (Object.keys(definition.parameters).some((name) => arguments_[name] !== undefined) || arguments_.paths !== undefined) {
                          throw new Error("The workspace no longer declares the script that scopes this command.");
                      }
                      return unscoped;
                  }
                : () => definition;
        registerCommandTool(commandId, definition, definition.executionClass === "dependency_install", select);
    }
    const runner = effectiveScriptRunner(grant);
    const scriptTool = runner && runScriptAdvertisedDefinition(runner);
    if (scriptTool && isLaunchable(scriptTool)) {
        // A future declaration may be a host_install. Each selected definition
        // still carries its own execution class and transport requirements.
        registerCommandTool(RUN_SCRIPT_COMMAND_ID, scriptTool, true, (arguments_) => {
            const name = arguments_.script;
            const declared = grant.currentScripts?.();
            const current = typeof name === "string" ? declared?.get(name) : undefined;
            if (!current) throw new Error(undeclaredScriptMessage(declared));
            if (!isLaunchable(current)) throw new Error("The workspace's declared script cannot be run in this command scope.");
            return current;
        });
    }
    return {
        cli,
        server,
        commandIds,
        hostedRecovery: createLocalHostedRecovery(store),
        close() {
            if (closing) return closing;
            isClosed = true;
            const executions = active.values().toArray();
            const outstanding = active.keys().toArray();
            const direct = directExecutions.entries().toArray();
            for (const execution of executions) {
                execution.cancelling = true;
                execution.controller.abort();
            }
            for (const [controller] of direct) controller.abort();
            closing = (async () => {
                // A shared service store settles preparations at its connection
                // boundary; an old detached frontend must not reject a new one's.
                if (!grant.taskStore) store.rejectPendingHostedSubmissions();
                await Promise.allSettled([...executions.map((execution) => execution.done), ...direct.map(([, settled]) => settled)]);
                // A command that was still running when the backend closed has an
                // unknown outcome. It is recorded as failed, never as completed.
                for (const taskId of outstanding) {
                    store.interrupt(taskId, "The command was interrupted when the backend closed before it produced a result.");
                }
                await server.close();
            })();
            return closing;
        }
    };
}
