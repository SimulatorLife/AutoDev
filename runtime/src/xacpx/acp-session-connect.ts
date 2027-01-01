import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import {
    type ActiveSession,
    AGENT_METHODS,
    type AgentApp,
    type ClientApp,
    type ClientConnection,
    ndJsonStream,
    PROTOCOL_VERSION,
    RequestError,
    type SendRequestOptions,
    type SessionConfigOption,
    type Stream
} from "@agentclientprotocol/sdk";
import { isRecord } from "@simulatorlife/autodev-core";
import type { AcpProviderLaunchSpec } from "@simulatorlife/autodev-runtime/acp/provider-profiles";
import type { ManagedExecutorBinding } from "@simulatorlife/autodev-runtime/router/routing";
import { recordXacpxStartupAttempt } from "@simulatorlife/autodev-runtime/router/telemetry";
import { mcodeVariantEffort, parseMcodeModelValue, selectMcodeModelValue } from "@simulatorlife/autodev-runtime/shared/mcode-model-value";
import { COPILOT_DEFAULT_MODEL } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

import { didSettleWithin, rejectAfter } from "../shared/bounded-wait.ts";
import { errorMessage } from "../shared/error-message.ts";
import { openManagedTurnReceipt } from "../shared/managed-turn-receipt.ts";
import { writeErrorLine } from "../shared/output.ts";
import { writeAndSyncPrivateRecord } from "../shared/private-record.ts";
import {
    ACP_CANCEL_GRACE_MS,
    ACP_STARTUP_TIMEOUT_MS,
    AcpConfigRejected,
    acpErrorDetail,
    AcpSessionCleanupFailure,
    type AcpStartupFailureKind,
    AcpStartupRejected,
    type AcpStartupStage,
    type AcpTransportConnection,
    type AcpTransportFactory,
    AcpTurnFailure,
    classifyAcpError,
    classifyClaudeModelCheckFailure,
    type LiveAcpSessionHandle,
    type PlanSessionRequest
} from "./acp-errors.ts";
import { createAcpRoleClient } from "./acp-permissions.ts";
import { sweepAntigravitySessionData } from "./antigravity-session-sweep.ts";
import { AcpCompactionCollector } from "./compaction.ts";
import {
    ACP_EXECUTOR_FAILURE_REASONS,
    ACP_EXECUTOR_SETTLED,
    appendExecutorDiagnostic,
    ExecutorCleanupFailure,
    ExecutorStartFailure,
    type ExecutorTicket,
    startExecutor
} from "./executor-supervisor.ts";
import { resolveNativeCodexOrigin } from "./native-codex-origin.ts";
import { AcpToolActivityCollector } from "./tool-activity.ts";

/**
The installed file an ACP launch spawns, or null when the executor is not
installed. `program` is what is spawned -- the vendor CLI, or the Runtime's
own Node for a Runtime-shipped adapter -- and is absolute once the executor
was found; `command` is only the executor's display name and need not be on
the launch PATH (MiniMax Code and the Claude adapter are package entry
scripts, not PATH binaries).
*/
function acpExecutorProgram(launch: Pick<AcpProviderLaunchSpec, "program">): string | null {
    return path.isAbsolute(launch.program) && existsSync(launch.program) ? launch.program : null;
}

/**
Wait for the ACP supervisor to exit and report a failed wait as a cleanup
failure against the cause that made the supervisor unusable. The conversion
lives here so the caller's own flow stays free of error plumbing.
*/
async function waitForSupervisorExitOrFail(wait: Promise<number | null>, cause: unknown): Promise<number | null> {
    try {
        return await wait;
    } catch (cleanupError: unknown) {
        throw new AcpSessionCleanupFailure(cleanupError, {
            stage: "transport",
            kind: "rejected",
            error: cause
        });
    }
}

function settleUnspawnedReceipt(receipt: number | undefined, diagnostics: number | undefined, reason?: string): void {
    if (receipt === undefined) return;
    try {
        writeAndSyncPrivateRecord(receipt, ACP_EXECUTOR_SETTLED);
        appendExecutorDiagnostic(diagnostics, {
            event: "settlement",
            at: new Date().toISOString(),
            outcome: "settled",
            ...(reason !== undefined && { source: "acp" as const, reason })
        });
    } catch (receiptError) {
        throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure("receipt_write_failed"), {
            stage: "transport",
            kind: "rejected",
            error: receiptError
        });
    }
}

