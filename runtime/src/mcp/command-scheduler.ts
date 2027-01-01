/**
One Runtime Commands service-owned scheduler. Each submission is an
independently authorized subscriber; a running execution owns its recovery
guard until verified settlement. Never use caller-supplied equivalence keys.
*/
import type { CommandSchedulerEvidence } from "@simulatorlife/autodev-core";
import { arePathsOverlapping } from "@simulatorlife/autodev-data/files";

import type { SupervisedCommandProgress } from "./command-supervisor.ts";
import {
    type CommandInputCoverage,
    type CommandInputObservationDiagnostics,
    type CommandInputObservationFailure,
    type CommandResult,
    isWorkspaceChangePossible,
    unchangedCommandInputProofKey
} from "./commands-catalogue.ts";
import type { CommandWorkspaceLease } from "./commands-server.ts";

export interface CommandInputObservation {
    /**
  Configured only for commands allowed to share equivalent executions.
  */
    readonly coalescingKey?: string;
    /**
  Null means the complete relevant inputs could not be observed.
  */
    revision(signal: AbortSignal): Promise<string | null>;
    /**
  The inputs this observation covers. A later observation of the same
  coverage is comparable with this revision; a command may prove execution
  equivalence without a coverage a goal completion path can re-observe.
  */
    readonly coverage?: CommandInputCoverage;
    /**
  The exact workspace and installed dependency roots this admission will
  enforce in the command's Seatbelt profile, when command-aware coverage is
  complete. This remains in-process and is not part of the command receipt.
  */
    readonly workspaceReadRoots?: readonly string[];
    /**
  Bounded reason from this submission's most recent observation.
  */
    failure?(): CommandInputObservationFailure | undefined;
    diagnostics?(): CommandInputObservationDiagnostics | undefined;
}

export type CommandSchedulingEvent = "queued" | "observing_inputs" | "execute" | "join" | "reject" | "detach" | "settle";

export type SettleWorkspaceCommand = (result: {
    readonly mayHaveChanged: boolean;
    readonly cleanupVerified: boolean;
    readonly unchangedInputProofKey?: string;
    readonly settledAt?: string;
}) => void;

export interface ScheduledCommand {
    readonly workspace: string;
    readonly commandId: string;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly readOnly?: boolean;
    readonly inputObservation?: CommandInputObservation;
    readonly authorize: () => void;
    readonly acquire: () => CommandWorkspaceLease | null;
    readonly describeBlock?: () => string;
    readonly reconcileSettled?: () => boolean;
    readonly beginWorkspaceCommand?: (workspace: string) => SettleWorkspaceCommand;
    readonly run: (
        signal: AbortSignal,
        lease: CommandWorkspaceLease,
        cleanupUncertain: () => void,
        onProgress?: (progress: SupervisedCommandProgress) => void
    ) => Promise<CommandResult>;
    readonly observeCleanup?: (isVerified: boolean) => void;
    readonly observeScheduling?: (event: CommandSchedulingEvent, elapsedMs: number) => void;
    readonly observeProgress?: (progress: SupervisedCommandProgress) => void;
}

export interface ScheduledCommandOutcome {
    readonly result: CommandResult;
    /**
  For a detached subscriber, this describes its own settlement only.
  */
    readonly cleanupVerified: boolean;
    readonly settledAt?: string;
    /**
    Positive scheduler proof that this submission never launched or joined a subprocess.
    */
    readonly noProcessLaunched?: true;
}

interface PendingCommand {
    readonly request: ScheduledCommand;
    readonly started: number;
    readonly resolve: (outcome: ScheduledCommandOutcome) => void;
    readonly detach: () => void;
    readonly observation: AbortController;
    attemptedJoin?: RunningCommand;
    checking: boolean;
    execution?: RunningCommand;
    cancellation?: "cancelled" | "timed_out";
    settled: boolean;
}

interface RunningCommand {
    readonly first: PendingCommand;
    readonly members: Set<PendingCommand>;
    readonly controller: AbortController;
    revision: string | null;
    accepting: boolean;
    phase: "observing_inputs" | "executing" | "cleaning_up";
    lastProgress?: SupervisedCommandProgress;
}

/**
The mutable state of one running execution: what the run observed, whether it
started, and which recovery guard it holds.
*/
interface ExecutionState {
    isCleanupVerified: boolean;
    isDeadlineExpired: boolean;
    isCommandStarted: boolean;
    lease: CommandWorkspaceLease | null;
    settleWorkspaceCommand: SettleWorkspaceCommand | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
}