/**
Start the executor and wait until it is running. A child that cannot start
(an executor that is not installed, or not executable) reports that as an
`error` event rather than a throw; waiting for `spawn` turns it into a failed
turn instead of an unhandled event that would take the Runtime down.
*/
export async function defaultAcpTransportFactory(...options: Parameters<typeof startAcpTransport>): Promise<AcpTransportConnection> {
    const connection = await startAcpTransport(...options);
    const [{ provider, env }] = options;
    if (provider === "antigravity" && env.HOME) {
        // After the start, so the executor that is running now is seen as in use.
        void sweepAntigravitySessionData(env.HOME, (error) =>
            writeErrorLine(`Expired Antigravity session data was not removed: ${errorMessage(error)}`)
        );
    }
    return connection;
}

async function startAcpTransport(
    launch: AcpProviderLaunchSpec,
    receipt?: number,
    diagnostics?: number,
    binding?: ManagedExecutorBinding
): Promise<AcpTransportConnection> {
    if (acpExecutorProgram(launch) === null) {
        settleUnspawnedReceipt(receipt, diagnostics, "executable_not_found");
        throw new ExecutorStartFailure(`ACP executor '${launch.command}' for provider '${launch.routingProvider}' is not installed.`);
    }
    if (receipt === undefined && !binding) {
        const executor = await startExecutor(launch);
        return {
            target: executorStream(executor.child),
            close: executor.close,
            isAlive: executor.isAlive
        };
    }
    // The supervisor holds the original private receipt inode and (for
    // managed Router workers) the immutable Runtime release lease.
    const isManaged = Boolean(process.env.AUTODEV_ROUTER_WORKER_GENERATION && process.send);
    const managedReceipt = binding ? openManagedTurnReceipt(binding.receiptPath, binding.id) : undefined;
    let child: ChildProcess;
    try {
        child = spawn(
            process.execPath,
            [
                path.join(import.meta.dirname, "executor-supervisor.ts"),
                receipt === undefined ? "--no-receipt" : "--receipt",
                diagnostics === undefined ? "--no-diagnostics" : "--diagnostics",
                ...(binding ? ["--managed-receipt"] : [])
            ],
            {
                detached: true,
                stdio: [
                    "pipe",
                    "pipe",
                    "ignore",
                    "ipc",
                    receipt ?? "ignore",
                    isManaged ? 4 : "ignore",
                    diagnostics ?? "ignore",
                    managedReceipt ?? "ignore"
                ]
            }
        );
    } finally {
        if (managedReceipt !== undefined) closeSync(managedReceipt);
    }
    const exited = Promise.withResolvers<number | null>();
    const startup = Promise.withResolvers<{
        started: boolean;
        notStarted?: boolean;
        message?: string;
    }>();
    let cleanupReason: ConstructorParameters<typeof ExecutorCleanupFailure>[0] | undefined;
    const disconnect = () => {
        if (child.connected) child.disconnect();
    };
    const waitForSupervisorExit = async (): Promise<number | null> => {
        try {
            return await rejectAfter(exited.promise, 20_000, () => new ExecutorCleanupFailure("supervisor_exit_timeout"));
        } finally {
            disconnect();
        }
    };
    child.once("exit", (code) => {
        exited.resolve(code);
        startup.resolve({
            started: false,
            message: "ACP supervisor exited before startup acknowledgement."
        });
    });
    child.on("error", () => {
        // A post-spawn IPC error is not process exit evidence. Keep waiting
        // for the detached supervisor's actual exit or bounded timeout.
        startup.resolve({
            started: false,
            message: "ACP supervisor transport failed."
        });
    });
    child.on("message", (message: unknown) => {
        if (!message || typeof message !== "object") return;
        if ("type" in message && message.type === "started") startup.resolve({ started: true });
        if ("type" in message && message.type === "cleanup_failed" && "reason" in message) {
            cleanupReason = ACP_EXECUTOR_FAILURE_REASONS.find((reason) => reason === message.reason);
        }
        if ("type" in message && message.type === "startup_failed") {
            startup.resolve({
                started: false,
                notStarted: "notStarted" in message && message.notStarted === true,
                message: "message" in message && typeof message.message === "string" ? message.message : "ACP executor startup failed."
            });
        }
    });
    try {
        await once(child, "spawn");
    } catch (error) {
        // No supervisor was spawned and its launch gate never received a start
        // request. The Router still owns the original receipt descriptor.
        settleUnspawnedReceipt(receipt, diagnostics);
        throw new ExecutorStartFailure("ACP supervisor could not spawn.", {
            cause: error
        });
    }
    const target = executorStream(child);
    let acknowledgement: Awaited<typeof startup.promise>;
    try {
        if (binding) {
            if (!child.pid) throw new Error("Managed ACP supervisor PID unavailable.");
            await binding.registerSupervisor(child.pid);
        }
        await rejectAfter(
            new Promise<void>((resolve, reject) => {
                child.send({ type: "start", launch }, (error) => (error ? reject(error) : resolve()));
            }),
            10_000,
            () => new Error("ACP supervisor start message deadline elapsed.")
        );
        acknowledgement = await rejectAfter(startup.promise, 20_000, () => new Error("ACP supervisor startup acknowledgement deadline elapsed."));
    } catch (error) {
        disconnect();
        // A lost start acknowledgement is not necessarily uncertain cleanup:
        // the supervisor can still settle its gate/executor on IPC disconnect.
        const code = await waitForSupervisorExitOrFail(waitForSupervisorExit(), error);
        if (code === 0) {
            throw new ExecutorStartFailure("ACP supervisor startup failed before prompt submission; executor settled.", { cause: error });
        }
        throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure(cleanupReason ?? "supervisor_exit_unknown"), {
            stage: "transport",
            kind: "rejected",
            error
        });
    }
    if (!acknowledgement.started) {
        disconnect();
        const message = acknowledgement.message ?? "ACP executor startup failed.";
        const error = new Error(message);
        const code = await waitForSupervisorExitOrFail(waitForSupervisorExit(), error);
        // No prompt can have been sent while startup was unacknowledged.
        if (code === 0) {
            throw new ExecutorStartFailure(message);
        }
        throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure(cleanupReason ?? "supervisor_exit_unknown"), {
            stage: "transport",
            kind: "rejected",
            error
        });
    }
    let isRetiring = false;
    let closing: Promise<void> | undefined;
    const runSupervisorClose = async (): Promise<void> => {
        try {
            // Keep IPC connected for the supervisor's fixed diagnostic. A lost
            // IPC channel still closes its launch gate and starts cleanup.
            if (child.connected) {
                try {
                    child.send({ type: "close" }, (error) => {
                        if (error) disconnect();
                    });
                } catch {
                    disconnect();
                }
            }
            const code = await waitForSupervisorExit();
            if (code !== 0) throw new ExecutorCleanupFailure(cleanupReason ?? "supervisor_exit_unknown");
        } catch (error: unknown) {
            // The supervisor can settle after the caller's deadline. A rejected
            // wait must not permanently cache a stale settlement result.
            closing = undefined;
            throw error;
        }
    };
    return {
        target,
        isAlive: () => child.exitCode === null && child.signalCode === null && !isRetiring,
        close: () => {
            isRetiring = true;
            closing ??= runSupervisorClose();
            return closing;
        }
    };
}