/**
What a gateway replacement drain reports: whether the scheduler has nothing
left to settle, and the latest deadline (performance clock) of a running
execution, after which its own timeout would already have ended it.
*/
export interface CommandSchedulerQuiescence {
    readonly quiescent: boolean;
    readonly activeExecutions: number;
    readonly latestDeadline: number | null;
}

/**
Admission ends a request that would need a new execution while the gateway
is being replaced. Nothing ran, so resubmitting it is safe.
*/
const REPLACEMENT_NOT_STARTED_MESSAGE =
    "Command not started: the service that runs commands is being replaced by an installation. Nothing ran; resubmit it once the installation finishes.";

/**
The phase a running command reports.

The assignment lives in its own function: a settlement that follows an await
must not write a phase into an execution record it read before the await.
*/
function setExecutionPhase(execution: RunningCommand, phase: RunningCommand["phase"]): void {
    execution.phase = phase;
}

const MAX_PENDING = 64;
const MAX_RUNNING = 8;
const MAX_SUBSCRIBERS = 16;

function failure(
    request: Pick<ScheduledCommand, "commandId">,
    status: CommandResult["status"],
    stderr: string,
    started: number
): ScheduledCommandOutcome {
    return {
        cleanupVerified: true,
        result: {
            commandId: request.commandId,
            status,
            exitCode: null,
            durationMs: Math.round(performance.now() - started),
            stdout: "",
            stderr,
            outputTruncated: false
        }
    };
}

/**
A queued or prelaunch settlement may carry positive nonlaunch proof only
while cleanup remains verified; an ambiguous launched result cannot acquire it.
*/
function noProcessLaunch(outcome: ScheduledCommandOutcome): ScheduledCommandOutcome {
    return outcome.cleanupVerified ? { ...outcome, noProcessLaunched: true } : outcome;
}

/**
The outcome of a command refused before it was scheduled.
*/
export function refusedCommandOutcome(commandId: string, reason: string): ScheduledCommandOutcome {
    return noProcessLaunch(failure({ commandId }, "failed", reason, performance.now()));
}

/**
Confined inspection cannot mutate workspace, scratch or cache. It observes
the live tree, not a transactional snapshot, and need not wait for writers.
*/
function areConflicting(left: ScheduledCommand, right: ScheduledCommand): boolean {
    return !left.readOnly && !right.readOnly && arePathsOverlapping(left.workspace, right.workspace);
}

function observe(request: ScheduledCommand, event: CommandSchedulingEvent, started: number): void {
    try {
        request.observeScheduling?.(event, Math.max(0, performance.now() - started));
    } catch {
        // Observation must never alter admission or ownership.
    }
}

function canAuthorize(request: ScheduledCommand): boolean {
    try {
        request.authorize();
        return true;
    } catch {
        return false;
    }
}

function setExecutionRevision(execution: RunningCommand, revision: string | null): void {
    execution.revision = revision;
}

function stopAcceptingMembers(execution: RunningCommand): void {
    execution.accepting = false;
}

/**
Authorization may synchronously revoke and detach a subscriber.
*/
function isAuthorizedMember(execution: RunningCommand, member: PendingCommand): boolean {
    return (
        execution.members.has(member) &&
        !member.observation.signal.aborted &&
        canAuthorize(member.request) &&
        execution.members.has(member) &&
        !member.observation.signal.aborted
    );
}

async function readRevision(request: ScheduledCommand, signal: AbortSignal): Promise<string | null> {
    try {
        return signal.aborted ? null : ((await request.inputObservation?.revision(signal)) ?? null);
    } catch {
        return null;
    }
}

/**
Read-only execution has no mutation recovery guard to record or release.
*/
const inspectionGuard: CommandWorkspaceLease = {
    noteCommand() {},
    release() {}
};

/**
FIFO among conflicting queued requests. Confined read-only inspections
remain available during mutations and recovery quarantine, subject to
bounded host capacity. Recovery quarantine protects conflicting writes.
*/
export class CommandScheduler {
    private readonly queued: PendingCommand[] = [];
    private readonly running = new Set<RunningCommand>();
    private readonly uncertain = new Set<string>();
    private pendingCount = 0;
    private draining = false;
    private quiescing = false;
    private closing: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    private joinChecks = 0;
    private executionStarts = 0;
    private joinedRequests = 0;

    private resolveClose(): void {
        if (this.closing && this.pendingCount === 0 && this.running.size === 0 && this.joinChecks === 0) this.closing.resolve();
    }

    private finish(pending: PendingCommand, outcome: ScheduledCommandOutcome): void {
        if (pending.settled) return;
        pending.settled = true;
        pending.observation.abort();
        pending.detach();
        this.pendingCount--;
        observe(pending.request, "settle", pending.started);
        pending.resolve(pending.execution === undefined ? noProcessLaunch(outcome) : outcome);
        this.resolveClose();
    }

    private dequeue(pending: PendingCommand): void {
        const index = this.queued.indexOf(pending);
        if (index !== -1) this.queued.splice(index, 1);
    }

    private cancel(pending: PendingCommand, status: "cancelled" | "timed_out"): void {
        if (pending.settled || pending.cancellation) return;
        const execution = pending.execution;
        if (status === "timed_out" && execution?.phase === "cleaning_up") {
            // The subprocess already returned its actual outcome. A deadline
            // during independent freshness verification limits the proof, not
            // the command result. Keep the subscriber until settlement, and
            // continue to enforce explicit cancellation and authorization.
            pending.observation.abort();
            return;
        }
        pending.cancellation = status;
        pending.observation.abort();
        if (execution && execution.members.size === 1) {
            // Last subscriber: acknowledge only after the real process settles.
            execution.accepting = false;
            execution.controller.abort();
            return;
        }
        this.dequeue(pending);
        execution?.members.delete(pending);
        observe(pending.request, "detach", pending.started);
        this.finish(
            pending,
            failure(
                pending.request,
                status,
                execution ? "Command subscription ended; shared execution continues." : "Command ended while queued.",
                pending.started
            )
        );
        this.drain();
    }

    private joinCandidate(pending: PendingCommand): RunningCommand | null {
        const coalescingKey = pending.request.inputObservation?.coalescingKey;
        if (coalescingKey === undefined) return null;
        return (
            [...this.running].find(
                (execution) =>
                    execution.accepting &&
                    execution.revision !== null &&
                    execution.members.size < MAX_SUBSCRIBERS &&
                    execution.first.request.workspace === pending.request.workspace &&
                    execution.first.request.commandId === pending.request.commandId &&
                    execution.first.request.inputObservation?.coalescingKey === coalescingKey &&
                    execution.first.request.readOnly === pending.request.readOnly &&
                    pending.attemptedJoin !== execution
            ) ?? null
        );
    }

    private async tryJoin(pending: PendingCommand, execution: RunningCommand): Promise<void> {
        pending.checking = true;
        this.joinChecks++;
        pending.attemptedJoin = execution;
        try {
            const revision = await readRevision(pending.request, pending.observation.signal);
            const index = this.queued.indexOf(pending);
            if (index === -1 || pending.settled) return;
            if (
                revision !== null &&
                revision === execution.revision &&
                execution.accepting &&
                this.running.has(execution) &&
                execution.members.size < MAX_SUBSCRIBERS &&
                canAuthorize(pending.request) &&
                !pending.settled &&
                !pending.cancellation &&
                this.queued.slice(0, index).every((item) => !areConflicting(item.request, pending.request))
            ) {
                this.dequeue(pending);
                pending.execution = execution;
                execution.members.add(pending);
                this.joinedRequests++;
                observe(pending.request, "join", pending.started);
            }
        } finally {
            pending.checking = false;
            this.joinChecks--;
            this.resolveClose();
            this.drain();
        }
    }

    /**
    Whether another workspace's uncertain cleanup blocks this command.

    A read-only command never conflicts. The block is released when the only
    conflicting workspace reconciles its own settlement.
    */
    private hasUncertainCleanupConflict(request: ScheduledCommand): boolean {
        if (request.readOnly) return false;
        const conflicting = [...this.uncertain].filter((workspace) => arePathsOverlapping(workspace, request.workspace));
        if (conflicting.length === 0) return false;
        if (conflicting.length === 1 && conflicting[0] === request.workspace && request.reconcileSettled?.() === true) {
            this.uncertain.delete(request.workspace);
            return false;
        }
        return true;
    }