function executorStream(child: ChildProcess): Stream {
    if (!child.stdin || !child.stdout) throw new Error("ACP executor did not open stdio pipes.");
    return ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
}

/**
A Runtime dependency's bin shim, from the dependency tree this module
resolves through -- the installed Runtime's protected closure, never a
configured repository root.
*/
function connectAgentAppTarget(client: ClientApp, target: AgentApp): ClientConnection {
    return client.connect(target);
}

function connectStreamTarget(client: ClientApp, target: Stream): ClientConnection {
    return client.connect(target);
}

function findAcpModelOption(list: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
    return list?.find((candidate) => candidate.id === "model" || candidate.category === "model");
}

function findAcpEffortOption(list: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
    return list?.find((candidate) => candidate.id === "reasoning_effort" || candidate.id === "effort" || candidate.category === "thought_level");
}

function acpOptionValues(candidate: SessionConfigOption | undefined): string[] {
    if (candidate?.type !== "select") return [];
    return candidate.options.flatMap((entry) => ("value" in entry ? [entry.value] : entry.options.map((nested) => nested.value)));
}

function hasAcpOptionValue(candidate: SessionConfigOption | undefined, value: string): boolean {
    return acpOptionValues(candidate).includes(value);
}

/**
The model the provider confirmed for a session.

The provider's own configuration carries it: the model option's current
value is what the adapter says it serves. A transport that publishes no
configuration confirms no model, and the served model stays unknown.
*/
function confirmedAcpModel(options: readonly SessionConfigOption[] | null | undefined, launch: AcpProviderLaunchSpec): string | null {
    const option = findAcpModelOption(options);
    if (option?.type !== "select") return null;
    return launch.provider === "mcode" ? (parseMcodeModelValue(option.currentValue)?.model ?? null) : option.currentValue;
}