    private drain(): void {
        if (this.draining || this.closing) return;
        this.draining = true;
        try {
            // The queue is drained while it is walked, so the pass reads a snapshot.
            const queued = [...this.queued];
            for (const pending of queued) {
                const index = this.queued.indexOf(pending);
                if (index === -1 || pending.checking) continue;
                const { request } = pending;
                if (!canAuthorize(request)) {
                    this.dequeue(pending);
                    this.finish(pending, failure(request, "infrastructure_error", "Command authorization is unavailable.", pending.started));
                    continue;
                }
                if (pending.settled || pending.cancellation) continue;
                if (this.hasUncertainCleanupConflict(request)) {
                    this.dequeue(pending);
                    this.finish(
                        pending,
                        failure(
                            request,
                            "infrastructure_error",
                            "Conflicting command cleanup is uncertain; operator reconciliation required.",
                            pending.started
                        )
                    );
                    continue;
                }
                if (this.queued.slice(0, index).some((item) => areConflicting(item.request, request))) continue;
                const candidate = this.joinCandidate(pending);
                if (candidate) {
                    void this.tryJoin(pending, candidate);
                    continue;
                }
                if (this.quiescing) {
                    this.dequeue(pending);
                    this.finish(pending, failure(request, "infrastructure_error", REPLACEMENT_NOT_STARTED_MESSAGE, pending.started));
                    continue;
                }
                if (this.running.size >= MAX_RUNNING || [...this.running].some((item) => areConflicting(item.first.request, request))) continue;
                this.dequeue(pending);
                const execution: RunningCommand = {
                    first: pending,
                    members: new Set([pending]),
                    controller: new AbortController(),
                    revision: null,
                    accepting: false,
                    phase: request.inputObservation ? "observing_inputs" : "executing"
                };
                pending.execution = execution;
                this.running.add(execution);
                void this.execute(execution);
            }
        } finally {
            this.draining = false;
        }
    }

    private async execute(execution: RunningCommand): Promise<void> {
        const { first } = execution;
        const { request, started } = first;
        const state: ExecutionState = {
            isCleanupVerified: true,
            isDeadlineExpired: false,
            isCommandStarted: false,
            lease: null,
            settleWorkspaceCommand: undefined,
            timer: undefined
        };
        let outcome = failure(request, "infrastructure_error", "Command execution could not be verified.", started);
        try {
            outcome = await this.runCommand(execution, state);
        } catch {
            // A runner exception after launch may conceal a subprocess. Retain
            // recovery protection until its owner can prove settlement.
            if (state.isCommandStarted) state.isCleanupVerified = false;
            outcome = {
                ...failure(request, "infrastructure_error", "Command execution could not be verified.", started),
                cleanupVerified: state.isCleanupVerified
            };
        } finally {
            stopAcceptingMembers(execution);
            clearTimeout(state.timer);
            outcome = this.settleExecution(execution, request, state, started, outcome);
        }
        this.settleMembers(execution, state, outcome);
        this.drain();
    }

    /**
    Admit the command: acquire its recovery guard, observe its inputs and
    hand it to the runner.
    */
    private async runCommand(execution: RunningCommand, state: ExecutionState): Promise<ScheduledCommandOutcome> {
        const { first, controller } = execution;
        const { request, started } = first;
        request.authorize();
        const remaining = request.timeoutMs - (performance.now() - started);
        if (controller.signal.aborted || remaining <= 0) {
            return failure(request, controller.signal.aborted ? "cancelled" : "timed_out", "Command ended before launch.", started);
        }
        state.lease = request.readOnly ? inspectionGuard : request.acquire();
        if (!state.lease) {
            return failure(request, "infrastructure_error", request.describeBlock?.() ?? "Command recovery guard unavailable.", started);
        }
        state.timer = setTimeout(() => {
            state.isDeadlineExpired = true;
            controller.abort();
        }, remaining);
        if (request.inputObservation) {
            setExecutionPhase(execution, "observing_inputs");
            observe(request, "observing_inputs", started);
        }
        const initialRevision = await readRevision(request, controller.signal);
        const initialDiagnostics = request.inputObservation?.diagnostics?.();
        setExecutionRevision(execution, initialRevision);
        const initialFailure = initialRevision === null ? request.inputObservation?.failure?.() : undefined;
        // Recheck the actual launching subscriber after asynchronous observation.
        request.authorize();
        if (controller.signal.aborted) {
            return failure(request, state.isDeadlineExpired ? "timed_out" : "cancelled", "Command ended before launch.", started);
        }
        return this.runObservedCommand(execution, state, initialRevision, initialDiagnostics, initialFailure);
    }

    /**
    Run the command whose inputs were observed, and report the outcome of the
    run together with the freshness of the inputs it ran against.
    */
    private async runObservedCommand(
        execution: RunningCommand,
        state: ExecutionState,
        initialRevision: string | null,
        initialDiagnostics: CommandInputObservationDiagnostics | undefined,
        initialFailure: CommandInputObservationFailure | undefined
    ): Promise<ScheduledCommandOutcome> {
        const { first, controller } = execution;
        const { request, started } = first;
        const lease = state.lease;
        if (!lease) throw new Error("Command recovery guard is unavailable.");
        if (!request.readOnly) state.settleWorkspaceCommand = request.beginWorkspaceCommand?.(request.workspace);
        state.isCommandStarted = true;
        setExecutionPhase(execution, "executing");
        this.executionStarts++;
        observe(request, "execute", started);
        execution.accepting = initialRevision !== null;
        this.drain();
        let result = await request.run(
            controller.signal,
            lease,
            () => {
                state.isCleanupVerified = false;
                stopAcceptingMembers(execution);
            },
            (progress) => {
                execution.lastProgress = progress;
                for (const member of execution.members) {
                    try {
                        member.request.observeProgress?.(progress);
                    } catch {
                        // Progress reporting must never affect execution ownership.
                    }
                }
            }
        );
        setExecutionPhase(execution, "cleaning_up");
        stopAcceptingMembers(execution);
        if (request.inputObservation) {
            result = await this.observedInputResult(execution, result, initialRevision, initialDiagnostics, initialFailure);
        }
        return {
            cleanupVerified: state.isCleanupVerified,
            result: state.isDeadlineExpired && state.isCleanupVerified && result.status === "cancelled" ? { ...result, status: "timed_out" } : result
        };
    }

    /**
    The command result with the freshness of its inputs proved after the run.

    A failed initial observation cannot be repaired by an end observation.
    Avoid a second expensive scan in that case. The original subscriber may
    have detached or been revoked while an independently authorized subscriber
    kept the process alive. Observe completion under a still-authorized member,
    never under the former owner's grant.
    */
    private async observedInputResult(
        execution: RunningCommand,
        result: CommandResult,
        initialRevision: string | null,
        initialDiagnostics: CommandInputObservationDiagnostics | undefined,
        initialFailure: CommandInputObservationFailure | undefined
    ): Promise<CommandResult> {
        const { controller } = execution;
        const observer =
            initialRevision === null || controller.signal.aborted
                ? undefined
                : [...execution.members].find((member) => isAuthorizedMember(execution, member));
        // Give post-run input verification its own abort scope tied to
        // subscriber cancellation/revocation and scheduler shutdown rather
        // than the command's execution deadline, so a command finishing
        // close to its deadline still gets trustworthy freshness proof.
        const observationSignal = observer
            ? AbortSignal.any([observer.observation.signal, ...(this.closing ? [AbortSignal.abort()] : [])])
            : controller.signal;
        const observed = observer && !observationSignal.aborted ? await readRevision(observer.request, observationSignal) : null;
        const finalDiagnostics = observer?.request.inputObservation?.diagnostics?.();
        const after = observer && isAuthorizedMember(execution, observer) && !observationSignal.aborted ? observed : null;
        const inputFreshness = after === null || initialRevision === null ? "unverified" : initialRevision === after ? "unchanged" : "changed";
        const inputObservationFailure = this.inputObservationFailure(
            inputFreshness,
            initialRevision,
            initialFailure,
            observer,
            controller.signal,
            observationSignal
        );
        // The revision is the digest of the inputs this run actually covered.
        // It is goal evidence only when a completion path can re-observe the
        // same coverage.
        const inputRevision = inputFreshness === "unchanged" && after ? after : undefined;
        const inputCoverage = observer?.request.inputObservation?.coverage;
        return {
            ...result,
            inputFreshness,
            ...(inputRevision && inputCoverage && { inputRevision, inputCoverage }),
            ...(inputObservationFailure !== null && { inputObservationFailure }),
            inputObservationDiagnostics: [initialDiagnostics, finalDiagnostics].filter(
                (entry): entry is CommandInputObservationDiagnostics => entry !== undefined
            )
        };
    }