/**
Resolve the allocated route to the actual provider-qualified option value.
*/
function mcodeModelValue(candidate: SessionConfigOption | undefined, launch: AcpProviderLaunchSpec): string | undefined {
    const current = candidate?.type === "select" ? candidate.currentValue : undefined;
    return selectMcodeModelValue(acpOptionValues(candidate), current, launch.model, launch.routingProvider, launch.reasoningEffort);
}

function isAcpOptionValueSelected(candidate: SessionConfigOption | undefined, value: string): boolean {
    return candidate?.type === "select" && candidate.currentValue === value;
}

function resolveAllocatedModelAndEffort(
    launch: AcpProviderLaunchSpec,
    initialModelOption: SessionConfigOption | undefined,
    initialEffortOption: SessionConfigOption | undefined,
    isRequireModelOption: boolean
): { desiredModel: string; desiredEffort: string | null | undefined } {
    let desiredModel = launch.model;
    let desiredEffort = launch.reasoningEffort;
    // Claude accepts a literal allocated model id, never a compound option
    // inferred from its version suffix.
    if (launch.provider === "claude") return { desiredModel, desiredEffort };
    if (launch.provider === "mcode" && (isRequireModelOption || initialModelOption?.type === "select")) {
        const qualifiedModel = mcodeModelValue(initialModelOption, launch);
        if (qualifiedModel === undefined) {
            throw new AcpConfigRejected(
                `${launch.routingProvider} ACP cannot select allocated provider-qualified model '${desiredModel}'.`,
                "model_not_offered"
            );
        }
        return { desiredModel: qualifiedModel, desiredEffort };
    }
    if (initialModelOption?.type !== "select" || hasAcpOptionValue(initialModelOption, desiredModel)) {
        return { desiredModel, desiredEffort };
    }
    // Some ACP adapters (e.g. Antigravity) separate compound Router model ids
    // like `gemini-4-hydrogen-medium` into a base `model` option plus a
    // `thought_level` option.
    const lastDash = desiredModel.lastIndexOf("-");
    if (lastDash > 0 && lastDash < desiredModel.length - 1) {
        const baseModel = desiredModel.slice(0, lastDash);
        const effortSuffix = desiredModel.slice(lastDash + 1);
        if (
            hasAcpOptionValue(initialModelOption, baseModel) &&
            hasAcpOptionValue(initialEffortOption, effortSuffix) &&
            (!desiredEffort || desiredEffort === effortSuffix)
        ) {
            desiredModel = baseModel;
            desiredEffort = effortSuffix;
        }
    }
    return { desiredModel, desiredEffort };
}