    /**
    Why the end observation could not prove the inputs the command ran against.
    */
    private inputObservationFailure(
        inputFreshness: string,
        initialRevision: string | null,
        initialFailure: CommandInputObservationFailure | undefined,
        observer: PendingCommand | undefined,
        commandSignal: AbortSignal,
        observationSignal: AbortSignal
    ): CommandInputObservationFailure | null {
        if (inputFreshness !== "unverified") return null;
        if (initialRevision === null) {
            return initialFailure ?? (commandSignal.aborted ? "observation_cancelled" : "observation_failed");
        }
        if (!observer || observationSignal.aborted) return "observation_cancelled";
        return observer.request.inputObservation?.failure?.() ?? "observation_failed";
    }

    /**
    Release the recovery guard and record the effects the command may have
    left behind.
    */
    private settleExecution(
        execution: RunningCommand,
        request: ScheduledCommand,
        state: ExecutionState,
        started: number,
        outcome: ScheduledCommandOutcome
    ): ScheduledCommandOutcome {
        let settled = outcome;
        const settledAt = new Date().toISOString();
        try {
            // Preserve the launch receipt until physical execution settles,
            // independently of who reads the command result.
            const mayHaveChanged = isWorkspaceChangePossible(settled.result, false, state.isCleanupVerified);
            const proofKey = mayHaveChanged ? unchangedCommandInputProofKey(settled.result, state.isCleanupVerified) : undefined;
            state.settleWorkspaceCommand?.({
                mayHaveChanged,
                cleanupVerified: state.isCleanupVerified,
                settledAt,
                ...(proofKey && { unchangedInputProofKey: proofKey })
            });
        } catch {
            state.isCleanupVerified = false;
            settled = failure(request, "infrastructure_error", "Command workspace effects could not be recorded.", started);
        }
        try {
            state.lease?.release(state.isCleanupVerified);
        } catch {
            state.isCleanupVerified = false;
            settled = failure(request, "infrastructure_error", "Command recovery guard could not be settled.", started);
        }
        if (!state.isCleanupVerified && !request.readOnly) this.uncertain.add(request.workspace);
        if (state.isCommandStarted) {
            try {
                request.observeCleanup?.(state.isCleanupVerified);
            } catch {
                /*
          telemetry is not authority
          */
            }
        }
        this.running.delete(execution);
        return state.isCleanupVerified ? { ...settled, settledAt } : settled;
    }

    /**
    Settle every subscriber of the execution with its own outcome.
    */
    private settleMembers(execution: RunningCommand, state: ExecutionState, outcome: ScheduledCommandOutcome): void {
        for (const pending of execution.members) {
            const member = { ...this.memberOutcome(pending, state, outcome), cleanupVerified: state.isCleanupVerified };
            this.finish(pending, state.isCommandStarted ? member : noProcessLaunch(member));
        }
    }

    /**
    The outcome one subscriber of the execution receives.
    */
    private memberOutcome(pending: PendingCommand, state: ExecutionState, outcome: ScheduledCommandOutcome): ScheduledCommandOutcome {
        if (!canAuthorize(pending.request)) {
            return failure(pending.request, "infrastructure_error", "Command authorization is unavailable.", pending.started);
        }
        if (!pending.cancellation) return outcome;
        // Preserve real subprocess diagnostic output captured before timeout
        // or cancellation rather than discarding it as a bare subscription notice.
        const hasCapturedOutcome =
            state.isCommandStarted &&
            (outcome.result.stdout.length > 0 ||
                outcome.result.stderr.length > 0 ||
                outcome.result.status === "infrastructure_error" ||
                outcome.result.status === "output_limit" ||
                outcome.result.status === pending.cancellation);
        if (!hasCapturedOutcome) {
            return failure(
                pending.request,
                pending.cancellation,
                pending.cancellation === "timed_out" ? "Command timed out before completing." : "Command subscription ended.",
                pending.started
            );
        }
        const preservedStatus =
            outcome.result.status === "infrastructure_error" || outcome.result.status === "output_limit"
                ? outcome.result.status
                : pending.cancellation;
        return {
            cleanupVerified: state.isCleanupVerified,
            result: {
                ...outcome.result,
                status: preservedStatus
            }
        };
    }

    workspaceActivity(workspace: string): {
        readonly busy: boolean;
        readonly quarantinedWorkspaces: readonly string[];
    } {
        return {
            busy:
                this.queued.some((pending) => arePathsOverlapping(workspace, pending.request.workspace)) ||
                this.running.values().some((execution) => arePathsOverlapping(workspace, execution.first.request.workspace)),
            quarantinedWorkspaces: this.uncertain
                .values()
                .filter((candidate) => arePathsOverlapping(workspace, candidate))
                .toArray()
        };
    }

    snapshot(): CommandSchedulerEvidence {
        const now = performance.now();
        const activeCommands = Array.from(this.running, (execution) => ({
            commandId: execution.first.request.commandId,
            phase: execution.phase,
            elapsedMs: Math.max(0, Math.round(now - execution.first.started)),
            subscribers: execution.members.size,
            possiblyStalled: Boolean(execution.lastProgress?.possiblyStalled)
        }))
            .sort((left, right) => right.elapsedMs - left.elapsedMs)
            .slice(0, 16);
        return {
            activeExecutions: this.running.size,
            activeSubscribers: [...this.running].reduce((count, execution) => count + execution.members.size, 0),
            queuedRequests: this.queued.length,
            quarantinedWorkspaces: this.uncertain.size,
            executionStarts: this.executionStarts,
            joinedRequests: this.joinedRequests,
            ...(activeCommands.length > 0 && { activeCommands })
        };
    }

    /**
  Stop admitting work immediately, independently of transport shutdown.
  Await every existing subscription and in-flight observation; running
  commands retain their recovery guard until the executor settles.
  */
    close(): Promise<void> {
        if (this.closing) return this.closing.promise;
        this.closing = Promise.withResolvers<void>();
        // Cancellation removes entries while they are walked, so the pass reads a snapshot.
        const queued = [...this.queued];
        for (const pending of queued) this.cancel(pending, "cancelled");
        for (const execution of this.running) {
            execution.accepting = false;
            const members = [...execution.members];
            for (const member of members) this.cancel(member, "cancelled");
        }
        this.resolveClose();
        return this.closing.promise;
    }

    /**
  Stop launching new executions so the gateway can be replaced without
  cancelling commands it already runs. Running executions keep their
  subscribers and still accept equivalent joins; a request that would need a
  new execution ends before launch. `resume` reopens admission.
  */
    quiesce(): void {
        this.quiescing = true;
        this.drain();
    }

    resume(): void {
        this.quiescing = false;
        this.drain();
    }

    quiescence(): CommandSchedulerQuiescence {
        let latestDeadline: number | null = null;
        for (const { first } of this.running) {
            const deadline = first.started + first.request.timeoutMs;
            if (latestDeadline === null || deadline > latestDeadline) latestDeadline = deadline;
        }
        return {
            quiescent: this.quiescing && this.pendingCount === 0 && this.running.size === 0 && this.joinChecks === 0,
            activeExecutions: this.running.size,
            latestDeadline
        };
    }

    submit(request: ScheduledCommand): Promise<ScheduledCommandOutcome> {
        const started = performance.now();
        if (this.closing) {
            observe(request, "reject", started);
            return Promise.resolve(noProcessLaunch(failure(request, "cancelled", "Command scheduler is shutting down.", started)));
        }
        if (request.signal.aborted || !canAuthorize(request) || this.pendingCount >= MAX_PENDING) {
            observe(request, "reject", started);
            const cancelled = request.signal.aborted;
            return Promise.resolve(
                noProcessLaunch(
                    failure(
                        request,
                        cancelled ? "cancelled" : "infrastructure_error",
                        cancelled
                            ? "Command cancelled before admission."
                            : this.pendingCount >= MAX_PENDING
                              ? "Command admission capacity reached."
                              : "Command authorization is unavailable.",
                        started
                    )
                )
            );
        }
        return new Promise((resolve) => {
            const cancel = (): void => this.cancel(pending, "cancelled");
            const timer = setTimeout(() => this.cancel(pending, "timed_out"), request.timeoutMs);
            const pending: PendingCommand = {
                request,
                started,
                resolve,
                observation: new AbortController(),
                checking: false,
                settled: false,
                detach: () => {
                    clearTimeout(timer);
                    request.signal.removeEventListener("abort", cancel);
                }
            };
            this.pendingCount++;
            this.queued.push(pending);
            observe(request, "queued", started);
            request.signal.addEventListener("abort", cancel, { once: true });
            if (request.signal.aborted) cancel();
            this.drain();
        });
    }
}