async function applyAcpConfigOption(
    connection: ClientConnection,
    sessionId: string,
    launch: AcpProviderLaunchSpec,
    label: "model" | "reasoning_effort",
    findOption: (list: readonly SessionConfigOption[] | null | undefined) => SessionConfigOption | undefined,
    desired: string,
    currentOptions: SessionConfigOption[] | null | undefined,
    optionsForRequest?: SendRequestOptions
): Promise<SessionConfigOption[] | null | undefined> {
    const option = findOption(currentOptions);
    // The patched Claude adapter proves a versioned model against the native
    // CLI after an explicit selection. A session/new value (even if exact)
    // or an echoed config request cannot substitute for that fresh proof.
    const requiresVerifiedClaudeModel = launch.provider === "claude" && label === "model" && desired.startsWith("claude-");
    if (!requiresVerifiedClaudeModel && isAcpOptionValueSelected(option, desired)) return currentOptions;

    const setting = label === "model" ? "model" : "effort";
    // Claude ACP resolves an exact model id that its option does not list, and
    // refuses one the session cannot use.
    const isUnlistedAccepted = launch.provider === "claude" && label === "model";
    if (!option || (!isUnlistedAccepted && !hasAcpOptionValue(option, desired))) {
        throw new AcpConfigRejected(`${launch.provider} ACP cannot select allocated ${label}.`, `${setting}_not_offered`);
    }
    let updatedOptions: SessionConfigOption[] | null | undefined;
    try {
        const response = await connection.agent.request(
            AGENT_METHODS.session_set_config_option,
            {
                sessionId,
                configId: option.id,
                value: desired,
                ...(requiresVerifiedClaudeModel && { _meta: { autodev: { requireExactModel: true } } })
            },
            optionsForRequest
        );
        updatedOptions = response.configOptions;
    } catch (error) {
        // Do not publish arbitrary RPC error payloads (which may include
        // credentials). Keep authoritative provider classification separate
        // from the fact that the configuration request itself failed.
        optionsForRequest?.cancellationSignal?.throwIfAborted();
        const diagnostic =
            classifyAcpError(launch.provider, error, launch.routingProvider) ??
            (requiresVerifiedClaudeModel ? classifyClaudeModelCheckFailure(error) : null);
        // An adapter that answered is running. Without a more specific
        // diagnosis its refusal concerns only the allocated model.
        // Any other error means no answer came, so the provider is unavailable.
        const isRefusal = error instanceof RequestError;
        throw new AcpConfigRejected(
            `${launch.provider} ACP rejected allocated ${label} configuration.`,
            diagnostic?.failureClass === "model_unavailable" ? "model_usage_limited" : `${setting}_request_rejected`,
            diagnostic ?? (isRefusal ? undefined : new AcpTurnFailure("ACP configuration request was not answered.", null, "", "unavailable"))
        );
    }
    const updatedOption = findOption(updatedOptions);
    const proof = updatedOption?._meta?.autodev;
    const isVerifiedClaudeModel = isRecord(proof) && proof.source === "cli_get_settings" && proof.appliedModel === desired;
    if (!isAcpOptionValueSelected(updatedOption, desired) || (requiresVerifiedClaudeModel && !isVerifiedClaudeModel)) {
        throw new AcpConfigRejected(`${launch.provider} ACP did not confirm allocated ${label}.`, `${setting}_not_confirmed`);
    }
    return updatedOptions;
}

/**
Confirm the ACP adapter's negotiated session model and reasoning effort before
any task is sent. The launch override prevents inheritance of a stale global
model; the ACP selector catches an adapter that substitutes another model. The
allocated id is always what is requested: a family alias names whichever
version is newest, so requesting one would be the substitution.
*/
async function confirmAcpSessionAllocation(
    connection: ClientConnection,
    activeSession: ActiveSession,
    launch: AcpProviderLaunchSpec,
    observe: (summary: string) => void,
    optionsForRequest?: SendRequestOptions
): Promise<string | null> {
    let options = activeSession.newSessionResponse.configOptions;
    // Older transports may omit config options; the documented launch
    // override remains the model input in that case, and no model is
    // confirmed by the provider.
    // A model-API provider's host must confirm the allocated model: the host
    // also serves its own models, so an unconfirmed session could run one.
    const isModelApiTurn = launch.modelApi !== null;
    // mcode's managed launch supplies a profile, not a model/effort
    // override. Its session configuration is the only allocation authority.
    const isMcode = launch.provider === "mcode";
    // The pinned Claude adapter can normalize an exact request to a family
    // alias even when the version is unknown. Its launch environment and
    // an acknowledged request do not establish the served model identity.
    const isClaude = launch.provider === "claude";
    if (!options && !isModelApiTurn && !isMcode && !isClaude) {
        observe("ACP session configuration not advertised; allocation confirmation unobserved");
        return null;
    }

    const isRequireModelOption = launch.provider === "codex" || isModelApiTurn || isMcode;
    const initialModelOption = findAcpModelOption(options);
    const initialEffortOption = findAcpEffortOption(options);
    const { desiredModel, desiredEffort } = resolveAllocatedModelAndEffort(launch, initialModelOption, initialEffortOption, isRequireModelOption);

    const shouldCheckModel =
        isClaude ||
        isRequireModelOption ||
        (initialModelOption?.type === "select" && (launch.provider !== "copilot" || launch.model !== COPILOT_DEFAULT_MODEL));
    if (shouldCheckModel) {
        options = await applyAcpConfigOption(
            connection,
            activeSession.sessionId,
            launch,
            "model",
            findAcpModelOption,
            desiredModel,
            options,
            optionsForRequest
        );
    }
    const confirmedModelOption = findAcpModelOption(options);
    // A model change can introduce or replace its effort selector.
    // Resolve it against the adapter's updated options, not the old model.
    const shouldCheckEffort = Boolean(desiredEffort && (isRequireModelOption || findAcpEffortOption(options)?.type === "select"));
    // A model without an effort selector states its effort in the confirmed model value.
    const isEffortInModel =
        isMcode &&
        findAcpEffortOption(options) === undefined &&
        confirmedModelOption?.type === "select" &&
        mcodeVariantEffort(confirmedModelOption.currentValue) === desiredEffort;
    if (shouldCheckEffort && desiredEffort && !isEffortInModel) {
        options = await applyAcpConfigOption(
            connection,
            activeSession.sessionId,
            launch,
            "reasoning_effort",
            findAcpEffortOption,
            desiredEffort,
            options,
            optionsForRequest
        );
    }
    // Changing effort must not silently change the model.
    if (shouldCheckModel) {
        const model = findAcpModelOption(options);
        if (model?.type !== "select" || model.currentValue !== confirmedModelOption?.currentValue) {
            throw new AcpConfigRejected(`${launch.provider} ACP changed the allocated model during configuration.`, "model_changed");
        }
    }
    observe(
        shouldCheckModel
            ? shouldCheckEffort
                ? "ACP allocation confirmed: model and reasoning effort"
                : desiredEffort
                  ? "ACP allocation confirmed: model; reasoning effort unobserved"
                  : "ACP allocation confirmed: model"
            : shouldCheckEffort
              ? "ACP allocation confirmed: reasoning effort; model unobserved"
              : "ACP session allocation confirmation unobserved"
    );
    return confirmedAcpModel(options, launch);
}

/** Read-only ACP auth capability. An explicit unauthenticated verdict is
a pre-task rejection; unknown, unsupported and failed probes are not.
Keep probing bounded independently of the provider's implementation.
*/
async function verifyAcpAuthentication(connection: ClientConnection, capabilities: unknown, startupSignal: AbortSignal): Promise<void> {
    if (!isRecord(capabilities) || !isRecord(capabilities.auth) || !isRecord(capabilities.auth.status)) return;
    let status: unknown;
    try {
        status = await connection.agent.request(
            "auth/status",
            {},
            {
                cancellationSignal: AbortSignal.any([startupSignal, AbortSignal.timeout(7000)]),
                stopWaitingOnCancel: true
            }
        );
    } catch (error) {
        startupSignal.throwIfAborted();
        if (error instanceof RequestError && error.code === RequestError.authRequired().code) throw error;
        // A failed status probe is not evidence that the user is logged out.
        return;
    }
    if (isRecord(status) && status.state === "unauthenticated") throw RequestError.authRequired();
}

/**
Dispose only local SDK resources; this is not executor settlement.
*/
export function disposeAcpClient(connection: ClientConnection | undefined, activeSession?: ActiveSession, cause?: unknown): unknown {
    let sdkFailure: unknown;
    try {
        activeSession?.dispose();
    } catch (error) {
        sdkFailure = error;
    }
    try {
        connection?.close(cause);
    } catch (error) {
        sdkFailure ??= error;
    }
    return sdkFailure;
}

/** The owned transport's settlement is the cleanup authority. Never allow
a local SDK close exception to skip or override verified process cleanup. */
async function disposeAcpTransport(
    transport: AcpTransportConnection,
    connection: ClientConnection | undefined,
    activeSession?: ActiveSession,
    cause?: unknown
): Promise<void> {
    const sdkFailure = disposeAcpClient(connection, activeSession, cause);
    if (transport.close) {
        await transport.close();
    } else if (sdkFailure !== undefined) {
        // In-memory SDK transports have no independent executor close hook.
        throw sdkFailure;
    }
}

async function openAcpTransportWithTelemetry(
    request: PlanSessionRequest,
    launch: AcpProviderLaunchSpec,
    acpTransportFactory: AcpTransportFactory,
    ticket: ExecutorTicket | undefined,
    signal: AbortSignal | undefined,
    binding: ManagedExecutorBinding | undefined
): Promise<AcpTransportConnection> {
    try {
        return await acpTransportFactory(launch, ticket?.receipt, ticket?.diagnostics, binding);
    } catch (error) {
        const isSettledRejection = error instanceof ExecutorStartFailure;
        const isCleanupFailure = error instanceof AcpSessionCleanupFailure || error instanceof ExecutorCleanupFailure;
        let cleanup: "verified" | "failed" | "unverified" = "unverified";
        let failureClass: string | null = signal?.aborted ? "cancelled" : null;
        if (isCleanupFailure) {
            cleanup = "failed";
            failureClass = "cleanup_failed";
        } else if (isSettledRejection) {
            cleanup = "verified";
            failureClass ??= "unavailable";
        }
        recordXacpxStartupAttempt({
            provider: launch.routingProvider,
            model: launch.model,
            sessionId: request.sessionId,
            stage: "transport",
            failureClass,
            cleanup,
            fallback: isSettledRejection && !signal?.aborted ? "eligible" : "not_eligible"
        });
        if (isSettledRejection) {
            throw new AcpStartupRejected(error.message, null, "", "unavailable");
        }
        throw error;
    }
}

async function handleAcpStartupFailure(context: {
    readonly error: unknown;
    readonly stage: AcpStartupStage;
    readonly request: PlanSessionRequest;
    readonly launch: AcpProviderLaunchSpec;
    readonly transport: AcpTransportConnection;
    readonly connection: ClientConnection | undefined;
    readonly signal: AbortSignal | undefined;
    readonly startupSignal: AbortSignal;
    readonly observe: (summary: string) => void;
}): Promise<never> {
    const { error, stage, request, launch, transport, connection, signal, startupSignal, observe } = context;
    const kind: AcpStartupFailureKind = signal?.aborted ? "cancelled" : startupSignal.aborted ? "deadline" : "rejected";
    const configReason = error instanceof AcpConfigRejected ? error.reason : undefined;
    const configDetail = configReason ? ` (${configReason})` : "";
    observe(`ACP startup ${kind} at ${stage}${configDetail}; verifying executor cleanup`);
    try {
        await disposeAcpTransport(transport, connection, undefined, error);
    } catch (cleanupError) {
        recordXacpxStartupAttempt({
            provider: launch.routingProvider,
            model: launch.model,
            sessionId: request.sessionId,
            stage,
            failureClass: "cleanup_failed",
            cleanup: "failed",
            fallback: "not_eligible",
            ...(configReason && { configurationReason: configReason })
        });
        throw new AcpSessionCleanupFailure(cleanupError, { stage, kind, error });
    }
    // A startup deadline before prompt submission with verified cleanup
    // is a safe pre-work rejection, not an uncertain or replayed turn.
    if (kind === "deadline") {
        recordXacpxStartupAttempt({
            provider: launch.routingProvider,
            model: launch.model,
            sessionId: request.sessionId,
            stage,
            failureClass: "timeout",
            cleanup: "verified",
            fallback: "eligible"
        });
        throw new AcpStartupRejected(`ACP startup deadline elapsed at ${stage}; executor settled.`, null, "", "timeout");
    }
    // The task has not been submitted and transport cleanup is verified.
    // Any non-cancelled pre-prompt startup failure (classified or generic)
    // is a safe pre-work rejection eligible for provider fallback.
    const detail = acpErrorDetail(error);
    const diagnostic = classifyAcpError(launch.provider, error, launch.routingProvider);
    const isClassifiedRetryable = Boolean(diagnostic && (diagnostic.failureClass || diagnostic.limit));
    const isPrePromptFallback = kind !== "cancelled";
    const effectiveFailureClass = kind === "cancelled" ? "cancelled" : (diagnostic?.failureClass ?? (isPrePromptFallback ? "unavailable" : null));
    recordXacpxStartupAttempt({
        provider: launch.routingProvider,
        model: launch.model,
        sessionId: request.sessionId,
        stage,
        failureClass: effectiveFailureClass,
        cleanup: "verified",
        fallback: isPrePromptFallback ? "eligible" : "not_eligible",
        ...(configReason && { configurationReason: configReason })
    });
    if (isClassifiedRetryable && diagnostic) {
        let failureDetail = detail;
        if (configReason) failureDetail = `ACP startup rejected at ${stage}${configDetail}; executor settled.`;
        else if (diagnostic.failureClass === "tool_channel_unavailable") failureDetail = diagnostic.message;
        throw new AcpStartupRejected(failureDetail, diagnostic.limit, diagnostic.partialOutput, diagnostic.failureClass, diagnostic.status);
    }
    if (isPrePromptFallback) {
        throw new AcpStartupRejected(`ACP startup failed at ${stage}; executor settled: ${detail}`, null, "", "unavailable");
    }
    throw error;
}

export async function connectLiveAcpSession(
    request: PlanSessionRequest,
    launch: AcpProviderLaunchSpec,
    acpTransportFactory: AcpTransportFactory,
    ticket?: ExecutorTicket,
    signal?: AbortSignal,
    observe: (summary: string) => void = () => {},
    binding?: ManagedExecutorBinding
): Promise<LiveAcpSessionHandle> {
    const transport = await openAcpTransportWithTelemetry(request, launch, acpTransportFactory, ticket, signal, binding);
    let connection: ClientConnection | undefined;
    let stage: AcpStartupStage = "initialize";
    // Keep cooperative cancellation during negotiation, but stop waiting for
    // an adapter that never answers. Closing the transport below is still
    // required; the SDK cancellation is not evidence of executor settlement.
    const cancellation = new AbortController();
    let cancelDeadline: NodeJS.Timeout | undefined;
    const onAbort = () => {
        cancelDeadline = setTimeout(() => cancellation.abort(signal?.reason), ACP_CANCEL_GRACE_MS);
        cancelDeadline.unref();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const startupSignal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(ACP_STARTUP_TIMEOUT_MS)]);
    const optionsForRequest: SendRequestOptions = {
        cancellationSignal: startupSignal,
        stopWaitingOnCancel: true
    };
    try {
        const client = createAcpRoleClient(request.role, `autodev-xacpx-${launch.provider}`);
        connection = "builder" in transport.target ? connectAgentAppTarget(client, transport.target) : connectStreamTarget(client, transport.target);
        observe("ACP initialize; awaiting adapter handshake");
        const initialized = await connection.agent.request(
            AGENT_METHODS.initialize,
            {
                protocolVersion: PROTOCOL_VERSION,
                // The compaction contract is the one session capability the
                // Runtime consumes: an agent that supports it reports every
                // context compaction it runs, and the Runtime publishes what
                // the agent reported. An agent that does not implement it is
                // unaffected by the advertisement.
                clientCapabilities: { session: { compaction: {} } }
            },
            optionsForRequest
        );
        signal?.throwIfAborted();
        stage = "auth_status";
        observe("ACP authentication capability check");
        await verifyAcpAuthentication(connection, initialized.agentCapabilities, startupSignal);
        signal?.throwIfAborted();
        startupSignal.throwIfAborted();
        stage = "session_new";
        observe("ACP session/new; awaiting provider and MCP initialization");
        const activeSession = await connection.agent
            .buildSession({
                cwd: launch.cwd,
                mcpServers: [...launch.acpMcpServers],
                ...(launch.sessionMeta && { _meta: launch.sessionMeta })
            })
            .start(optionsForRequest);
        signal?.throwIfAborted();
        startupSignal.throwIfAborted();
        stage = "configuration";
        observe("ACP session configuration; verifying allocated model and effort");
        const servedModel = await confirmAcpSessionAllocation(connection, activeSession, launch, observe, optionsForRequest);
        signal?.throwIfAborted();
        startupSignal.throwIfAborted();
        const nativeCodexOrigin = resolveNativeCodexOrigin(
            launch,
            initialized.agentInfo,
            activeSession.sessionId,
            activeSession.meta,
            acpTransportFactory === defaultAcpTransportFactory
        );
        return {
            transport,
            ...(nativeCodexOrigin && { nativeCodexOrigin }),
            ...(binding && { executorId: binding.id }),
            connection,
            activeSession,
            acpSessionId: activeSession.sessionId,
            compactions: new AcpCompactionCollector(),
            toolActivity: new AcpToolActivityCollector(),
            servedModel,
            systemPrompt: launch.systemPrompt,
            injectSystemPromptOnFirstTurn: launch.isolation.systemPromptInjection === "initial_turn",
            promptSent: false
        };
    } catch (error) {
        return await handleAcpStartupFailure({
            error,
            stage,
            request,
            launch,
            transport,
            connection,
            signal,
            startupSignal,
            observe
        });
    } finally {
        clearTimeout(cancelDeadline);
        signal?.removeEventListener("abort", onAbort);
    }
}

export async function closeLiveAcpSession(live: LiveAcpSessionHandle): Promise<void> {
    // Agent may already have closed the session or not implement session/close;
    // a rejection or a missed deadline both proceed to local disposal.
    try {
        // Calling an already closed SDK connection can throw synchronously.
        // Regardless of its close acknowledgement, settle the owning executor.
        await didSettleWithin(
            (async () => {
                await live.connection.agent.request(AGENT_METHODS.session_close, {
                    sessionId: live.acpSessionId
                });
            })(),
            2000
        );
    } finally {
        await disposeAcpTransport(live.transport, live.connection, live.activeSession);
    }
}
